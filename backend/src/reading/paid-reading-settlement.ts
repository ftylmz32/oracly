/**
 * D-209 — paid reading settlement: fortune-pack consume / refund and the spend
 * decision settle in ONE ledger transaction.
 *
 * NOT wired to any route or reading flow this round (PO D-209 §5). The accepted
 * fortune-pack consumption contract is unchanged: the credit is consumed (or
 * refunded + fenced) only by `FirestoreReadingCreditLedger`'s settle write
 * phase, together with the operation's ready / failed transition (F8 / F11 /
 * F13, E-07). The spend orchestrator only records its decision in the same
 * commit; it never writes the credit.
 *
 * Order inside the single transaction (Firestore: every read before any write):
 *   1. ledger read phase  (`prepareSettleOperationWithin`)
 *   2. orchestrator read phase (parameter; engine `prepareSettleWithin`)
 *   3. ledger write phase (credit consume / refund + operation transition)
 *   4. orchestrator write phase (decision committed / released + event)
 * The transaction handed to both read phases refuses writes; after step 2 it
 * refuses reads. A failure anywhere writes nothing.
 */
import { createHash } from 'node:crypto';
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';
import { toEpochMs, type ServerClock } from './clock.js';
import { parseStoredRecord, type ReadingOperationRecord } from './operation-model.js';
import {
  ReadingCreditUnavailableError,
  type CreditReadingType,
  type CreditState,
} from './reading-credit-policy.js';
import { runLedgerTransaction } from './reading-transaction.js';

// ---------------------------------------------------------------- ledger model (read / write phases)

/** A write phase: runs at most once, performs no reads. */
export type PreparedCreditWrite = { apply(): void };

/** The credit bound to one operation (read-only view). */
export type FortuneBoundCredit = Readonly<{
  creditId: string;
  operationId: string | null;
  /** `bindId` stored on the operation link (`readingCreditByOperation`). */
  linkBindId: string | null;
  /** `bindId` stored on the credit. */
  creditBindId: string | null;
  state: CreditState;
  readingType: CreditReadingType | null;
}>;

export type FortuneBoundInspection = Readonly<{
  bound: FortuneBoundCredit | null;
  /** A refund fence of this owner exists for the operation (E-07). */
  fenced: boolean;
  /** Status of this owner's operation; null when absent / foreign / unparsable. */
  operationStatus: ReadingOperationRecord['status'] | null;
}>;

export type FortuneReservePrepared =
  | Readonly<{ outcome: 'conflict'; reason: 'bind_exists' | 'operation_linked' }>
  | Readonly<{ outcome: 'reserve'; creditId: string; bindId: string; apply(): void }>;

export type PreparedSettleOperation = Readonly<{
  /** Operation after the transition; null → no bound credit, nothing to write. */
  next: ReadingOperationRecord | null;
  bound: FortuneBoundCredit | null;
  apply(): void;
}>;

export type PaidSettleDisposition = 'consume' | 'refund';

/** The ledger surface this module needs (structural; `FirestoreReadingCreditLedger`). */
export type PaidSettleLedgerPort = {
  prepareSettleOperationWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string },
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    disposition: 'consume' | 'refund' | 'hold',
    now: number,
  ): Promise<PreparedSettleOperation>;
};

/** The ledger surface of the `fortune_pack` protected-right adapter (structural). */
export type FortunePackLedgerPort = {
  prepareReserveWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; readingType: CreditReadingType; bindId: string; operationId: string; now: number },
  ): Promise<FortuneReservePrepared | null>;
  inspectBoundWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string },
  ): Promise<FortuneBoundInspection>;
  prepareReleaseReservedWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string; bindId: string; now: number },
  ): Promise<PreparedCreditWrite>;
  availableCount(ownerUserId: string): Promise<number>;
};

/**
 * D-213 PO-5 (b) — ledger surface of the CONTROLLED REFUND of a held fortune
 * credit (`FirestoreReadingCreditLedger.prepareControlledRefundWithin`).
 * Read phase only (barrier, recovery, link + credit, stored result, pool);
 * refuses unless the credit is `held_unknown`, the bind matches, no recovery
 * and no stored result exist. `apply()` writes the E-07 fence (reason
 * `controlled_refund`) + credit available / revoked + pool + bind / by-op
 * deletes + audit + `readingCreditRecoveries`. It does NOT write the
 * operation (the E-07 `OperationTransitionPort` does). For a fortune decision
 * the orchestrator therefore does NOT write the fence itself.
 */
export type FortuneControlledRefundPort = {
  prepareControlledRefundWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string; bindId: string; now: number },
  ): Promise<Readonly<{ disposition: 'refunded' | 'revoked'; apply(): void }>>;
};

/**
 * Bind id of a spend decision's fortune credit. Equals the ledger's
 * `docId("bind\0" + idempotencyKey)` for the key `"spend-decision\0" + decisionId`.
 */
export function fortunePackBindIdFor(decisionId: string): string {
  if (typeof decisionId !== 'string' || decisionId.length === 0) throw new ReadingCreditUnavailableError();
  return createHash('sha256').update(`bind\0spend-decision\0${decisionId}`).digest('hex');
}

// ---------------------------------------------------------------- settlement

/** What the reading flow settles, handed to the orchestrator read phase. */
export type ReadingFlowSettleContext = Readonly<{
  /** D-213: `hold` only from `holdUnknownPaidReading` (operation unchanged). */
  disposition: PaidSettleDisposition | 'hold';
  /** Operation record AFTER this transaction's transition (ready / failed ...). */
  operationAfter: ReadingOperationRecord;
  /**
   * The fortune credit the ledger consumes / refunds in this transaction.
   * D-211: null → no fortune credit is bound; the operation transition is
   * written by the `OperationTransitionPort` and the orchestrator settles its
   * own (energy / first free / weekly free / reading commerce) source.
   */
  bound: FortuneBoundCredit | null;
  nowMs: number;
}>;

/**
 * Orchestrator read phase (engine `prepareSettleWithin`): reads only, joins
 * this transaction, returns its writes as `apply()`. D-211: `null` is allowed
 * ONLY when `readingFlow.bound` is null and the operation has no spend
 * decision (nothing to settle here; the caller keeps its existing path).
 */
export type OrchestratorSettlePrepare = (
  tx: FirestoreTransactionLike,
  input: Readonly<{
    identityKey: string;
    operationId: string;
    action: 'commit' | 'release' | 'hold';
    nowMs: number;
    readingFlow: ReadingFlowSettleContext;
  }>,
  /** D-213: `noop` = the decision was already held (repeated hold, nothing to write). */
) => Promise<{ apply(): void; noop?: true } | null>;

/**
 * D-211 F4 — read phase of the E-07 operation transition for an operation
 * WITHOUT a fortune credit (the ledger writes the transition only for a bound
 * credit). This module does not invent an operation writer: the
 * implementation is supplied by the reading layer (it must read the operation,
 * validate `apply(current)` on that version, read the admission slot it
 * releases, and return EXACTLY the writes of the existing unpaid transition —
 * operation document + active-slot release — as a single-use, read-free
 * `apply()`). Not bound by anything in src this round.
 */
export type PreparedOperationTransition = Readonly<{
  next: ReadingOperationRecord;
  apply(): void;
}>;

export type OperationTransitionPort = {
  prepareTransitionWithin(
    tx: FirestoreTransactionLike,
    input: { ownerUserId: string; operationId: string },
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    now: number,
  ): Promise<PreparedOperationTransition>;
};

export type PaidReadingSettleInput = {
  ownerUserId: string;
  operationId: string;
  /** Operation transition (same contract as `settleOperation`'s `apply`). */
  apply: (current: ReadingOperationRecord) => ReadingOperationRecord;
  disposition: PaidSettleDisposition;
  /**
   * D-222 TX-C / KİLİT 1 — optional extra READ phase joined to the SAME
   * transaction: runs after the ledger / transition and orchestrator read
   * phases and before any write; its `apply()` is the LAST write. Used for the
   * permanent provider block of a budget refusal (provider stage
   * `prepareRejectTerminalWithin`) and for in-transaction evidence checks
   * (read only, empty `apply`). A throw here writes nothing. Not called when
   * nothing is settled (no decision → null).
   */
  alsoWithin?: (tx: FirestoreTransactionLike) => Promise<PreparedCreditWrite>;
};

export class PaidReadingSettlementPhaseError extends Error {
  constructor(readonly phase: 'write_in_read_phase' | 'read_in_write_phase') {
    super(phase);
    this.name = 'PaidReadingSettlementPhaseError';
  }
}

/**
 * One ledger transaction: fortune credit consume / refund + operation
 * transition + spend decision settle. Returns the operation after the
 * transition, or null when nothing is settled here.
 *
 * D-211 F4 (energy / first free / weekly free / reading commerce): when the
 * operation holds no fortune credit AND a `transition` port is supplied, the
 * port's read phase prepares the E-07 transition, the orchestrator read phase
 * settles the decision's own source against it, and both write in this same
 * transaction (transition first, then source + decision + event). No spend
 * decision → null, nothing written. Without a `transition` port the D-210
 * behaviour is unchanged (no fortune credit → null, orchestrator not consulted).
 */
export async function settlePaidReading(
  firestore: FirestoreLike,
  clock: ServerClock,
  ledger: PaidSettleLedgerPort,
  orchestratorPrepare: OrchestratorSettlePrepare,
  input: PaidReadingSettleInput,
  transition: OperationTransitionPort | null = null,
): Promise<ReadingOperationRecord | null> {
  if (!ledger || typeof ledger.prepareSettleOperationWithin !== 'function') throw new ReadingCreditUnavailableError();
  if (typeof orchestratorPrepare !== 'function') throw new ReadingCreditUnavailableError();
  if (transition !== null && (!transition || typeof transition.prepareTransitionWithin !== 'function')) {
    throw new ReadingCreditUnavailableError();
  }
  if (!input || typeof input.apply !== 'function') throw new ReadingCreditUnavailableError();
  if (input.alsoWithin !== undefined && typeof input.alsoWithin !== 'function') throw new ReadingCreditUnavailableError();
  const alsoWithin = input.alsoWithin ?? null;
  // `hold` is not settled here: D-213 PO-2 holds go through `holdUnknownPaidReading`.
  if (input.disposition !== 'consume' && input.disposition !== 'refund') throw new ReadingCreditUnavailableError();
  const ownerUserId = typeof input.ownerUserId === 'string' ? input.ownerUserId.trim() : '';
  const operationId = typeof input.operationId === 'string' ? input.operationId : '';
  if (!ownerUserId || !operationId) throw new ReadingCreditUnavailableError();
  const disposition = input.disposition;
  const nowMs = toEpochMs(clock.now());
  return runLedgerTransaction(firestore, async (rawTx) => {
    const phased = phasedTransaction(rawTx);
    const ledgerPart = await ledger.prepareSettleOperationWithin(
      phased.tx, { ownerUserId, operationId }, input.apply, disposition, nowMs,
    );
    if (ledgerPart.next === null || ledgerPart.bound === null) {
      if (transition === null) return null;
      // D-211 F4: no fortune credit — the E-07 transition comes from the port.
      const opPart = await transition.prepareTransitionWithin(phased.tx, { ownerUserId, operationId }, input.apply, nowMs);
      if (!opPart || !opPart.next || typeof opPart.apply !== 'function') throw new ReadingCreditUnavailableError();
      const own = await orchestratorPrepare(phased.tx, Object.freeze({
        identityKey: ownerUserId,
        operationId,
        action: disposition === 'consume' ? 'commit' as const : 'release' as const,
        nowMs,
        readingFlow: Object.freeze({ disposition, operationAfter: opPart.next, bound: null, nowMs }),
      }));
      if (own === null) return null;
      if (typeof own.apply !== 'function') throw new ReadingCreditUnavailableError();
      // D-222 TX-C: the extra read phase, still before every write.
      const extra = alsoWithin ? await alsoWithin(phased.tx) : null;
      if (extra !== null && (!extra || typeof extra.apply !== 'function')) throw new ReadingCreditUnavailableError();
      phased.startWrites();
      opPart.apply();
      own.apply();
      extra?.apply();
      return opPart.next;
    }
    const spend = await orchestratorPrepare(phased.tx, Object.freeze({
      identityKey: ownerUserId,
      operationId,
      action: disposition === 'consume' ? 'commit' as const : 'release' as const,
      nowMs,
      readingFlow: Object.freeze({ disposition, operationAfter: ledgerPart.next, bound: ledgerPart.bound, nowMs }),
    }));
    if (!spend || typeof spend.apply !== 'function') throw new ReadingCreditUnavailableError();
    const extra = alsoWithin ? await alsoWithin(phased.tx) : null;
    if (extra !== null && (!extra || typeof extra.apply !== 'function')) throw new ReadingCreditUnavailableError();
    phased.startWrites();
    ledgerPart.apply();
    spend.apply();
    extra?.apply();
    return ledgerPart.next;
  });
}

/**
 * D-210 F4 — `settlePaidReading` bound to its dependencies: the ledger and
 * the orchestrator read phase (`createSpendReadingFlowSettle` of the spend
 * orchestrator). NOT routed and not called from any reading flow this round:
 * wiring it needs the PO decisions F1 / F2 / reading-commerce (BLOCKED).
 * Dependencies are checked once; every call is one ledger transaction.
 */
export function bindPaidReadingSettlement(
  firestore: FirestoreLike,
  clock: ServerClock,
  ledger: PaidSettleLedgerPort,
  orchestratorPrepare: OrchestratorSettlePrepare,
  transition: OperationTransitionPort | null = null,
): (input: PaidReadingSettleInput) => Promise<ReadingOperationRecord | null> {
  if (!firestore || typeof firestore.runTransaction !== 'function') throw new ReadingCreditUnavailableError();
  if (!clock || typeof clock.now !== 'function') throw new ReadingCreditUnavailableError();
  if (!ledger || typeof ledger.prepareSettleOperationWithin !== 'function') throw new ReadingCreditUnavailableError();
  if (typeof orchestratorPrepare !== 'function') throw new ReadingCreditUnavailableError();
  // D-211: optional E-07 transition port (fortune-less settlement); checked once.
  if (transition !== null && (!transition || typeof transition.prepareTransitionWithin !== 'function')) {
    throw new ReadingCreditUnavailableError();
  }
  return Object.freeze((input: PaidReadingSettleInput) =>
    settlePaidReading(firestore, clock, ledger, orchestratorPrepare, input, transition));
}

export type PaidReadingHoldInput = { ownerUserId: string; operationId: string };

/**
 * D-213 PO-2 — server-only HOLD of a paid reading whose provider outcome is
 * unknown (worker, provider stage `provider_outcome_unknown` / `in_flight`).
 * ONE ledger transaction:
 *   1. ledger read phase `prepareSettleOperationWithin(…, 'hold')` with an
 *      IDENTITY transition (the operation is not changed, it stays
 *      `processing`); no fortune credit → nothing from the ledger;
 *   2. orchestrator read phase (action `hold`): decision reserved →
 *      held_unknown + heldAtMs + `hold` event + durable review record;
 *      energy stays reserved; out-of-scope sources → `out_of_scope`;
 *   3. write phase: fortune credit `held_unknown` + decision + event + review.
 * If either record cannot be written nothing is written. A repeated hold
 * (decision and credit already held) writes NOTHING. No spend decision and no
 * fortune credit → null (nothing written). Not routed; no client can reach it.
 * Returns `held`, `replayed` or null.
 */
export async function holdUnknownPaidReading(
  firestore: FirestoreLike,
  clock: ServerClock,
  ledger: PaidSettleLedgerPort,
  orchestratorPrepare: OrchestratorSettlePrepare,
  input: PaidReadingHoldInput,
): Promise<'held' | 'replayed' | null> {
  if (!firestore || typeof firestore.runTransaction !== 'function') throw new ReadingCreditUnavailableError();
  if (!ledger || typeof ledger.prepareSettleOperationWithin !== 'function') throw new ReadingCreditUnavailableError();
  if (typeof orchestratorPrepare !== 'function') throw new ReadingCreditUnavailableError();
  const ownerUserId = typeof input?.ownerUserId === 'string' ? input.ownerUserId.trim() : '';
  const operationId = typeof input?.operationId === 'string' ? input.operationId : '';
  if (!ownerUserId || ownerUserId !== input.ownerUserId || !operationId) throw new ReadingCreditUnavailableError();
  const nowMs = toEpochMs(clock.now());
  const unchanged = (current: ReadingOperationRecord): ReadingOperationRecord => current;
  return runLedgerTransaction(firestore, async (rawTx) => {
    const phased = phasedTransaction(rawTx);
    const ledgerPart = await ledger.prepareSettleOperationWithin(
      phased.tx, { ownerUserId, operationId }, unchanged, 'hold', nowMs,
    );
    const fortune = ledgerPart.next !== null && ledgerPart.bound !== null;
    let operation = ledgerPart.next;
    if (!fortune) {
      operation = parseStoredRecord(
        (await phased.tx.get(firestore.collection('readingOperations').doc(operationId))).data(),
      );
    }
    if (!operation || operation.ownerUserId !== ownerUserId || operation.operationId !== operationId) {
      throw new ReadingCreditUnavailableError();
    }
    const own = await orchestratorPrepare(phased.tx, Object.freeze({
      identityKey: ownerUserId,
      operationId,
      action: 'hold' as const,
      nowMs,
      readingFlow: Object.freeze({
        disposition: 'hold' as const, operationAfter: operation, bound: fortune ? ledgerPart.bound : null, nowMs,
      }),
    }));
    if (own === null) {
      if (fortune) throw new ReadingCreditUnavailableError();
      return null;
    }
    if (typeof own.apply !== 'function') throw new ReadingCreditUnavailableError();
    const replay = own.noop === true && (!fortune || ledgerPart.bound?.state === 'held_unknown');
    phased.startWrites();
    if (replay) return 'replayed';
    if (fortune) ledgerPart.apply();
    own.apply();
    return 'held';
  });
}

/** Read phase: writes refused. Write phase: reads refused. */
function phasedTransaction(tx: FirestoreTransactionLike): { tx: FirestoreTransactionLike; startWrites(): void } {
  let writing = false;
  const guardWrite = (): void => {
    if (!writing) throw new PaidReadingSettlementPhaseError('write_in_read_phase');
  };
  const phased: FirestoreTransactionLike = {
    get: (ref: FirestoreDocRefLike) => {
      // Thrown synchronously, like the SDK's own read-after-write guard.
      if (writing) throw new PaidReadingSettlementPhaseError('read_in_write_phase');
      return tx.get(ref);
    },
    set: (ref, data) => {
      guardWrite();
      return tx.set(ref, data);
    },
    update: (ref, data) => {
      guardWrite();
      return tx.update(ref, data);
    },
    delete: (ref) => {
      guardWrite();
      return tx.delete(ref);
    },
  };
  return {
    tx: phased,
    startWrites(): void {
      writing = true;
    },
  };
}
