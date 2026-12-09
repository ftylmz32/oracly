/**
 * Durable personal-fortune credit ledger.
 *
 * `grant` stays unrouted and is for tests. Verified store purchases use
 * `grantPurchasedPack`, whose idempotency key is the store transaction,
 * not the caller. Pack size is a unit count, never a price.
 *
 * States: available → reserved → consumed, or reserved → held_unknown.
 * held_unknown is not spendable and does not start another provider call.
 * Refund returns the same credit to available. A consumed credit stays spent.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { assertNoDeletionBarrier, deletionBarrierExists } from '../account/deletion-barrier.js';
import { ReadingFencedError, readingFenceRef, resolvePaidReconcileMs, writeReadingFenceInTx } from './reading-credit-fence.js';
import { decisionIdFor, SPEND_DECISIONS } from '../energy/orchestrator/spend-decision-model.js';
import { fortunePackBindIdFor } from './paid-reading-settlement.js';
import { parseResultId, parseStoredRecord, toStoredDocument, type ReadingOperationRecord } from './operation-model.js';
import {
  DEFAULT_READING_ADMISSION_LIMITS,
  readingAdmissionRefs,
  releaseActiveReadingInTx,
} from './reading-admission.js';
import type {
  FirestoreCollectionLike,
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';
import type { ReadingCreditGate } from './reading-credit-gate.js';
import { runLedgerTransaction } from './reading-transaction.js';
import type {
  FortuneBoundCredit,
  FortuneBoundInspection,
  FortuneReservePrepared,
  PreparedCreditWrite,
  PreparedSettleOperation,
} from './paid-reading-settlement.js';
import {
  failClosedReadingCreditGate,
  disabledReadingCreditGate,
} from './reading-credit-gate.js';
import {
  PERSONAL_FORTUNE_SCOPE,
  ReadingCreditRequiredError,
  ReadingCreditUnavailableError,
  isFortunePackSize,
  type CreditReadingType,
  type CreditState,
  type FortunePackSize,
} from './reading-credit-policy.js';

const POOLS = 'readingCreditPools';
const CREDITS = 'readingCredits';
const BINDS = 'readingCreditBinds';
const GRANTS = 'readingCreditGrants';
const BY_OP = 'readingCreditByOperation';
const EVENTS = 'readingCreditEvents';
const PURCHASES = 'readingCreditPurchases';
const NOTICES = 'readingCreditNotices';
const OWNER_INDEX = 'readingCreditOwnerIndexes';
const ACCOUNT_TAGS = 'readingCreditAccountTags';
const RECOVERIES = 'readingCreditRecoveries';

const OPERATION_ID = /^[a-f0-9]{32}$/;

type CreditDoc = {
  schemaVersion: 1;
  creditId: string;
  ownerUserId: string;
  scope: typeof PERSONAL_FORTUNE_SCOPE;
  state: CreditState;
  packSize: FortunePackSize;
  operationId: string | null;
  readingType: CreditReadingType | null;
  bindId: string | null;
  pendingRevocation: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  /** Set only on store-reviewer credits; purchased credits never carry it. */
  origin?: 'review_access';
  /** Server time the credit entered held_unknown (reconcile threshold). */
  heldAtMs?: number;
  /** F11 — server time a consume was committed with the ready transition. */
  deliveredAtMs?: number;
  /** F11 — a consumed credit whose operation record no longer exists (retention). */
  operationGoneAtMs?: number;
  /** F12 — left for manual audit (no refund): unparsable / mismatched / waiting operation. */
  reconcileSkippedAtMs?: number;
  reconcileSkipReason?: 'unparsable' | 'owner_mismatch' | 'waiting';
  /** F13 — an explicit consume decision (resolveHeld / settleHeldFromEvidence); never reversed. */
  resolvedConsumeAtMs?: number;
};

export type CreditView = {
  creditId: string;
  ownerUserId: string;
  state: CreditState;
  packSize: FortunePackSize;
  operationId: string | null;
  readingType: CreditReadingType | null;
};

export type FortunePurchaseView = {
  ownerUserId: string;
  platform: 'android' | 'ios';
  productId: string;
  units: FortunePackSize;
  creditIds: string[];
  storeFinish: 'pending' | 'finished';
};

export type ReconcileOutcome = {
  disposition: 'consumed' | 'refunded' | 'revoked' | 'not_due' | 'still_unknown' | 'not_paid' | 'not_found' | 'deleted';
  changed: boolean;
  /** Server time from which the operation may be reconciled (not_due only). */
  dueAtMs?: number;
  /** Logged by the caller (operationId only): a stored result that does not
   * match, or a consumed credit whose operation is not ready. */
  anomaly?: 'mismatched_result' | 'inconsistent' | 'resolved_consume' | 'evidence_query_failed';
};

/** F13 — every audit action that records a consume decision. A `resolve_consume`
 * is an explicit decision made after the provider outcome was known: no
 * automatic process may reverse it. */
const CONSUME_ACTIONS: ReadonlySet<string> = new Set(['consume', 'reconcile_consume', 'resolve_consume']);
const RESOLVED_CONSUME_ACTIONS: ReadonlySet<string> = new Set(['resolve_consume']);

type ConsumeCandidateOutcome =
  'open' | 'none' | 'delivered_marked' | 'gone_marked' | 'refunded_gone' | 'skipped' | 'evidence_failed';

/** An unmarked consumed credit of this owner bound to this operation. */
function isUnmarkedConsume(credit: CreditDoc | null, ownerUserId: string, operationId: string): boolean {
  return Boolean(credit && credit.ownerUserId === ownerUserId && credit.state === 'consumed' &&
    credit.operationId === operationId && credit.deliveredAtMs == null && credit.operationGoneAtMs == null &&
    credit.reconcileSkippedAtMs == null && credit.resolvedConsumeAtMs == null);
}

/** Audit actions that returned a bound credit (refund trail of an operation). */
const RETURN_ACTIONS = new Set(['refund', 'abandon', 'resolve_refund', 'revoke_unused', 'reconcile_refund']);

export class ReadingCreditPurchaseError extends Error {
  constructor(readonly code: 'owned_by_other' | 'replay_mismatch' | 'missing' | 'revoked') {
    super(code);
    this.name = 'ReadingCreditPurchaseError';
  }
}

export function createReadingCreditGate(
  enabled: boolean,
  firestore: FirestoreLike | null,
  clock: ServerClock,
): ReadingCreditGate {
  if (!enabled) return disabledReadingCreditGate;
  if (!firestore) return failClosedReadingCreditGate;
  return new FirestoreReadingCreditLedger(firestore, clock);
}

export class FirestoreReadingCreditLedger implements ReadingCreditGate {
  readonly enabled = true;
  readonly mode = 'enforced' as const;

  /** UX wait before an unfinished paid operation is reconciled; never below the floor. */
  readonly reconcileAfterMs: number;

  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
    options: { reconcileAfterMs?: number } = {},
  ) {
    this.reconcileAfterMs = resolvePaidReconcileMs(options.reconcileAfterMs);
  }

  /**
   * E-07 (D-32) — settles one unfinished paid operation from stored records.
   * This file imports no provider and never starts one. The owner comes from
   * the caller's verified identity or the verified Cloud Task and is matched
   * against the stored operation INSIDE the transaction. The threshold uses
   * server timestamps only (no request field). A matching stored result is
   * consumed and delivered; otherwise, once due, the operation is fenced and
   * its credit refunded in ONE transaction. Below the threshold nothing is
   * written. A deleted / deleting account is never written.
   */
  async reconcileOperation(input: { ownerUserId: string; operationId: string }): Promise<ReconcileOutcome> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const operationId = input.operationId.trim();
    if (!OPERATION_ID.test(operationId)) return { disposition: 'not_found', changed: false };
    const now = toEpochMs(this.clock.now());
    // F13: a consumed credit may only be returned when no explicit consume
    // decision exists; the append-only audit query runs before the transaction
    // and only for a consumed credit. A failed query writes nothing.
    let resolvedTrail: boolean | null | 'failed' = null;
    if ((await this.inspectByOperation(operationId))?.state === 'consumed') {
      try {
        resolvedTrail = await this.hasConsumeTrail(operationId, RESOLVED_CONSUME_ACTIONS);
      } catch {
        resolvedTrail = 'failed';
      }
    }
    return runLedgerTransaction(this.firestore, async (tx): Promise<ReconcileOutcome> => {
      if (await deletionBarrierExists(tx, this.firestore, ownerUserId)) {
        return { disposition: 'deleted', changed: false };
      }
      const opRef = this.firestore.collection('readingOperations').doc(operationId);
      const opSnap = await tx.get(opRef);
      const current = parseStoredRecord(opSnap.data());
      if (!current || current.ownerUserId !== ownerUserId) return { disposition: 'not_found', changed: false };
      const fenced = (await tx.get(readingFenceRef(this.firestore, operationId))).exists;
      const loaded = await this.loadBound(tx, ownerUserId, operationId);
      if (!loaded) return { disposition: fenced ? 'refunded' : 'not_paid', changed: false };
      const state = loaded.credit.state;
      // A consumed credit on a ready operation is the normal, settled end.
      if (state === 'consumed' && current.status === 'ready') return { disposition: 'consumed', changed: false };
      if (state !== 'reserved' && state !== 'held_unknown' && state !== 'consumed') {
        return { disposition: 'not_found', changed: false };
      }
      // D-213 P1-1 / D-214 P2-c (PO §2) — a credit paid through a spend
      // decision is never settled here: an elapsed time, a TTL or a missing
      // record is not evidence of non-delivery, and a stored result is
      // consumed ONLY together with the decision (the reading-flow completion:
      // decision commit + ledger consume + operation ready in one
      // transaction). Nothing is written, with or without a result. Its
      // resolution is that completion, the evidence settlement or the
      // operator's controlled refund.
      // D-215 P2-1: only a PROVEN independent credit (`legacy`) is settled
      // here; a spend or ambiguous binding writes nothing (one decision read
      // for a well-formed independent bind; legacy writes unchanged).
      if ((await this.classifyBind(tx, loaded, ownerUserId, operationId)) !== 'legacy') {
        return { disposition: 'still_unknown', changed: false };
      }
      // F8: consumed but not ready is inconsistent (e.g. an evidence consume
      // that never delivered). It is settled below exactly like an open credit:
      // a matching result delivers it, otherwise it is fenced and returned.
      const inconsistent = state === 'consumed';
      const result = (await tx.get(this.firestore.collection('readingOperationResults').doc(operationId))).data();
      const resultId = parseResultId(result?.resultId);
      const resultMatches = Boolean(result && resultId && result.ownerUserId === ownerUserId &&
        result.operationId === operationId && result.readingType === current.readingType);
      // F1: a result that does not match this owner / type / operation is not a
      // valid delivery. It is never shown (S1) and, once due, the credit is
      // fenced and returned like a missing result.
      const anomaly = result && !resultMatches ? 'mismatched_result' as const
        : inconsistent ? 'inconsistent' as const : undefined;
      const admission = isActiveStatus(current.status)
        ? readingAdmissionRefs(this.firestore, ownerUserId, DEFAULT_READING_ADMISSION_LIMITS.createRateWindowMs, now).admission
        : null;
      if (resultMatches && !fenced) {
        const admissionSnap = admission ? await tx.get(admission) : null;
        const next: ReadingOperationRecord = current.status === 'ready'
          ? current
          : { ...current, status: 'ready', resultId: resultId!, failureCode: null, updatedAtMs: now };
        // F11: deliveredAtMs marks a consume whose operation became ready.
        tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', deliveredAtMs: now, updatedAtMs: now });
        if (!inconsistent) {
          this.audit(tx, { ownerUserId, creditId: loaded.credit.creditId, action: 'reconcile_consume', operationId, atMs: now });
        }
        if (admission && admissionSnap) releaseActiveReadingInTx(tx, now, admissionSnap, admission);
        tx.set(opRef, { ...opSnap.data(), ...toStoredDocument(next) });
        tx.set(this.firestore.collection(RECOVERIES).doc(operationId), recoveryRecord(ownerUserId, operationId, 'consumed', now));
        return { disposition: 'consumed', changed: true, ...(anomaly ? { anomaly } : {}) };
      }
      const dueAtMs = Math.max(
        current.createdAtMs,
        current.readyAtMs,
        current.executionStartedAtMs ?? 0,
        loaded.credit.heldAtMs ?? 0,
      ) + this.reconcileAfterMs;
      if (now < dueAtMs) return { disposition: 'not_due', changed: false, dueAtMs, ...(anomaly ? { anomaly } : {}) };
      const admissionSnap = admission ? await tx.get(admission) : null;
      if (inconsistent) {
        // F13: an explicit consume decision (resolve_consume / recovery
        // `consumed`) is never reversed. The operation is ended so the user
        // does not wait forever; the credit stays consumed and leaves the window.
        const recoveryRef = this.firestore.collection(RECOVERIES).doc(operationId);
        const recovery = parseRecovery((await tx.get(recoveryRef)).data());
        if (resolvedTrail === 'failed') return { disposition: 'still_unknown', changed: false, anomaly: 'evidence_query_failed' };
        if (loaded.credit.resolvedConsumeAtMs != null || recovery?.disposition === 'consumed' || resolvedTrail === true) {
          const opChanges = current.status === 'waiting' || current.status === 'processing';
          if (opChanges) {
            const ended: ReadingOperationRecord = { ...current, status: 'failed', failureCode: 'unavailable', updatedAtMs: now };
            if (admission && admissionSnap) releaseActiveReadingInTx(tx, now, admissionSnap, admission);
            tx.set(opRef, { ...opSnap.data(), ...toStoredDocument(ended) });
          }
          const markCredit = loaded.credit.resolvedConsumeAtMs == null;
          if (markCredit) tx.set(loaded.creditRef, { ...loaded.credit, resolvedConsumeAtMs: now });
          return { disposition: 'consumed', changed: opChanges || markCredit, anomaly: 'resolved_consume' };
        }
      }
      const disposition = loaded.credit.pendingRevocation ? 'revoked' as const : 'refunded' as const;
      // Reads the pool, then writes the credit, pool and FENCE (all reads above).
      await this.writeAvailable(tx, loaded, ownerUserId, now, 'reconcile_refund');
      const next: ReadingOperationRecord = current.status === 'failed'
        ? current
        : { ...current, status: 'failed', failureCode: 'unavailable', updatedAtMs: now };
      if (admission && admissionSnap) releaseActiveReadingInTx(tx, now, admissionSnap, admission);
      tx.set(opRef, { ...opSnap.data(), ...toStoredDocument(next) });
      tx.set(this.firestore.collection(RECOVERIES).doc(operationId), recoveryRecord(ownerUserId, operationId, disposition, now));
      return { disposition, changed: true, ...(anomaly ? { anomaly } : {}) };
    });
  }

  /**
   * This owner's unfinished paid operations (owner index only): reserved or
   * held credits, plus (F10) consumed credits whose operation is processing or
   * failed — an undelivered consume the owner sweep must also settle.
   *
   * F11: a consume committed with the ready transition carries
   * `deliveredAtMs` and costs no read. Only unmarked consumed credits are
   * candidates, at most `maxConsumedChecks` operation reads per call; one found
   * ready (legacy, before the mark) or whose operation no longer exists is
   * marked so it never takes the budget again. The window therefore advances
   * on every rate-limited sweep and an old inconsistent credit is reached.
   */
  async listOpenPaidOperations(
    ownerUserId: string,
    maxConsumedChecks = 20,
    log?: (fields: Record<string, unknown>) => void,
  ): Promise<string[]> {
    const owner = requireOwner(ownerUserId);
    const index = await this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`)).get();
    const found: string[] = [];
    const consumed: CreditDoc[] = [];
    for (const creditId of stringList(index.data()?.creditIds)) {
      const credit = parseCredit((await this.firestore.collection(CREDITS).doc(creditId).get()).data());
      if (!credit || credit.ownerUserId !== owner) continue;
      if (!credit.operationId || !OPERATION_ID.test(credit.operationId)) continue;
      if (credit.state === 'reserved' || credit.state === 'held_unknown') found.push(credit.operationId);
      else if (credit.state === 'consumed' && credit.deliveredAtMs == null && credit.operationGoneAtMs == null &&
          credit.reconcileSkippedAtMs == null && credit.resolvedConsumeAtMs == null) {
        consumed.push(credit);
      }
    }
    consumed.sort((a, b) => a.updatedAtMs - b.updatedAtMs); // oldest first
    for (const credit of consumed.slice(0, Math.max(0, maxConsumedChecks))) {
      const outcome = await this.checkConsumeCandidate(owner, credit.creditId, credit.operationId!)
        .catch(() => 'none' as const);
      if (outcome === 'open') found.push(credit.operationId!);
      if (outcome === 'skipped') log?.({ event: 'paid_reconcile_inconsistent', operationId: credit.operationId });
      if (outcome === 'refunded_gone') log?.({ event: 'paid_reconcile_operation_gone', operationId: credit.operationId });
      if (outcome === 'evidence_failed') log?.({ event: 'paid_reconcile_evidence_query_failed', operationId: credit.operationId });
    }
    return found.sort();
  }

  /**
   * F11/F12 — one transaction per unmarked consumed credit. Never touches the
   * credit state, pool or money except the gone-and-undelivered case below;
   * writes nothing after the deletion barrier.
   *  - operation ready, same owner/id → `deliveredAtMs` (leaves the window)
   *  - operation processing/failed, same owner/id → `open` (owner sweep settles it)
   *  - operation document really absent (retention): delivered evidence (a
   *    stored result or a delivered-consume audit event) → `operationGoneAtMs`;
   *    none → fence + return the credit (undelivered consume; nothing visible)
   *  - unparsable document, owner/id mismatch or `waiting` → `reconcileSkippedAtMs`
   *    + reason (manual audit, no refund), so it cannot fill the window.
   */
  private async checkConsumeCandidate(
    ownerUserId: string,
    creditId: string,
    operationId: string,
  ): Promise<ConsumeCandidateOutcome> {
    const first = await this.classifyConsumeCandidate(ownerUserId, creditId, operationId);
    if (first !== 'gone') return first;
    // F13: the consume-evidence query runs only for a really absent record.
    let trail: boolean | null;
    try {
      trail = await this.hasConsumeTrail(operationId);
    } catch {
      return 'evidence_failed'; // logged by the caller; nothing written
    }
    if (trail === null) return 'none'; // no query support: cannot decide, write nothing
    return this.settleGoneConsume(ownerUserId, creditId, operationId, trail);
  }

  /** Gone record: one transaction decides from stored evidence (F12a/F13). */
  private async settleGoneConsume(
    ownerUserId: string,
    creditId: string,
    operationId: string,
    consumeTrail: boolean,
  ): Promise<ConsumeCandidateOutcome> {
    const now = toEpochMs(this.clock.now());
    const creditRef = this.firestore.collection(CREDITS).doc(creditId);
    return runLedgerTransaction(this.firestore, async (tx): Promise<ConsumeCandidateOutcome> => {
      if (await deletionBarrierExists(tx, this.firestore, ownerUserId)) return 'none';
      const credit = parseCredit((await tx.get(creditRef)).data());
      if (!isUnmarkedConsume(credit, ownerUserId, operationId)) return 'none';
      if ((await tx.get(this.firestore.collection('readingOperations').doc(operationId))).exists) return 'none';
      const resultSnap = await tx.get(this.firestore.collection('readingOperationResults').doc(operationId));
      const recoveryRef = this.firestore.collection(RECOVERIES).doc(operationId);
      const recovery = parseRecovery((await tx.get(recoveryRef)).data());
      // Delivered or explicitly decided consume: never reversed, never overwritten.
      if (resultSnap.exists || consumeTrail || recovery?.disposition === 'consumed') {
        tx.set(creditRef, { ...credit!, operationGoneAtMs: now });
        return 'gone_marked';
      }
      const linkSnap = await tx.get(this.firestore.collection(BY_OP).doc(operationId));
      const link = linkSnap.data();
      const bindId = link?.ownerUserId === ownerUserId && link?.creditId === creditId ? asString(link?.bindId) : null;
      // D-214 (PO §2): a missing operation record is not evidence of
      // non-delivery for a spend-decision credit — never returned here.
      // D-215 P2-1: an ambiguous binding is never returned as an independent credit either.
      if ((await this.classifyBind(tx, { credit: credit!, creditRef, bindId }, ownerUserId, operationId)) !== 'legacy') {
        return 'none';
      }
      // Reads the pool, then writes credit, pool, FENCE and the audit event.
      await this.writeAvailable(tx, { credit: credit!, creditRef, bindId }, ownerUserId, now, 'reconcile_refund');
      tx.set(recoveryRef, recoveryRecord(ownerUserId, operationId, credit!.pendingRevocation ? 'revoked' : 'refunded', now));
      return 'refunded_gone';
    });
  }

  private async classifyConsumeCandidate(
    ownerUserId: string,
    creditId: string,
    operationId: string,
  ): Promise<ConsumeCandidateOutcome | 'gone'> {
    const now = toEpochMs(this.clock.now());
    const creditRef = this.firestore.collection(CREDITS).doc(creditId);
    const opRef = this.firestore.collection('readingOperations').doc(operationId);
    return runLedgerTransaction(this.firestore, async (tx): Promise<ConsumeCandidateOutcome | 'gone'> => {
      if (await deletionBarrierExists(tx, this.firestore, ownerUserId)) return 'none';
      const credit = parseCredit((await tx.get(creditRef)).data());
      if (!isUnmarkedConsume(credit, ownerUserId, operationId)) return 'none';
      const opSnap = await tx.get(opRef);
      if (!opSnap.exists) return 'gone';
      const operation = parseStoredRecord(opSnap.data());
      const reason = !operation ? 'unparsable'
        : operation.ownerUserId !== ownerUserId || operation.operationId !== operationId ? 'owner_mismatch'
          : operation.status === 'waiting' ? 'waiting' : null;
      if (reason) {
        tx.set(creditRef, { ...credit!, reconcileSkippedAtMs: now, reconcileSkipReason: reason });
        return 'skipped';
      }
      if (operation!.status === 'ready') {
        tx.set(creditRef, { ...credit!, deliveredAtMs: now });
        return 'delivered_marked';
      }
      return 'open';
    });
  }

  /** F13 — any recorded consume decision for this operation (CONSUME_ACTIONS);
   * null when the store offers no query (document-only test doubles). Throws
   * on a query failure (the caller writes nothing). */
  private async hasConsumeTrail(operationId: string, actions: ReadonlySet<string> = CONSUME_ACTIONS): Promise<boolean | null> {
    const events = this.firestore.collection(EVENTS) as FirestoreCollectionLike & {
      where?: (field: string, op: '==', value: unknown) => {
        get(): Promise<{ docs: Array<{ data(): Record<string, unknown> | undefined }> }>;
      };
    };
    if (typeof events.where !== 'function') return null;
    const snap = await events.where('operationId', '==', operationId).get();
    return snap.docs.some((doc) => actions.has(String(doc.data()?.action ?? '')));
  }

  /**
   * S1 — may a stored result of this operation be shown? `free` keeps the
   * unpaid / Soulmate path unchanged. A paid result is shown only when the
   * operation is ready, its credit consumed and it is not fenced.
   */
  async resultVisibility(operationId: string): Promise<'free' | 'visible' | 'hidden'> {
    if (!OPERATION_ID.test(operationId)) return 'free';
    if ((await readingFenceRef(this.firestore, operationId).get()).exists) return 'hidden';
    const link = await this.firestore.collection(BY_OP).doc(operationId).get();
    // F3: a paid operation refunded before fences existed has no pointer and
    // no fence, but its refund left a durable trail. It is never "free".
    if (!link.exists) return (await this.hasReturnTrail(operationId)) ? 'hidden' : 'free';
    const creditId = asString(link.data()?.creditId);
    const credit = creditId ? parseCredit((await this.firestore.collection(CREDITS).doc(creditId).get()).data()) : null;
    if (!credit || credit.operationId !== operationId || credit.state !== 'consumed') return 'hidden';
    const operation = parseStoredRecord((await this.firestore.collection('readingOperations').doc(operationId).get()).data());
    if (!operation || operation.status !== 'ready' || operation.ownerUserId !== credit.ownerUserId) return 'hidden';
    return 'visible';
  }

  /** Recovery record or audit event showing this operation's credit was returned. */
  private async hasReturnTrail(operationId: string): Promise<boolean> {
    const recovery = parseRecovery((await this.firestore.collection(RECOVERIES).doc(operationId).get()).data());
    if (recovery && recovery.disposition !== 'consumed') return true;
    const events = this.firestore.collection(EVENTS) as FirestoreCollectionLike & {
      where?: (field: string, op: '==', value: unknown) => {
        get(): Promise<{ docs: Array<{ data(): Record<string, unknown> | undefined }> }>;
      };
    };
    // Production Firestore always supports the query; only document-only test
    // doubles lack it (they hold no pre-fence history).
    if (typeof events.where !== 'function') return false;
    const snap = await events.where('operationId', '==', operationId).get();
    return snap.docs.some((doc) => RETURN_ACTIONS.has(String(doc.data()?.action ?? '')));
  }

  async grant(input: {
    ownerUserId: string;
    units: FortunePackSize;
    grantKey: string;
    /** Audit label of who issued the credit (store reviewer access, tests). */
    source?: 'unrouted_grant' | 'review_access';
  }): Promise<{ creditIds: string[]; created: boolean }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const grantKey = input.grantKey.trim();
    if (!grantKey || !isFortunePackSize(input.units)) {
      throw new ReadingCreditUnavailableError();
    }
    const units = input.units;
    const now = toEpochMs(this.clock.now());
    return runLedgerTransaction(this.firestore, async (tx) => {
      // E-07 — a deleted account never gets a credit grant (review access included).
      await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
      const grantRef = this.firestore.collection(GRANTS).doc(docId(`grant\0${ownerUserId}\0${grantKey}`));
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const grantSnap = await tx.get(grantRef);
      if (grantSnap.exists) {
        const ids = stringList(grantSnap.data()?.creditIds);
        return { creditIds: ids, created: false };
      }
      const poolSnap = await tx.get(poolRef);
      const indexRef = this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${ownerUserId}`));
      const indexSnap = await tx.get(indexRef);
      const available = stringList(poolSnap.data()?.availableIds);
      const creditIds: string[] = [];
      for (let i = 0; i < units; i += 1) {
        const creditId = randomBytes(16).toString('hex');
        creditIds.push(creditId);
        const credit: CreditDoc = {
          schemaVersion: 1,
          creditId,
          ownerUserId,
          scope: PERSONAL_FORTUNE_SCOPE,
          state: 'available',
          packSize: units,
          operationId: null,
          readingType: null,
          bindId: null,
          pendingRevocation: false,
          createdAtMs: now,
          updatedAtMs: now,
          ...(input.source === 'review_access' ? { origin: 'review_access' as const } : {}),
        };
        tx.set(this.firestore.collection(CREDITS).doc(creditId), credit);
        tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
          schemaVersion: 1,
          ownerUserId,
          creditId,
          action: 'grant',
          operationId: null,
          atMs: now,
        });
      }
      tx.set(indexRef, mergeOwnerIndex(indexSnap.data(), ownerUserId, [], creditIds, now));
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: [...available, ...creditIds],
        updatedAtMs: now,
      });
      tx.set(grantRef, {
        schemaVersion: 1,
        ownerUserId,
        units,
        packSize: units,
        creditIds,
        source: input.source ?? 'unrouted_grant',
        createdAtMs: now,
      });
      return { creditIds, created: true };
    });
  }

  async reserveForCreate(input: {
    ownerUserId: string;
    readingType: CreditReadingType;
    idempotencyKey: string;
    proposedOperationId: string;
  }): Promise<{ operationId: string; creditId: string; replayed: boolean }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    if (!OPERATION_ID.test(input.proposedOperationId) || typeof input.idempotencyKey !== 'string' || !input.idempotencyKey) {
      throw new ReadingCreditUnavailableError();
    }
    // D-211 F2: the `spend-decision` namespace belongs to the orchestrator's
    // own `prepareReserveWithin` bind ids; a create key can never claim it.
    if (isSpendDecisionNamespace(input.idempotencyKey)) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const bindId = docId(`bind\0${input.idempotencyKey}`);
    return runLedgerTransaction(this.firestore, async (tx) => {
      // D-209 F3: read phase + write phase. D-211 F1: the operation link is
      // read (after the bind replay check, before the pool): an operation that
      // already holds a credit under another bind is refused — never a second
      // independent reservation. A same-key replay still succeeds (bind first).
      const core = await this.prepareReserveCore(tx, {
        ownerUserId,
        readingType: input.readingType,
        bindId,
        operationId: input.proposedOperationId,
        now,
        readOperationLink: true,
      });
      if (core.kind === 'replay') return { operationId: core.operationId, creditId: core.creditId, replayed: true };
      if (core.kind === 'empty') throw new ReadingCreditRequiredError();
      if (core.kind !== 'reserve') throw new ReadingCreditUnavailableError(); // F1: operation already linked
      core.apply();
      return { operationId: input.proposedOperationId, creditId: core.creditId, replayed: false };
    });
  }

  /**
   * D-209 — reservation of one fortune credit INSIDE a caller's ledger
   * transaction (spend orchestrator). Reads only; `apply()` writes exactly
   * what `reserveForCreate` writes. Like `reserveForCreate` (D-211 F1) it reads
   * the operation link: an operation that already holds a credit (or an
   * existing bind) is a `conflict` — never `null` — so a caller cannot fall back to a
   * second paid source for the same reading. `null` = no available credit.
   */
  async prepareReserveWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; readingType: CreditReadingType; bindId: string; operationId: string; now: number },
  ): Promise<FortuneReservePrepared | null> {
    const ownerUserId = requireOwner(input.ownerUserId);
    if (!OPERATION_ID.test(input.operationId) || !BIND_ID.test(input.bindId)) throw new ReadingCreditUnavailableError();
    if (input.readingType !== 'coffee' && input.readingType !== 'palm') throw new ReadingCreditUnavailableError();
    if (typeof input.now !== 'number' || !Number.isFinite(input.now)) throw new ReadingCreditUnavailableError();
    const core = await this.prepareReserveCore(tx, {
      ownerUserId,
      readingType: input.readingType,
      bindId: input.bindId,
      operationId: input.operationId,
      now: input.now,
      readOperationLink: true,
    });
    if (core.kind === 'empty') return null;
    if (core.kind === 'replay') return Object.freeze({ outcome: 'conflict' as const, reason: 'bind_exists' as const });
    if (core.kind === 'linked') return Object.freeze({ outcome: 'conflict' as const, reason: 'operation_linked' as const });
    const write = preparedWrite(core.apply);
    return Object.freeze({
      outcome: 'reserve' as const,
      creditId: core.creditId,
      bindId: input.bindId,
      apply: () => write.apply(),
    });
  }

  /** Reads of `reserveForCreate` (+ optional operation-link read); writes in `apply`. */
  private async prepareReserveCore(
    tx: FirestoreTransactionLike,
    input: {
      ownerUserId: string;
      readingType: CreditReadingType;
      bindId: string;
      operationId: string;
      now: number;
      readOperationLink: boolean;
    },
  ): Promise<
    | { kind: 'replay'; operationId: string; creditId: string }
    | { kind: 'linked' }
    | { kind: 'empty' }
    | { kind: 'reserve'; creditId: string; apply: () => void }
  > {
    const { ownerUserId, bindId, now } = input;
    // Same transaction, before any write: a deleted / deleting owner never
    // gets a reservation (and so never a paid provider call).
    await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
    const bindRef = this.firestore.collection(BINDS).doc(bindId);
    const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
    const bindSnap = await tx.get(bindRef);
    if (bindSnap.exists) {
      const bound = bindSnap.data() ?? {};
      const creditId = asString(bound.creditId);
      const operationId = asString(bound.operationId);
      if (bound.ownerUserId !== ownerUserId || !creditId || !operationId) {
        throw new ReadingCreditUnavailableError();
      }
      const credit = parseCredit((await tx.get(this.firestore.collection(CREDITS).doc(creditId))).data());
      if (!credit || credit.ownerUserId !== ownerUserId || credit.state === 'available') {
        throw new ReadingCreditUnavailableError();
      }
      return { kind: 'replay', operationId, creditId };
    }
    if (input.readOperationLink && (await tx.get(this.firestore.collection(BY_OP).doc(input.operationId))).exists) {
      return { kind: 'linked' };
    }
    const poolSnap = await tx.get(poolRef);
    const available = stringList(poolSnap.data()?.availableIds);
    const creditId = available.pop();
    if (!creditId) return { kind: 'empty' };
    const creditRef = this.firestore.collection(CREDITS).doc(creditId);
    const credit = parseCredit((await tx.get(creditRef)).data());
    if (!credit || credit.ownerUserId !== ownerUserId || credit.state !== 'available') {
      throw new ReadingCreditUnavailableError();
    }
    const operationId = input.operationId;
    return {
      kind: 'reserve',
      creditId,
      apply: () => {
        const next: CreditDoc = {
          ...credit,
          state: 'reserved',
          operationId,
          readingType: input.readingType,
          bindId,
          updatedAtMs: now,
        };
        tx.set(creditRef, next);
        tx.set(poolRef, {
          schemaVersion: 1,
          ownerUserId,
          availableIds: available,
          updatedAtMs: now,
        });
        tx.set(bindRef, {
          schemaVersion: 1,
          ownerUserId,
          creditId,
          operationId,
          readingType: input.readingType,
          createdAtMs: now,
        });
        tx.set(this.firestore.collection(BY_OP).doc(operationId), {
          schemaVersion: 1,
          ownerUserId,
          creditId,
          operationId,
          bindId,
        });
        this.audit(tx, { ownerUserId, creditId, action: 'reserve', operationId, atMs: now });
      },
    };
  }

  /**
   * D-209 — read-only view of the credit bound to `operationId` inside a
   * caller's transaction (operation link, credit, fence, operation status).
   */
  async inspectBoundWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string },
  ): Promise<FortuneBoundInspection> {
    const ownerUserId = requireOwner(input.ownerUserId);
    if (!OPERATION_ID.test(input.operationId)) throw new ReadingCreditUnavailableError();
    const loaded = await this.loadBound(tx, ownerUserId, input.operationId);
    const fenceSnap = await tx.get(readingFenceRef(this.firestore, input.operationId));
    const operation = parseStoredRecord(
      (await tx.get(this.firestore.collection('readingOperations').doc(input.operationId))).data(),
    );
    return Object.freeze({
      bound: loaded ? boundView(loaded) : null,
      fenced: fenceSnap.exists && fenceSnap.data()?.ownerUserId === ownerUserId,
      operationStatus: operation && operation.ownerUserId === ownerUserId && operation.operationId === input.operationId
        ? operation.status
        : null,
    });
  }

  /**
   * D-209 — `releaseReservation` (abandon) of the reserved credit bound to
   * `operationId` with `bindId`, inside a caller's transaction. Reads only;
   * `apply()` writes exactly what `releaseReservation` writes (fence, credit,
   * pool, bind / link deletes, audit). Anything else is refused.
   */
  async prepareReleaseReservedWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string; bindId: string; now: number },
  ): Promise<PreparedCreditWrite> {
    const ownerUserId = requireOwner(input.ownerUserId);
    if (!OPERATION_ID.test(input.operationId) || !BIND_ID.test(input.bindId)) throw new ReadingCreditUnavailableError();
    if (typeof input.now !== 'number' || !Number.isFinite(input.now)) throw new ReadingCreditUnavailableError();
    await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
    const loaded = await this.loadBound(tx, ownerUserId, input.operationId);
    if (!loaded || loaded.credit.state !== 'reserved' || loaded.bindId !== input.bindId
      || loaded.credit.bindId !== input.bindId) {
      throw new ReadingCreditUnavailableError();
    }
    return this.prepareWriteAvailable(tx, loaded, ownerUserId, input.now, 'abandon');
  }

  async releaseReservation(input: {
    ownerUserId: string;
    operationId: string;
    idempotencyKey: string;
  }): Promise<void> {
    await this.returnReserved(input.ownerUserId, input.operationId, 'abandon');
  }

  async authorizeProviderCall(input: {
    ownerUserId: string;
    operationId: string;
    readingType: CreditReadingType;
  }): Promise<{ ok: true; creditId: string } | { ok: false; reason: string }> {
    const snap = await this.firestore.collection(BY_OP).doc(input.operationId).get();
    if (!snap.exists) return { ok: false, reason: 'missing' };
    const creditId = asString(snap.data()?.creditId);
    if (!creditId || snap.data()?.ownerUserId !== input.ownerUserId) {
      return { ok: false, reason: 'foreign' };
    }
    const creditSnap = await this.firestore.collection(CREDITS).doc(creditId).get();
    const credit = parseCredit(creditSnap.data());
    if (!credit || credit.ownerUserId !== input.ownerUserId) {
      return { ok: false, reason: 'foreign' };
    }
    if (credit.state === 'reserved' && credit.operationId === input.operationId && credit.readingType === input.readingType) {
      return { ok: true, creditId };
    }
    return { ok: false, reason: credit.state };
  }

  /** One transaction commits the reading outcome and the existing bound credit.
   * No client field or product price can select a paid operation. */
  async settleOperation(
    input: { ownerUserId: string; operationId: string },
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    disposition: 'consume' | 'refund' | 'hold',
  ): Promise<ReadingOperationRecord | null> {
    const now = toEpochMs(this.clock.now());
    return runLedgerTransaction(this.firestore, async (tx) => {
      // D-209 F3: read phase + write phase; same reads, writes and order.
      // D-214: the legacy entry refuses a spend-decision credit (no extra read).
      const prepared = await this.prepareSettleCore(tx, input, apply, disposition, now, true);
      prepared.apply();
      return prepared.next;
    });
  }

  /**
   * D-209 — read phase of `settleOperation` inside a caller's ledger
   * transaction. Every read and every refusal happens here (deletion barrier,
   * operation, bound credit, fence, `apply(current)`, stored result,
   * admission, and the pool on refund); `apply()` performs exactly the writes
   * of `settleOperation`, in the same order, and reads nothing. No bound
   * credit → `{ next: null, bound: null }` and `apply()` writes nothing.
   */
  async prepareSettleOperationWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string },
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    disposition: 'consume' | 'refund' | 'hold',
    now: number,
  ): Promise<PreparedSettleOperation> {
    // Settlement entry (paid-reading-settlement F4 / holdUnknownPaidReading):
    // the caller's transaction also carries the spend decision's read phase.
    return this.prepareSettleCore(tx, input, apply, disposition, now, false);
  }

  /**
   * D-214 — shared read phase. `legacy` (the standalone `settleOperation`
   * transaction, which never carries the spend decision) refuses a credit
   * bound through a spend decision BEFORE any write (pure bind check on the
   * already-read link / credit; no extra read): such a credit is consumed,
   * held or returned only together with its decision (atomic settlement).
   */
  private async prepareSettleCore(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string },
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    disposition: 'consume' | 'refund' | 'hold',
    now: number,
    legacy: boolean,
  ): Promise<PreparedSettleOperation> {
    await assertNoDeletionBarrier(tx, this.firestore, input.ownerUserId);
    const opRef = this.firestore.collection('readingOperations').doc(input.operationId);
    const opSnap = await tx.get(opRef);
    const current = parseStoredRecord(opSnap.data());
    if (!current || current.ownerUserId !== input.ownerUserId) throw new ReadingCreditUnavailableError();
    const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
    // Free, or an already-refunded failed operation: nothing is written.
    if (!loaded) return Object.freeze({ next: null, bound: null, apply: preparedWrite(() => undefined).apply });
    // D-215 P2-1: the legacy entry settles only a proven independent credit.
    if (legacy) await this.assertLegacyBind(tx, loaded, input.ownerUserId, input.operationId);
    // E-07: a refunded (fenced) operation is never consumed or revived.
    if ((await tx.get(readingFenceRef(this.firestore, input.operationId))).exists) throw new ReadingFencedError();
    const next = apply(current); // Validates the SAME operation version as the credit write.
    const result = (await tx.get(this.firestore.collection('readingOperationResults').doc(input.operationId))).data();
    if (disposition === 'consume' && (!result || result.ownerUserId !== input.ownerUserId ||
        result.operationId !== input.operationId || result.readingType !== current.readingType ||
        result.resultId !== next.resultId)) throw new ReadingCreditUnavailableError();
    // A delayed failure/cancel cannot refund a result that was already persisted.
    if (disposition === 'refund' && result) throw new ReadingCreditUnavailableError();
    // A paid operation that leaves waiting/processing gives back its active
    // reading slot, exactly like the unpaid path (operation-repository
    // mutate). Without this every settled paid reading kept its slot and
    // the account hit the active cap after six paid readings. Read here,
    // before any write (Firestore transaction rule).
    const leavesActive = isActiveStatus(current.status) && !isActiveStatus(next.status);
    const admission = leavesActive
      ? readingAdmissionRefs(this.firestore, input.ownerUserId, DEFAULT_READING_ADMISSION_LIMITS.createRateWindowMs, now).admission
      : null;
    const admissionSnap = admission ? await tx.get(admission) : null;
    const state = loaded.credit.state;
    let writeCredit: () => void;
    if (disposition === 'refund') {
      if (state !== 'reserved') throw new ReadingCreditUnavailableError();
      // Reads the pool now; writes credit, pool, FENCE, deletes and audit in apply.
      const returned = await this.prepareWriteAvailable(tx, loaded, input.ownerUserId, now, 'refund');
      writeCredit = () => returned.apply();
    } else if (disposition === 'hold') {
      if (state !== 'reserved' && state !== 'held_unknown') throw new ReadingCreditUnavailableError();
      writeCredit = () => {
        if (state === 'reserved') {
          // Server timestamp: the reconcile threshold of a held credit starts here.
          tx.set(loaded.creditRef, { ...loaded.credit, state: 'held_unknown', heldAtMs: now, updatedAtMs: now });
          this.audit(tx, { ...input, creditId: loaded.credit.creditId, action: 'hold_unknown', atMs: now });
        }
      };
    } else {
      // A held (unknown-outcome) credit is consumed by a late, matching stored result.
      if (state !== 'reserved' && state !== 'consumed' && state !== 'held_unknown') {
        throw new ReadingCreditUnavailableError();
      }
      writeCredit = () => {
        if (state === 'reserved' || state === 'held_unknown') {
          tx.set(loaded.creditRef, {
            ...loaded.credit,
            state: 'consumed',
            // F11: consumed together with the ready transition = delivered.
            ...(next.status === 'ready' ? { deliveredAtMs: now } : {}),
            updatedAtMs: now,
          });
          this.audit(tx, { ...input, creditId: loaded.credit.creditId, action: 'consume', atMs: now });
        }
      };
    }
    const write = preparedWrite(() => {
      writeCredit();
      if (admission && admissionSnap) releaseActiveReadingInTx(tx, now, admissionSnap, admission);
      tx.set(opRef, { ...opSnap.data(), ...toStoredDocument(next) });
    });
    return Object.freeze({ next, bound: boundView(loaded), apply: () => write.apply() });
  }

  async consume(input: { ownerUserId: string; operationId: string }): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await runLedgerTransaction(this.firestore, async (tx) => {
      // D-215 P2-2: the FIRST read is the account-deletion barrier; a deleted /
      // deleting owner gets no credit write (AccountDeletedError, nothing written).
      await assertNoDeletionBarrier(tx, this.firestore, input.ownerUserId);
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded) throw new ReadingCreditUnavailableError();
      // D-214 / D-215 P2-1: only a proven independent credit is consumed here (no write otherwise).
      await this.assertLegacyBind(tx, loaded, input.ownerUserId, input.operationId);
      if (loaded.credit.state === 'consumed' && loaded.credit.operationId === input.operationId) return;
      if (loaded.credit.state !== 'reserved') throw new ReadingCreditUnavailableError();
      tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', updatedAtMs: now });
      this.audit(tx, {
        ownerUserId: input.ownerUserId,
        creditId: loaded.credit.creditId,
        action: 'consume',
        operationId: input.operationId,
        atMs: now,
      });
    });
  }

  async refund(input: { ownerUserId: string; operationId: string }): Promise<void> {
    await this.returnReserved(input.ownerUserId, input.operationId, 'refund');
  }

  async holdUnknown(input: { ownerUserId: string; operationId: string }): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await runLedgerTransaction(this.firestore, async (tx) => {
      // D-213 K11 — same as `prepareSettleOperationWithin('hold')`: no credit
      // write for a deleted / deleting account (read before any write).
      await assertNoDeletionBarrier(tx, this.firestore, input.ownerUserId);
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded) return;
      // D-213 — a credit paid through a spend decision is held only by the
      // settlement (credit + decision + review in ONE transaction), never here.
      // D-214: its bind alone refuses it too (a missing / mismatched decision
      // document never re-opens the legacy hold). D-215 P2-1: the same
      // three-valued classification (spend bind / decision document /
      // ambiguous binding → refused, nothing written).
      await this.assertLegacyBind(tx, loaded, input.ownerUserId, input.operationId);
      if (loaded.credit.state !== 'reserved') return;
      // Server timestamp: the reconcile threshold of a held credit starts here.
      tx.set(loaded.creditRef, { ...loaded.credit, state: 'held_unknown', heldAtMs: now, updatedAtMs: now });
      this.audit(tx, {
        ownerUserId: input.ownerUserId,
        creditId: loaded.credit.creditId,
        action: 'hold_unknown',
        operationId: input.operationId,
        atMs: now,
      });
    });
  }

  /**
   * D-213 — read phase of the CONTROLLED REFUND of a held fortune credit,
   * inside the caller's (spend orchestrator) transaction. Reads, in order:
   * deletion barrier, recovery record, operation link + credit, stored result,
   * pool. Refuses (throws, nothing written) unless the credit bound to THIS
   * owner's operation is `held_unknown`, the MANDATORY `bindId` matches both
   * the operation link and the credit, no recovery decision exists and no result was persisted. `apply()` (no reads, once) writes exactly the
   * existing return pattern (`applyAvailable`): E-07 fence (reason
   * `controlled_refund`) + credit available (revoked when `pendingRevocation`)
   * + pool + bind / by-operation deletes + audit `controlled_refund`, then
   * `readingCreditRecoveries/{operationId}` refunded | revoked (F13: a later
   * evidence settlement returns it unchanged). Not routed; no caller in src.
   */
  async prepareControlledRefundWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string; bindId: string; now: number },
  ): Promise<Readonly<{ disposition: 'refunded' | 'revoked'; apply(): void }>> {
    const ownerUserId = requireOwner(typeof input?.ownerUserId === 'string' ? input.ownerUserId : '');
    const operationId = typeof input?.operationId === 'string' ? input.operationId : '';
    if (!OPERATION_ID.test(operationId)) throw new ReadingCreditUnavailableError();
    const now = input.now;
    if (typeof now !== 'number' || !Number.isSafeInteger(now) || now < 0) throw new ReadingCreditUnavailableError();
    // D-213 Security B-5: the bind is MANDATORY — only the decision's own
    // credit (link bind AND credit bind) can be refunded. Missing / empty /
    // malformed → refused before any read or write.
    const bindId = typeof input.bindId === 'string' ? input.bindId : '';
    if (!BIND_ID.test(bindId)) throw new ReadingCreditUnavailableError();
    await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
    const recoveryRef = this.firestore.collection(RECOVERIES).doc(operationId);
    if ((await tx.get(recoveryRef)).exists) throw new ReadingCreditUnavailableError();
    const loaded = await this.loadBound(tx, ownerUserId, operationId);
    if (!loaded || loaded.credit.state !== 'held_unknown') throw new ReadingCreditUnavailableError();
    if (loaded.bindId !== bindId || loaded.credit.bindId !== bindId) throw new ReadingCreditUnavailableError();
    // A persisted result is delivery evidence: it is never refunded (same rule
    // as the settle refund). One of persistOnce / this refund wins: the fence
    // written here refuses a later persist; a stored result refuses this.
    if ((await tx.get(this.firestore.collection('readingOperationResults').doc(operationId))).exists) {
      throw new ReadingCreditUnavailableError();
    }
    const disposition = loaded.credit.pendingRevocation ? 'revoked' as const : 'refunded' as const;
    const returned = await this.prepareWriteAvailable(tx, loaded, ownerUserId, now, 'controlled_refund');
    const write = preparedWrite(() => {
      returned.apply();
      tx.set(recoveryRef, recoveryRecord(ownerUserId, operationId, disposition, now));
    });
    return Object.freeze({ disposition, apply: () => write.apply() });
  }

  /**
   * Settles a held credit after the provider outcome is known.
   * Not an HTTP route. Refund returns the same credit; consume keeps it spent
   * without a second provider call.
   */
  async resolveHeld(input: {
    ownerUserId: string;
    operationId: string;
    decision: 'refund' | 'consume';
  }): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await runLedgerTransaction(this.firestore, async (tx) => {
      // F2: no credit / fence write for a deleted or deleting account.
      await assertNoDeletionBarrier(tx, this.firestore, input.ownerUserId);
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded || loaded.credit.state !== 'held_unknown') {
        throw new ReadingCreditUnavailableError();
      }
      // D-214: a spend-decision credit is resolved only by the spend settlement
      // (completion commit / controlled refund), never here; nothing written.
      // D-215 P2-1: an ambiguous binding is refused the same way.
      await this.assertLegacyBind(tx, loaded, input.ownerUserId, input.operationId);
      if (input.decision === 'consume') {
        // F13: an explicit decision — no automatic process may reverse it.
        tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', resolvedConsumeAtMs: now, updatedAtMs: now });
        this.audit(tx, {
          ownerUserId: input.ownerUserId,
          creditId: loaded.credit.creditId,
          action: 'resolve_consume',
          operationId: input.operationId,
          atMs: now,
        });
        return;
      }
      await this.writeAvailable(tx, loaded, input.ownerUserId, now, 'resolve_refund');
    });
  }

  /**
   * Applies one recovery decision for a held credit. A previous consume or
   * refund is returned unchanged. Unknown evidence writes nothing, so a
   * timeout cannot become a refund and a second call cannot flip the result.
   */
  async settleHeldFromEvidence(input: {
    ownerUserId: string;
    operationId: string;
    decision: 'consume' | 'refund' | 'unknown';
  }): Promise<{ disposition: 'consumed' | 'refunded' | 'revoked' | 'still_unknown'; changed: boolean }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const operationId = input.operationId.trim();
    if (!OPERATION_ID.test(operationId)) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const recoveryRef = this.firestore.collection(RECOVERIES).doc(operationId);
    return runLedgerTransaction(this.firestore, async (tx) => {
      // F2: no credit / fence write for a deleted or deleting account.
      await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
      const prior = parseRecovery((await tx.get(recoveryRef)).data());
      if (prior) {
        if (prior.ownerUserId !== ownerUserId) throw new ReadingCreditUnavailableError();
        return { disposition: prior.disposition, changed: false };
      }
      const loaded = await this.loadBound(tx, ownerUserId, operationId);
      // D-214: a spend-decision credit is resolved only by the spend settlement
      // (completion commit / controlled refund); refused, nothing written.
      // D-215 P2-1: an ambiguous binding is refused the same way.
      if (loaded) await this.assertLegacyBind(tx, loaded, ownerUserId, operationId);
      if (!loaded || loaded.credit.state !== 'held_unknown' || input.decision === 'unknown') {
        return { disposition: 'still_unknown' as const, changed: false };
      }
      if (input.decision === 'consume') {
        // F13: an explicit decision — no automatic process may reverse it.
        tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', resolvedConsumeAtMs: now, updatedAtMs: now });
        this.audit(tx, {
          ownerUserId,
          creditId: loaded.credit.creditId,
          action: 'resolve_consume',
          operationId,
          atMs: now,
        });
        tx.set(recoveryRef, recoveryRecord(ownerUserId, operationId, 'consumed', now));
        return { disposition: 'consumed' as const, changed: true };
      }
      const disposition = loaded.credit.pendingRevocation ? 'revoked' : 'refunded';
      await this.writeAvailable(tx, loaded, ownerUserId, now, 'resolve_refund');
      tx.set(recoveryRef, recoveryRecord(ownerUserId, operationId, disposition, now));
      return { disposition, changed: true };
    });
  }

  /**
   * Writes a verified pack once for a store transaction. A second call with
   * the same store key returns the original credits. A different owner cannot
   * claim that key. The client does not choose the unit count.
   */
  async grantPurchasedPack(input: {
    ownerUserId: string;
    platform: 'android' | 'ios';
    productId: string;
    units: FortunePackSize;
    storeKey: string;
  }): Promise<{ creditIds: string[]; created: boolean; storeFinish: 'pending' | 'finished' }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const storeKey = input.storeKey.trim();
    if (!storeKey || !input.productId.trim() || !isFortunePackSize(input.units)) {
      throw new ReadingCreditUnavailableError();
    }
    if (input.platform !== 'android' && input.platform !== 'ios') {
      throw new ReadingCreditUnavailableError();
    }
    const units = input.units;
    const now = toEpochMs(this.clock.now());
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      // Same transaction, before any write: no credit is minted for a deleted /
      // deleting owner. The caller then never finishes the store purchase.
      await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
      const existingSnap = await tx.get(purchaseRef);
      if (existingSnap.exists) {
        if (existingSnap.data()?.revokedBeforeGrant === true) {
          throw new ReadingCreditPurchaseError('revoked');
        }
        const existing = parsePurchase(existingSnap.data());
        if (!existing) throw new ReadingCreditUnavailableError();
        if (existing.ownerUserId !== ownerUserId) throw new ReadingCreditPurchaseError('owned_by_other');
        if (
          existing.platform !== input.platform ||
          existing.productId !== input.productId ||
          existing.units !== units
        ) {
          throw new ReadingCreditPurchaseError('replay_mismatch');
        }
        return { creditIds: existing.creditIds, created: false, storeFinish: existing.storeFinish };
      }
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const indexRef = this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const indexSnap = await tx.get(indexRef);
      const available = stringList(poolSnap.data()?.availableIds);
      const creditIds: string[] = [];
      for (let i = 0; i < units; i += 1) {
        const creditId = randomBytes(16).toString('hex');
        creditIds.push(creditId);
        const credit: CreditDoc = {
          schemaVersion: 1,
          creditId,
          ownerUserId,
          scope: PERSONAL_FORTUNE_SCOPE,
          state: 'available',
          packSize: units,
        operationId: null,
        readingType: null,
        bindId: null,
        pendingRevocation: false,
        createdAtMs: now,
        updatedAtMs: now,
      };
      tx.set(this.firestore.collection(CREDITS).doc(creditId), credit);
      tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
        schemaVersion: 1,
        ownerUserId,
        creditId,
        action: 'grant',
        operationId: null,
        atMs: now,
        via: 'verified_store_purchase',
      });
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: [...available, ...creditIds],
        updatedAtMs: now,
      });
      tx.set(purchaseRef, {
        schemaVersion: 1,
        ownerUserId,
        platform: input.platform,
        productId: input.productId,
        units,
        creditIds,
        storeFinish: 'pending',
        source: 'verified_store_purchase',
        createdAtMs: now,
        updatedAtMs: now,
      });
      tx.set(indexRef, mergeOwnerIndex(indexSnap.data(), ownerUserId, [storeKey], creditIds, now));
      return { creditIds, created: true, storeFinish: 'pending' as const };
    });
  }

  async ensureAppleAccountToken(ownerUserId: string): Promise<string> {
    const owner = requireOwner(ownerUserId);
    const now = toEpochMs(this.clock.now());
    const ref = this.firestore.collection(ACCOUNT_TAGS).doc(docId(`apple-account\0${owner}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(ref);
      const existing = asString(snap.data()?.appleAccountToken);
      if (existing && isStoredAppleToken(existing)) return existing.toLowerCase();
      const created = randomUUID();
      tx.set(ref, {
        schemaVersion: 1,
        ownerUserId: owner,
        appleAccountToken: created,
        createdAtMs: now,
        updatedAtMs: now,
      });
      return created;
    });
  }

  async inspectPurchase(storeKey: string): Promise<FortunePurchaseView | null> {
    const key = storeKey.trim();
    if (!key) return null;
    const snap = await this.firestore.collection(PURCHASES).doc(docId(`purchase\0${key}`)).get();
    return parsePurchase(snap.data());
  }

  async markStoreFinished(input: { ownerUserId: string; storeKey: string }): Promise<void> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const storeKey = input.storeKey.trim();
    if (!storeKey) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    await runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(purchaseRef);
      const existing = parsePurchase(snap.data());
      if (!existing) throw new ReadingCreditPurchaseError('missing');
      if (existing.ownerUserId !== ownerUserId) throw new ReadingCreditPurchaseError('owned_by_other');
      if (existing.storeFinish === 'finished') return;
      tx.set(purchaseRef, { ...snap.data(), storeFinish: 'finished', updatedAtMs: now });
    });
  }

  /**
   * Removes only unused credits from this purchase. Reserved, consumed, and
   * held credits stay. The pool is never driven below the credits that remain.
   * No debt balance is written.
   */
  async revokeUnusedFromPurchase(input: {
    ownerUserId: string;
    storeKey: string;
  }): Promise<{ revoked: number; retained: number } | null> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const storeKey = input.storeKey.trim();
    if (!storeKey) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const purchaseSnap = await tx.get(purchaseRef);
      const purchase = parsePurchase(purchaseSnap.data());
      if (!purchase) return null;
      if (purchase.ownerUserId !== ownerUserId) throw new ReadingCreditPurchaseError('owned_by_other');
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const loaded = [];
      for (const creditId of purchase.creditIds) {
        const creditRef = this.firestore.collection(CREDITS).doc(creditId);
        const credit = parseCredit((await tx.get(creditRef)).data());
        loaded.push({ creditId, creditRef, credit });
      }
      let available = stringList(poolSnap.data()?.availableIds);
      let revoked = 0;
      let retained = 0;
      for (const item of loaded) {
        if (!item.credit || item.credit.ownerUserId !== ownerUserId) {
          retained += 1;
          continue;
        }
        if (item.credit.state !== 'available') {
          if (item.credit.state === 'reserved' || item.credit.state === 'held_unknown') {
            tx.set(item.creditRef, { ...item.credit, pendingRevocation: true, updatedAtMs: now });
          }
          if (item.credit.state !== 'revoked') retained += 1;
          continue;
        }
        available = available.filter((id) => id !== item.creditId);
        tx.set(item.creditRef, { ...item.credit, state: 'revoked', updatedAtMs: now });
        tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
          schemaVersion: 1,
          ownerUserId,
          creditId: item.creditId,
          action: 'revoke_unused',
          operationId: null,
          atMs: now,
          via: 'verified_store_purchase',
        });
        revoked += 1;
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: available,
        updatedAtMs: now,
      });
      tx.set(purchaseRef, { ...purchaseSnap.data(), revokedAtMs: now, updatedAtMs: now });
      return { revoked, retained };
    });
  }

  /**
   * Applies one verified store revocation. The same notification id is a no-op.
   * A token that has not been granted yet is tombstoned so a later grant cannot
   * mint credits. Other purchases are not read.
   */
  async applyStoreRevocation(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    eventAtMs: number;
  }): Promise<{ disposition: 'replayed' | 'revoked' | 'tombstoned'; revoked: number; retained: number }> {
    const notificationId = input.notificationId.trim();
    const storeKey = input.storeKey.trim();
    const productId = input.productId.trim();
    if (!notificationId || !storeKey || !productId) throw new ReadingCreditUnavailableError();
    if (input.platform !== 'android' && input.platform !== 'ios') throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${notificationId}`));
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const noticeSnap = await tx.get(noticeRef);
      if (noticeSnap.data()?.status === 'applied') {
        return { disposition: 'replayed' as const, revoked: 0, retained: 0 };
      }
      const purchaseSnap = await tx.get(purchaseRef);
      const purchase = parsePurchase(purchaseSnap.data());
      if (!purchase) {
        if (purchaseSnap.data()?.revokedBeforeGrant === true) {
          tx.set(noticeRef, noticeRecord(input, storeKey, 'applied', now));
          return { disposition: 'replayed' as const, revoked: 0, retained: 0 };
        }
        tx.set(purchaseRef, {
          schemaVersion: 1,
          revokedBeforeGrant: true,
          platform: input.platform,
          productId,
          creditIds: [],
          revokedAtMs: now,
          updatedAtMs: now,
        });
        tx.set(noticeRef, noticeRecord(input, storeKey, 'applied', now));
        return { disposition: 'tombstoned' as const, revoked: 0, retained: 0 };
      }
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${purchase.ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const loaded = [];
      for (const creditId of purchase.creditIds) {
        const creditRef = this.firestore.collection(CREDITS).doc(creditId);
        loaded.push({ creditId, creditRef, credit: parseCredit((await tx.get(creditRef)).data()) });
      }
      let available = stringList(poolSnap.data()?.availableIds);
      let revoked = 0;
      let retained = 0;
      for (const item of loaded) {
        if (!item.credit || item.credit.ownerUserId !== purchase.ownerUserId) {
          retained += 1;
          continue;
        }
        if (item.credit.state !== 'available') {
          if (item.credit.state === 'reserved' || item.credit.state === 'held_unknown') {
            tx.set(item.creditRef, { ...item.credit, pendingRevocation: true, updatedAtMs: now });
          }
          if (item.credit.state !== 'revoked') retained += 1;
          continue;
        }
        available = available.filter((id) => id !== item.creditId);
        tx.set(item.creditRef, { ...item.credit, state: 'revoked', updatedAtMs: now });
        revoked += 1;
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId: purchase.ownerUserId,
        availableIds: available,
        updatedAtMs: now,
      });
      tx.set(purchaseRef, { ...purchaseSnap.data(), revokedAtMs: now, updatedAtMs: now });
      tx.set(noticeRef, noticeRecord(input, storeKey, 'applied', now));
      return { disposition: 'revoked' as const, revoked, retained };
    });
  }

  /**
   * Returns unused credits of one purchase after the store confirms the refund
   * no longer stands. Consumed and held credits stay. A tombstone cannot mint
   * a new pack. The same notice does not restore twice.
   */
  async restoreRevokedFromPurchase(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    eventAtMs: number;
  }): Promise<{ disposition: 'replayed' | 'restored' | 'sealed' | 'unchanged'; restored: number }> {
    const notificationId = input.notificationId.trim();
    const storeKey = input.storeKey.trim();
    const productId = input.productId.trim();
    if (!notificationId || !storeKey || !productId) throw new ReadingCreditUnavailableError();
    if (input.platform !== 'android' && input.platform !== 'ios') throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${notificationId}`));
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const noticeSnap = await tx.get(noticeRef);
      if (noticeSnap.data()?.status === 'applied') {
        return { disposition: 'replayed' as const, restored: 0 };
      }
      const purchaseSnap = await tx.get(purchaseRef);
      const sealed = purchaseSnap.data()?.revokedBeforeGrant === true;
      const purchase = parsePurchase(purchaseSnap.data());
      const notice = {
        notificationId,
        platform: input.platform,
        productId,
        intent: 'restore' as const,
        eventAtMs: input.eventAtMs,
      };
      if (sealed || !purchase || purchase.platform !== input.platform || purchase.productId !== productId) {
        tx.set(noticeRef, noticeRecord(notice, storeKey, 'applied', now));
        return { disposition: sealed ? 'sealed' as const : 'unchanged' as const, restored: 0 };
      }
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${purchase.ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const loaded = [];
      for (const creditId of purchase.creditIds) {
        const creditRef = this.firestore.collection(CREDITS).doc(creditId);
        loaded.push({ creditId, creditRef, credit: parseCredit((await tx.get(creditRef)).data()) });
      }
      let available = stringList(poolSnap.data()?.availableIds);
      let restored = 0;
      let changed = false;
      for (const item of loaded) {
        if (!item.credit || item.credit.ownerUserId !== purchase.ownerUserId) continue;
        if (item.credit.state === 'revoked') {
          if (!available.includes(item.creditId)) available.push(item.creditId);
          tx.set(item.creditRef, {
            ...item.credit,
            state: 'available',
            pendingRevocation: false,
            operationId: null,
            readingType: null,
            bindId: null,
            updatedAtMs: now,
          });
          this.audit(tx, {
            ownerUserId: purchase.ownerUserId,
            creditId: item.creditId,
            action: 'restore_unused',
            operationId: null,
            atMs: now,
          });
          restored += 1;
          changed = true;
          continue;
        }
        if (
          (item.credit.state === 'reserved' || item.credit.state === 'held_unknown')
          && item.credit.pendingRevocation
        ) {
          tx.set(item.creditRef, { ...item.credit, pendingRevocation: false, updatedAtMs: now });
          changed = true;
        }
      }
      if (restored > 0) {
        tx.set(poolRef, {
          schemaVersion: 1,
          ownerUserId: purchase.ownerUserId,
          availableIds: available,
          updatedAtMs: now,
        });
      }
      tx.set(purchaseRef, { ...purchaseSnap.data(), restoredAtMs: now, updatedAtMs: now });
      tx.set(noticeRef, noticeRecord(notice, storeKey, 'applied', now));
      return { disposition: changed ? 'restored' as const : 'unchanged' as const, restored };
    });
  }

  async savePendingNotice(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    intent: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  }): Promise<'pending' | 'applied'> {
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${input.notificationId.trim()}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(noticeRef);
      if (snap.data()?.status === 'applied') return 'applied' as const;
      tx.set(noticeRef, noticeRecord(input, input.storeKey, 'pending', now));
      return 'pending' as const;
    });
  }

  async markNoticeApplied(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    intent: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  }): Promise<'applied' | 'replayed'> {
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${input.notificationId.trim()}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(noticeRef);
      if (snap.data()?.status === 'applied') return 'replayed' as const;
      tx.set(noticeRef, noticeRecord(input, input.storeKey, 'applied', now));
      return 'applied' as const;
    });
  }

  async readNotice(notificationId: string): Promise<{
    status: 'applied' | 'pending';
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    intent: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  } | null> {
    const snap = await this.firestore.collection(NOTICES).doc(docId(`notice\0${notificationId.trim()}`)).get();
    const data = snap.data();
    if (!data) return null;
    const status = data.status;
    const platform = data.platform;
    const intent = data.intent;
    const storeKey = asString(data.storeKey);
    const productId = asString(data.productId);
    if ((status !== 'applied' && status !== 'pending') || !storeKey || !productId) return null;
    if (platform !== 'android' && platform !== 'ios') return null;
    if (intent !== 'revoke' && intent !== 'observe' && intent !== 'restore') return null;
    return {
      status,
      storeKey,
      platform,
      productId,
      intent,
      eventAtMs: typeof data.eventAtMs === 'number' ? data.eventAtMs : 0,
    };
  }

  /**
   * Removes this owner's indexed credits and pool. The purchase doc stays as an
   * ownerless tombstone so the same store transaction cannot be granted again.
   * Account deletion uses the owner-query sweep, which also covers events and grants.
   */
  async purgeOwnerFortuneRecords(ownerUserId: string): Promise<{ credits: number; purchases: number }> {
    const owner = requireOwner(ownerUserId);
    const now = toEpochMs(this.clock.now());
    const indexRef = this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`));
    const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${owner}`));
    const tagRef = this.firestore.collection(ACCOUNT_TAGS).doc(docId(`apple-account\0${owner}`));
    return runLedgerTransaction(this.firestore, async (tx) => {
      const indexSnap = await tx.get(indexRef);
      const poolSnap = await tx.get(poolRef);
      const tagSnap = await tx.get(tagRef);
      const storeKeys = stringList(indexSnap.data()?.storeKeys);
      const creditIds = new Set(stringList(indexSnap.data()?.creditIds));
      const purchases = [];
      for (const storeKey of storeKeys) {
        const ref = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
        const snap = await tx.get(ref);
        purchases.push({ ref, data: snap.data() });
        for (const creditId of stringList(snap.data()?.creditIds)) creditIds.add(creditId);
      }
      const credits = [];
      for (const creditId of creditIds) {
        const ref = this.firestore.collection(CREDITS).doc(creditId);
        credits.push({ ref, data: (await tx.get(ref)).data() });
      }
      let deletedCredits = 0;
      for (const item of credits) {
        if (item.data?.ownerUserId !== owner) continue;
        tx.delete(item.ref);
        const bindId = asString(item.data.bindId);
        const operationId = asString(item.data.operationId);
        if (bindId) tx.delete(this.firestore.collection(BINDS).doc(bindId));
        if (operationId) tx.delete(this.firestore.collection(BY_OP).doc(operationId));
        deletedCredits += 1;
      }
      let deletedPurchases = 0;
      for (const item of purchases) {
        if (item.data?.ownerUserId !== owner) continue;
        const platform = item.data.platform === 'ios' ? 'ios' : 'android';
        tx.set(item.ref, {
          schemaVersion: 1,
          revokedBeforeGrant: true,
          platform,
          productId: asString(item.data.productId),
          creditIds: [],
          purgedAtMs: now,
          updatedAtMs: now,
        });
        deletedPurchases += 1;
      }
      if (poolSnap.exists && poolSnap.data()?.ownerUserId === owner) tx.delete(poolRef);
      if (indexSnap.exists && indexSnap.data()?.ownerUserId === owner) tx.delete(indexRef);
      if (tagSnap.exists && tagSnap.data()?.ownerUserId === owner) tx.delete(tagRef);
      return { credits: deletedCredits, purchases: deletedPurchases };
    });
  }

  /**
   * Store-reviewer credits still AVAILABLE for this account become revoked
   * (out of the pool), so ended review access never leaves a free reading.
   * Purchased credits (no origin) and reserved / held / consumed credits are
   * never touched: an in-flight reading settles normally, and a refunded one
   * is swept on the next call. Returns how many were revoked.
   */
  async revokeUnusedReviewCredits(ownerUserId: string): Promise<number> {
    const owner = requireOwner(ownerUserId);
    const now = toEpochMs(this.clock.now());
    return runLedgerTransaction(this.firestore, async (tx) => {
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${owner}`));
      const available = stringList((await tx.get(poolRef)).data()?.availableIds);
      const loaded: Array<{ ref: FirestoreDocRefLike; credit: CreditDoc }> = [];
      for (const creditId of available) {
        const ref = this.firestore.collection(CREDITS).doc(creditId);
        const credit = parseCredit((await tx.get(ref)).data());
        if (credit) loaded.push({ ref, credit });
      }
      const review = loaded.filter(({ credit }) =>
        credit.origin === 'review_access' && credit.ownerUserId === owner && credit.state === 'available');
      if (review.length === 0) return 0;
      const revoked = new Set(review.map(({ credit }) => credit.creditId));
      for (const { ref, credit } of review) {
        tx.set(ref, { ...credit, state: 'revoked', updatedAtMs: now });
        this.audit(tx, { ownerUserId: owner, creditId: credit.creditId, action: 'revoke_review_unused', operationId: null, atMs: now });
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId: owner,
        availableIds: available.filter((id) => !revoked.has(id)),
        updatedAtMs: now,
      });
      return revoked.size;
    });
  }

  async availableCount(ownerUserId: string): Promise<number> {
    const snap = await this.firestore.collection(POOLS).doc(docId(`pool\0${requireOwner(ownerUserId)}`)).get();
    return stringList(snap.data()?.availableIds).length;
  }

  /** Counts this account only. Held credits are not available and not refunded. */
  async accountSummary(ownerUserId: string): Promise<{ available: number; reserved: number; held: number }> {
    const owner = requireOwner(ownerUserId);
    const pool = await this.firestore.collection(POOLS).doc(docId(`pool\0${owner}`)).get();
    const index = await this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`)).get();
    let reserved = 0;
    let held = 0;
    for (const creditId of stringList(index.data()?.creditIds)) {
      const credit = parseCredit((await this.firestore.collection(CREDITS).doc(creditId).get()).data());
      if (!credit || credit.ownerUserId !== owner) continue;
      if (credit.state === 'reserved') reserved += 1;
      if (credit.state === 'held_unknown') held += 1;
    }
    return { available: stringList(pool.data()?.availableIds).length, reserved, held };
  }

  /**
   * Held credits for this account only. Revoked and consumed credits are omitted.
   * The caller cannot ask for another account.
   */
  async listHeldOperations(ownerUserId: string): Promise<Array<{ operationId: string; readingType: 'coffee' | 'palm' }>> {
    const owner = requireOwner(ownerUserId);
    const index = await this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`)).get();
    const found: Array<{ operationId: string; readingType: 'coffee' | 'palm' }> = [];
    for (const creditId of stringList(index.data()?.creditIds)) {
      const credit = parseCredit((await this.firestore.collection(CREDITS).doc(creditId).get()).data());
      if (!credit || credit.ownerUserId !== owner || credit.state !== 'held_unknown') continue;
      if (!credit.operationId || !OPERATION_ID.test(credit.operationId)) continue;
      if (credit.readingType !== 'coffee' && credit.readingType !== 'palm') continue;
      found.push({ operationId: credit.operationId, readingType: credit.readingType });
    }
    found.sort((a, b) => a.operationId.localeCompare(b.operationId));
    return found;
  }

  async inspectByOperation(operationId: string): Promise<CreditView | null> {
    const link = await this.firestore.collection(BY_OP).doc(operationId).get();
    const creditId = asString(link.data()?.creditId);
    if (!creditId) return null;
    const snap = await this.firestore.collection(CREDITS).doc(creditId).get();
    const credit = parseCredit(snap.data());
    if (!credit) return null;
    return {
      creditId: credit.creditId,
      ownerUserId: credit.ownerUserId,
      state: credit.state,
      packSize: credit.packSize,
      operationId: credit.operationId,
      readingType: credit.readingType,
    };
  }

  private async returnReserved(
    ownerUserId: string,
    operationId: string,
    action: 'refund' | 'abandon',
  ): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await runLedgerTransaction(this.firestore, async (tx) => {
      // F2: no credit / fence write for a deleted or deleting account.
      await assertNoDeletionBarrier(tx, this.firestore, ownerUserId);
      const loaded = await this.loadBound(tx, ownerUserId, operationId);
      // D-214: a spend-decision credit is returned only with its decision
      // (`prepareReleaseReservedWithin` / settlement release); refused, nothing written.
      // D-215 P2-1: an ambiguous binding is refused the same way.
      if (loaded) await this.assertLegacyBind(tx, loaded, ownerUserId, operationId);
      if (!loaded || loaded.credit.state !== 'reserved') return;
      await this.writeAvailable(tx, loaded, ownerUserId, now, action);
    });
  }

  private async writeAvailable(
    tx: FirestoreTransactionLike,
    loaded: BoundCredit,
    ownerUserId: string,
    now: number,
    action: string,
  ): Promise<void> {
    // D-209 F3: read phase + write phase; same reads, writes and order.
    (await this.prepareWriteAvailable(tx, loaded, ownerUserId, now, action)).apply();
  }

  /** Reads the pool; `apply()` writes the return of `loaded` (no reads). */
  private async prepareWriteAvailable(
    tx: FirestoreTransactionLike,
    loaded: BoundCredit,
    ownerUserId: string,
    now: number,
    action: string,
  ): Promise<PreparedCreditWrite> {
    const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
    const poolSnap = await tx.get(poolRef);
    const available = stringList(poolSnap.data()?.availableIds);
    return preparedWrite(() => this.applyAvailable(tx, loaded, ownerUserId, now, action, poolRef, available));
  }

  private applyAvailable(
    tx: FirestoreTransactionLike,
    loaded: BoundCredit,
    ownerUserId: string,
    now: number,
    action: string,
    poolRef: FirestoreDocRefLike,
    available: string[],
  ): void {
    // E-07: every return of a bound credit fences its operation in the SAME
    // transaction, so no late worker can start, persist or consume it.
    if (loaded.credit.operationId) {
      writeReadingFenceInTx(tx, this.firestore, {
        ownerUserId, operationId: loaded.credit.operationId, reason: action, atMs: now,
      });
    }
    if (loaded.credit.pendingRevocation) {
      const remaining = available.filter((id) => id !== loaded.credit.creditId);
      tx.set(loaded.creditRef, {
        ...loaded.credit,
        state: 'revoked',
        pendingRevocation: false,
        operationId: null,
        readingType: null,
        bindId: null,
        updatedAtMs: now,
      });
      tx.set(poolRef, { schemaVersion: 1, ownerUserId, availableIds: remaining, updatedAtMs: now });
      if (loaded.bindId) tx.delete(this.firestore.collection(BINDS).doc(loaded.bindId));
      tx.delete(this.firestore.collection(BY_OP).doc(loaded.credit.operationId ?? 'missing'));
      this.audit(tx, {
        ownerUserId,
        creditId: loaded.credit.creditId,
        action: 'revoke_unused',
        operationId: loaded.credit.operationId,
        atMs: now,
      });
      return;
    }
    if (!available.includes(loaded.credit.creditId)) available.push(loaded.credit.creditId);
    // A returned credit carries no per-operation timestamps into its next use.
    const {
      heldAtMs: _held, deliveredAtMs: _delivered, operationGoneAtMs: _gone,
      reconcileSkippedAtMs: _skipped, reconcileSkipReason: _reason, resolvedConsumeAtMs: _resolved, ...returned
    } = loaded.credit;
    void _held; void _delivered; void _gone; void _skipped; void _reason; void _resolved;
    tx.set(loaded.creditRef, {
      ...returned,
      state: 'available',
      operationId: null,
      readingType: null,
      bindId: null,
      updatedAtMs: now,
    });
    tx.set(poolRef, { schemaVersion: 1, ownerUserId, availableIds: available, updatedAtMs: now });
    if (loaded.bindId) tx.delete(this.firestore.collection(BINDS).doc(loaded.bindId));
    tx.delete(this.firestore.collection(BY_OP).doc(loaded.credit.operationId ?? 'missing'));
    this.audit(tx, {
      ownerUserId,
      creditId: loaded.credit.creditId,
      action,
      operationId: loaded.credit.operationId,
      atMs: now,
    });
  }

  /**
   * D-215 P2-1 — three-valued binding classification of a bound credit,
   * inside the caller's transaction (read phase, before any write):
   *  - `spend`: the link or the credit bind is the spend decision's fortune
   *    bind (pure, no read), or a spend decision document exists for this
   *    (owner, operation);
   *  - `legacy`: link bind and credit bind both present, EQUAL, well-formed
   *    (64 hex), not the spend bind, and NO spend decision document (one
   *    read: `spendDecisions/{decisionIdFor}`);
   *  - `ambiguous`: anything else (missing link / credit bind, unequal or
   *    malformed binds). Never treated as an independent credit.
   */
  private async classifyBind(
    tx: FirestoreTransactionLike,
    loaded: BoundCredit,
    ownerUserId: string,
    operationId: string,
  ): Promise<'spend' | 'legacy' | 'ambiguous'> {
    if (isSpendDecisionBind(loaded, ownerUserId, operationId)) return 'spend';
    const linkBind = loaded.bindId;
    const creditBind = loaded.credit.bindId;
    if (!linkBind || !creditBind || linkBind !== creditBind || !BIND_ID.test(linkBind)) return 'ambiguous';
    const decision = await tx.get(this.firestore.collection(SPEND_DECISIONS).doc(decisionIdFor(ownerUserId, operationId)));
    return decision.exists ? 'spend' : 'legacy';
  }

  /** D-215 P2-1 — legacy entries settle ONLY a proven independent credit; anything else refused, nothing written. */
  private async assertLegacyBind(
    tx: FirestoreTransactionLike,
    loaded: BoundCredit,
    ownerUserId: string,
    operationId: string,
  ): Promise<void> {
    if ((await this.classifyBind(tx, loaded, ownerUserId, operationId)) !== 'legacy') {
      throw new ReadingCreditUnavailableError();
    }
  }

  private async loadBound(
    tx: FirestoreTransactionLike,
    ownerUserId: string,
    operationId: string,
  ): Promise<BoundCredit | null> {
    const linkSnap = await tx.get(this.firestore.collection(BY_OP).doc(operationId));
    if (!linkSnap.exists || linkSnap.data()?.ownerUserId !== ownerUserId) return null;
    const creditId = asString(linkSnap.data()?.creditId);
    if (!creditId) return null;
    const creditRef = this.firestore.collection(CREDITS).doc(creditId);
    const credit = parseCredit((await tx.get(creditRef)).data());
    if (!credit || credit.ownerUserId !== ownerUserId || credit.operationId !== operationId) return null;
    return { credit, creditRef, bindId: asString(linkSnap.data()?.bindId) };
  }

  private audit(
    tx: FirestoreTransactionLike,
    event: { ownerUserId: string; creditId: string; action: string; operationId: string | null; atMs: number },
  ): void {
    tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
      schemaVersion: 1,
      ...event,
    });
  }
}

type BoundCredit = {
  credit: CreditDoc;
  creditRef: FirestoreDocRefLike;
  bindId: string | null;
};

/**
 * D-213 P1-1 — the credit is bound through a spend decision: its link or
 * credit bind is the decision's fortune bind (`fortunePackBindIdFor`). Pure
 * (no read).
 */
function isSpendDecisionBind(loaded: BoundCredit, ownerUserId: string, operationId: string): boolean {
  const spendBind = fortunePackBindIdFor(decisionIdFor(ownerUserId, operationId));
  return loaded.bindId === spendBind || loaded.credit.bindId === spendBind;
}

/** sha256 hex document id of a bind (`docId`). */
const BIND_ID = /^[a-f0-9]{64}$/;

function boundView(loaded: BoundCredit): FortuneBoundCredit {
  return Object.freeze({
    creditId: loaded.credit.creditId,
    operationId: loaded.credit.operationId,
    linkBindId: loaded.bindId,
    creditBindId: loaded.credit.bindId,
    state: loaded.credit.state,
    readingType: loaded.credit.readingType,
  });
}

/** D-209 — a write phase that runs at most once and performs no reads. */
function preparedWrite(write: () => void): PreparedCreditWrite {
  let applied = false;
  return Object.freeze({
    apply(): void {
      if (applied) throw new ReadingCreditUnavailableError();
      applied = true;
      write();
    },
  });
}

function requireOwner(ownerUserId: string): string {
  const owner = ownerUserId.trim();
  if (!owner) throw new ReadingCreditUnavailableError();
  return owner;
}

/** D-211 F2 — reserved orchestrator id namespace (`spend-decision\0…` / `spend-decision:…`). */
function isSpendDecisionNamespace(key: string): boolean {
  return key.startsWith('spend-decision\0') || key.startsWith('spend-decision:');
}

function docId(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function mergeOwnerIndex(
  existing: Record<string, unknown> | undefined,
  ownerUserId: string,
  storeKeys: string[],
  creditIds: string[],
  now: number,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    ownerUserId,
    storeKeys: [...new Set([...stringList(existing?.storeKeys), ...storeKeys])],
    creditIds: [...new Set([...stringList(existing?.creditIds), ...creditIds])],
    updatedAtMs: now,
  };
}

function noticeRecord(
  input: {
    notificationId: string;
    platform: 'android' | 'ios';
    productId: string;
    intent?: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  },
  storeKey: string,
  status: 'applied' | 'pending',
  now: number,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    notificationId: input.notificationId.trim(),
    status,
    storeKey,
    platform: input.platform,
    productId: input.productId.trim(),
    intent: input.intent ?? 'revoke',
    eventAtMs: input.eventAtMs,
    updatedAtMs: now,
  };
}

function recoveryRecord(
  ownerUserId: string,
  operationId: string,
  disposition: 'consumed' | 'refunded' | 'revoked',
  atMs: number,
): Record<string, unknown> {
  return { schemaVersion: 1, ownerUserId, operationId, disposition, atMs };
}

function parseRecovery(value: Record<string, unknown> | undefined): {
  ownerUserId: string;
  disposition: 'consumed' | 'refunded' | 'revoked';
} | null {
  const ownerUserId = asString(value?.ownerUserId);
  const disposition = value?.disposition;
  if (!ownerUserId) return null;
  if (disposition !== 'consumed' && disposition !== 'refunded' && disposition !== 'revoked') return null;
  return { ownerUserId, disposition };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isStoredAppleToken(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function parsePurchase(value: Record<string, unknown> | undefined): FortunePurchaseView | null {
  if (!value) return null;
  const ownerUserId = asString(value.ownerUserId);
  const productId = asString(value.productId);
  const platform = value.platform;
  const units = typeof value.units === 'number' ? value.units : -1;
  const storeFinish = value.storeFinish;
  if (!ownerUserId || !productId) return null;
  if (platform !== 'android' && platform !== 'ios') return null;
  if (!isFortunePackSize(units)) return null;
  if (storeFinish !== 'pending' && storeFinish !== 'finished') return null;
  return {
    ownerUserId,
    platform,
    productId,
    units,
    creditIds: stringList(value.creditIds),
    storeFinish,
  };
}

function isActiveStatus(status: ReadingOperationRecord['status']): boolean {
  return status === 'waiting' || status === 'processing';
}

function parseCredit(value: Record<string, unknown> | undefined): CreditDoc | null {
  if (!value) return null;
  const creditId = asString(value.creditId);
  const ownerUserId = asString(value.ownerUserId);
  const state = value.state;
  const packSize = typeof value.packSize === 'number' ? value.packSize : -1;
  if (!creditId || !ownerUserId) return null;
  if (
    state !== 'available' &&
    state !== 'reserved' &&
    state !== 'consumed' &&
    state !== 'held_unknown' &&
    state !== 'revoked'
  ) {
    return null;
  }
  if (!isFortunePackSize(packSize)) return null;
  const readingType = value.readingType;
  return {
    schemaVersion: 1,
    creditId,
    ownerUserId,
    scope: PERSONAL_FORTUNE_SCOPE,
    state,
    packSize,
    operationId: asString(value.operationId),
    readingType: readingType === 'coffee' || readingType === 'palm' ? readingType : null,
    bindId: asString(value.bindId),
    pendingRevocation: value.pendingRevocation === true,
    createdAtMs: typeof value.createdAtMs === 'number' ? value.createdAtMs : 0,
    updatedAtMs: typeof value.updatedAtMs === 'number' ? value.updatedAtMs : 0,
    ...(value.origin === 'review_access' ? { origin: 'review_access' as const } : {}),
    ...(typeof value.heldAtMs === 'number' ? { heldAtMs: value.heldAtMs } : {}),
    ...(typeof value.deliveredAtMs === 'number' ? { deliveredAtMs: value.deliveredAtMs } : {}),
    ...(typeof value.operationGoneAtMs === 'number' ? { operationGoneAtMs: value.operationGoneAtMs } : {}),
    ...(typeof value.reconcileSkippedAtMs === 'number' ? { reconcileSkippedAtMs: value.reconcileSkippedAtMs } : {}),
    ...(typeof value.resolvedConsumeAtMs === 'number' ? { resolvedConsumeAtMs: value.resolvedConsumeAtMs } : {}),
    ...(value.reconcileSkipReason === 'unparsable' || value.reconcileSkipReason === 'owner_mismatch' ||
        value.reconcileSkipReason === 'waiting'
      ? { reconcileSkipReason: value.reconcileSkipReason }
      : {}),
  };
}
