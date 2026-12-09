/**
 * D-208 — REAL `deep_tarot_pass` adapter: Deep Tarot passes (preserved value
 * of retired Gems) as a protected spend source of the orchestrator. Tarot
 * only.
 *
 * `DeepTarotPassLedger` takes no external transaction, so this adapter does
 * NOT call it. It reads the same single ledger document
 * (`deepTarotPasses/{passDocId}`) with the ledger's exported parser and op
 * key, and applies the ledger's reserve / consume / release rules as pure
 * planners (parity pinned by tests) whose writes run in the orchestrator's
 * single ledger transaction (one read, then writes).
 *
 *  - reserve: an existing `ops[passOpKey(operationId)]` in ANY state means
 *    the legacy route used this operation → `corrupt_state` (the legacy
 *    `replay_window` serving is not offered here). Lazy release of abandoned
 *    holds (window elapsed) as in the ledger.
 *  - commit:  reserved → consumed. After a lazy release (settled later than
 *    DEEP_TAROT_PASS_OP_WINDOW_MS) the ledger's consume rule applies: one
 *    available pass is charged; none left → `unpaid_delivery` (thrown, no
 *    write; no new ledger state).
 *  - release: reserved → released (+1). Already lazily released → nothing to
 *    return (no write). Consumed → `corrupt_state`.
 *
 * Events go to `deepTarotPassEvents` with `ledgerDocId`, which the existing
 * owner-commerce sweep deletes with the account (with the ledger document).
 */
import { createHash } from 'node:crypto';
import type { FirestoreDocRefLike, FirestoreLike, FirestoreTransactionLike } from '../../../billing/entitlement-repository.js';
import {
  DEEP_TAROT_PASS_COLLECTIONS,
  DEEP_TAROT_PASS_OP_WINDOW_MS,
  DEEP_TAROT_PASS_PRUNE_AFTER_MS,
  parseDeepTarotPassDoc,
  passDocId,
  passOpKey,
  type DeepTarotPassLedgerDoc,
  type DeepTarotPassOpRecord,
} from '../../../reading/deep-tarot-passes.js';
import { spendCorrupt } from '../spend-decision-model.js';
import {
  issueAdapterHold,
  issueAdapterSettle,
  registerAdapterClass,
  type ProtectedHold,
  type ProtectedReserveInput,
  type ProtectedRightAdapter,
  type ProtectedSettle,
  type ProtectedSettleInput,
} from '../protected-right-adapter.js';
import { ProtectedAdapterError } from './adapter-error.js';

const SUPPORTED_KIND = 'tarot';

type PassEvent = { key: string; body: Record<string, unknown> };

// ---------------------------------------------------------------- pure planners (ledger parity)

/** Ledger `sweep` (private method) — same rules; mutates `doc`, returns released op keys. */
export function sweepDeepTarotPassDoc(doc: DeepTarotPassLedgerDoc, nowMs: number, exceptOpKey?: string): string[] {
  const released: string[] = [];
  for (const [key, op] of Object.entries(doc.ops)) {
    if (key === exceptOpKey) continue;
    if (op.state === 'reserved' && nowMs >= op.windowUntilMs) {
      doc.ops[key] = { ...op, state: 'released', closedAtMs: nowMs };
      doc.available += 1;
      released.push(key);
    } else if (op.state !== 'reserved' && op.closedAtMs != null && nowMs - op.closedAtMs > DEEP_TAROT_PASS_PRUNE_AFTER_MS) {
      delete doc.ops[key];
    }
  }
  return released;
}

/** Ledger `reserve` for a FRESH operation; `null` → no usable pass (nothing to write). */
export function planDeepTarotPassReserve(
  doc: DeepTarotPassLedgerDoc,
  opKey: string,
  nowMs: number,
): { doc: DeepTarotPassLedgerDoc; released: string[] } | null {
  if (doc.ops[opKey]) throw spendCorrupt();
  const next = cloneDoc(doc);
  const released = sweepDeepTarotPassDoc(next, nowMs);
  if (next.available < 1) return null;
  next.available -= 1;
  next.ops[opKey] = {
    state: 'reserved', reservedAtMs: nowMs, windowUntilMs: nowMs + DEEP_TAROT_PASS_OP_WINDOW_MS, closedAtMs: null,
  };
  return { doc: next, released };
}

/** Ledger `consume` of a held operation (reserved, or lazily released → charge one available pass). */
export function planDeepTarotPassConsume(doc: DeepTarotPassLedgerDoc, opKey: string, nowMs: number): DeepTarotPassLedgerDoc {
  const op = requireOp(doc, opKey);
  if (op.state === 'consumed') throw spendCorrupt();
  const next = cloneDoc(doc);
  if (op.state === 'released') {
    if (next.available < 1) throw new ProtectedAdapterError('unpaid_delivery');
    next.available -= 1;
  }
  next.ops[opKey] = { ...op, state: 'consumed', closedAtMs: nowMs };
  return next;
}

/** Ledger `release` (final attempt); `null` → already lazily released, nothing to return. */
export function planDeepTarotPassRelease(
  doc: DeepTarotPassLedgerDoc,
  opKey: string,
  nowMs: number,
): DeepTarotPassLedgerDoc | null {
  const op = requireOp(doc, opKey);
  if (op.state === 'consumed') throw spendCorrupt();
  if (op.state === 'released') return null;
  const next = cloneDoc(doc);
  next.ops[opKey] = { ...op, state: 'released', closedAtMs: nowMs };
  next.available += 1;
  return next;
}

// ---------------------------------------------------------------- adapter

export class DeepTarotPassAdapter implements ProtectedRightAdapter {
  readonly adapterId = 'deep_tarot_pass' as const;

  constructor(private readonly store: FirestoreLike) {
    if (!store || typeof store.collection !== 'function' || typeof store.runTransaction !== 'function') {
      throw spendCorrupt();
    }
  }

  supports(readingKind: string): boolean {
    return readingKind === SUPPORTED_KIND;
  }

  async prepareReserve(tx: FirestoreTransactionLike, input: ProtectedReserveInput): Promise<ProtectedHold | null> {
    if (!this.supports(input.readingKind)) return null;
    const ref = this.ref(input.identityKey);
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const doc = parse(snap.data(), input.identityKey, input.nowMs);
    const opKey = passOpKey(input.operationId);
    const plan = planDeepTarotPassReserve(doc, opKey, input.nowMs);
    if (plan === null) return null;
    const events: PassEvent[] = [
      ...plan.released.map((key) => ({ key: `released_stale\0${key}`, body: { event: 'released_stale', opKey: key } })),
      { key: `reserved\0${opKey}`, body: { event: 'reserved', opKey, decisionId: input.decisionId } },
    ];
    return issueAdapterHold(opKey, () => {
      tx.set(ref, { ...plan.doc });
      this.writeEvents(tx, input.identityKey, input.nowMs, input.decisionId, events);
    });
  }

  async prepareSettle(tx: FirestoreTransactionLike, input: ProtectedSettleInput): Promise<ProtectedSettle> {
    if (!this.supports(input.readingKind)) throw spendCorrupt();
    if (input.action !== 'commit' && input.action !== 'release') throw spendCorrupt();
    const opKey = passOpKey(input.operationId);
    if (input.holdRef !== opKey) throw spendCorrupt();
    const ref = this.ref(input.identityKey);
    const snap = await tx.get(ref);
    if (!snap.exists) throw spendCorrupt();
    const doc = parse(snap.data(), input.identityKey, input.nowMs);
    if (input.action === 'commit') {
      const next = planDeepTarotPassConsume(doc, opKey, input.nowMs);
      return issueAdapterSettle(() => {
        tx.set(ref, { ...next });
        this.writeEvents(tx, input.identityKey, input.nowMs, input.decisionId, [
          { key: `consumed\0${opKey}`, body: { event: 'consumed', opKey, decisionId: input.decisionId } },
        ]);
      });
    }
    const next = planDeepTarotPassRelease(doc, opKey, input.nowMs);
    if (next === null) return issueAdapterSettle(() => undefined);
    return issueAdapterSettle(() => {
      tx.set(ref, { ...next });
      this.writeEvents(tx, input.identityKey, input.nowMs, input.decisionId, [
        { key: `released\0${opKey}`, body: { event: 'released', opKey, decisionId: input.decisionId } },
      ]);
    });
  }

  /** Same count as `DeepTarotPassLedger.balance().available` (stale holds count as available). */
  async getHolding(identityKey: string, readingKind: string): Promise<number> {
    if (!this.supports(readingKind)) return 0;
    const snap = await this.ref(identityKey).get();
    if (!snap.exists) return 0;
    const nowMs = Date.now();
    const doc = parse(snap.data(), identityKey, nowMs);
    let stale = 0;
    for (const op of Object.values(doc.ops)) if (op.state === 'reserved' && nowMs >= op.windowUntilMs) stale += 1;
    return doc.available + stale;
  }

  private ref(identityKey: string): FirestoreDocRefLike {
    return this.store.collection(DEEP_TAROT_PASS_COLLECTIONS.ledger).doc(passDocId(identityKey));
  }

  /** Deterministic event ids (a re-run transaction rewrites the same documents). */
  private writeEvents(
    tx: FirestoreTransactionLike,
    identityKey: string,
    nowMs: number,
    decisionId: string,
    events: PassEvent[],
  ): void {
    const ledgerDocId = passDocId(identityKey);
    for (const e of events) {
      const id = createHash('sha256').update(`spend-pass-event\0${ledgerDocId}\0${decisionId}\0${e.key}`).digest('hex');
      tx.set(this.store.collection(DEEP_TAROT_PASS_COLLECTIONS.events).doc(id), { ledgerDocId, atMs: nowMs, ...e.body });
    }
  }
}

function parse(raw: Record<string, unknown> | undefined, identityKey: string, nowMs: number): DeepTarotPassLedgerDoc {
  try {
    return parseDeepTarotPassDoc(raw, identityKey, nowMs);
  } catch {
    throw spendCorrupt();
  }
}

function requireOp(doc: DeepTarotPassLedgerDoc, opKey: string): DeepTarotPassOpRecord {
  const op = doc.ops[opKey];
  if (!op || typeof op !== 'object') throw spendCorrupt();
  if (op.state !== 'reserved' && op.state !== 'consumed' && op.state !== 'released') throw spendCorrupt();
  if (typeof op.windowUntilMs !== 'number' || typeof op.reservedAtMs !== 'number') throw spendCorrupt();
  return op;
}

function cloneDoc(doc: DeepTarotPassLedgerDoc): DeepTarotPassLedgerDoc {
  return { ...doc, ops: { ...doc.ops }, migrations: { ...doc.migrations } };
}

// D-208: the ONE real class allowed for `deep_tarot_pass` (module top level, once).
registerAdapterClass('deep_tarot_pass', DeepTarotPassAdapter);
