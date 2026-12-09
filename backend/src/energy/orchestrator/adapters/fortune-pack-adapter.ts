/**
 * D-209 — REAL `fortune_pack` adapter (personal fortune credits of
 * `FirestoreReadingCreditLedger`) as a protected spend source. Coffee only
 * (palm is outside the orchestrator scope). NOT wired to any route.
 *
 * Accepted consumption contract (F8 / F11 / F13, E-07) unchanged: the ONLY
 * writer of a consume is the ledger's settle write phase, committed together
 * with the operation's ready transition (paid-reading-settlement). This adapter
 * never writes a consume.
 *
 * reserve  == `reserveForCreate` inside the orchestrator transaction, with
 *             bindId = sha256("bind\0spend-decision\0" + decisionId). An
 *             operation that already holds a credit (or an existing bind) is
 *             `corrupt_state`, NEVER `null`: a null would let the orchestrator
 *             fall through to Oracle Energy and charge the reading twice.
 *             No available credit → null.
 * commit   == validation only, no write. Through the plain adapter interface
 *             (user port) a credit that is still reserved / held is REFUSED
 *             (`fortune_pack_blocked`): only the reading-flow settlement may
 *             consume it. An already consumed credit commits the decision.
 * release  == operation `waiting` + credit reserved → `releaseReservation`
 *             (abandon: fence + credit back + link deletes + audit) in the
 *             orchestrator transaction. A credit the ledger already returned
 *             (fence of this owner, no link) → no write. Anything else is
 *             refused; a processing / failed operation is refunded by the
 *             reading flow (ledger refund in the settlement transaction).
 *
 * D-213: `inspectLedgerOutcomeWithin` (PO-4 ledger sync, read only) and
 * `prepareControlledRefundWithin` (PO-5 (b), through the ledger's
 * `prepareControlledRefundWithin`; BLOCKED while the ledger lacks it).
 *
 * The factory stays closed this round (`createFortunePackAdapter` refuses):
 * the production orchestrator factory keeps failing closed until the engine
 * `prepareSettleWithin` and the user-port commit refusal exist (D-209 F4).
 * This module imports the ledger only through a structural port.
 */
import type { FirestoreLike, FirestoreTransactionLike } from '../../../billing/entitlement-repository.js';
import {
  fortunePackBindIdFor,
  type FortuneControlledRefundPort,
  type FortunePackLedgerPort,
  type ReadingFlowSettleContext,
} from '../../../reading/paid-reading-settlement.js';
import { READING_CREDIT_RECOVERIES_COLLECTION } from '../spend-operation-binding.js';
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
import { spendCorrupt } from '../spend-decision-model.js';
import { ProtectedAdapterError } from './adapter-error.js';

/** Factory status this round: the real adapter exists, its factory stays closed. */
export const FORTUNE_PACK_ADAPTER_STATUS = 'blocked' as const;

const SUPPORTED_KIND = 'coffee';
const READING_TYPE = 'coffee' as const;

export class FortunePackAdapter implements ProtectedRightAdapter {
  readonly adapterId = 'fortune_pack' as const;
  private readonly ledger: FortunePackLedgerPort;

  constructor(ledger?: FortunePackLedgerPort) {
    if (!ledger || typeof ledger.prepareReserveWithin !== 'function'
      || typeof ledger.inspectBoundWithin !== 'function'
      || typeof ledger.prepareReleaseReservedWithin !== 'function'
      || typeof ledger.availableCount !== 'function') {
      throw new ProtectedAdapterError('fortune_pack_blocked');
    }
    this.ledger = ledger;
  }

  supports(readingKind: string): boolean {
    return readingKind === SUPPORTED_KIND;
  }

  async prepareReserve(tx: FirestoreTransactionLike, input: ProtectedReserveInput): Promise<ProtectedHold | null> {
    if (!this.supports(input.readingKind)) return null;
    const bindId = fortunePackBindIdFor(input.decisionId);
    const prepared = await this.ledger.prepareReserveWithin(tx, {
      ownerUserId: input.identityKey,
      readingType: READING_TYPE,
      bindId,
      operationId: input.operationId,
      now: input.nowMs,
    });
    if (prepared === null) return null;
    // Existing credit link / bind for this operation: never a second source.
    if (prepared.outcome !== 'reserve' || prepared.bindId !== bindId) throw spendCorrupt();
    return issueAdapterHold(bindId, () => prepared.apply(), this);
  }

  /** Plain interface (user port): see the module comment. */
  async prepareSettle(tx: FirestoreTransactionLike, input: ProtectedSettleInput): Promise<ProtectedSettle> {
    const bindId = this.checkSettleInput(input);
    const view = await this.ledger.inspectBoundWithin(tx, { ownerUserId: input.identityKey, operationId: input.operationId });
    const bound = view.bound;
    if (bound === null) {
      // Already returned by the ledger (refund / reconcile / abandon): the
      // fence of this owner proves it; nothing left to write.
      if (input.action === 'release' && view.fenced) return issueAdapterSettle(() => undefined, this);
      throw spendCorrupt();
    }
    this.checkBound(bound, bindId, input.operationId);
    if (input.action === 'commit') {
      if (bound.state === 'consumed') return issueAdapterSettle(() => undefined, this);
      if (bound.state === 'reserved' || bound.state === 'held_unknown') {
        throw new ProtectedAdapterError('fortune_pack_blocked'); // consume only through the reading flow
      }
      throw spendCorrupt();
    }
    if (bound.state === 'reserved' && view.operationStatus === 'waiting') {
      const released = await this.ledger.prepareReleaseReservedWithin(tx, {
        ownerUserId: input.identityKey,
        operationId: input.operationId,
        bindId,
        now: input.nowMs,
      });
      return issueAdapterSettle(() => released.apply(), this);
    }
    if (bound.state === 'reserved' || bound.state === 'held_unknown') {
      throw new ProtectedAdapterError('fortune_pack_blocked'); // refund only through the reading flow
    }
    throw spendCorrupt();
  }

  /**
   * Reading-flow settlement (engine `prepareSettleWithin`, same transaction as
   * the ledger consume / refund). Validation only: the ledger's write phase
   * consumes or refunds the credit; this settle writes nothing.
   */
  async prepareReadingFlowSettle(
    tx: FirestoreTransactionLike,
    input: ProtectedSettleInput,
    flow: ReadingFlowSettleContext,
  ): Promise<ProtectedSettle> {
    const bindId = this.checkSettleInput(input);
    // D-211: a fortune-less flow (`bound === null`) never settles a fortune credit.
    if (!flow || !flow.bound || flow.bound.linkBindId !== bindId || flow.bound.creditBindId !== bindId) throw spendCorrupt();
    const bound = flow.bound;
    if (flow.operationAfter.operationId !== input.operationId
      || flow.operationAfter.ownerUserId !== input.identityKey) {
      throw spendCorrupt();
    }
    const expected = input.action === 'commit' ? 'consume' : 'refund';
    if (flow.disposition !== expected) throw spendCorrupt();
    const view = await this.ledger.inspectBoundWithin(tx, { ownerUserId: input.identityKey, operationId: input.operationId });
    if (view.bound === null || view.fenced) throw spendCorrupt();
    this.checkBound(view.bound, bindId, input.operationId);
    if (view.bound.creditId !== bound.creditId || view.bound.state !== bound.state) throw spendCorrupt();
    const state = view.bound.state;
    const ok = input.action === 'commit'
      ? state === 'reserved' || state === 'held_unknown' || state === 'consumed'
      : state === 'reserved';
    if (!ok) throw spendCorrupt();
    return issueAdapterSettle(() => undefined, this);
  }

  /**
   * D-213 PO-4 — read-only FINAL ledger outcome of the credit bound to this
   * decision (bind ids must be equal):
   *  - credit bound + `consumed` → consumed;
   *  - credit bound + `reserved` / `held_unknown` → open (no change);
   *  - no link + this owner's E-07 fence or ledger recovery refunded|revoked → returned;
   *  - anything else → corrupt_state.
   */
  async inspectLedgerOutcomeWithin(
    tx: FirestoreTransactionLike,
    input: { identityKey: string; operationId: string; decisionId: string; holdRef: string; store: FirestoreLike },
  ): Promise<
    | Readonly<{ state: 'open' }>
    | Readonly<{ state: 'consumed'; disposition: 'consumed' }>
    | Readonly<{ state: 'returned'; disposition: 'refunded' | 'revoked' | 'fenced' }>
  > {
    const bindId = fortunePackBindIdFor(input.decisionId);
    if (input.holdRef !== bindId) throw spendCorrupt();
    const view = await this.ledger.inspectBoundWithin(tx, { ownerUserId: input.identityKey, operationId: input.operationId });
    const recovery = (await tx.get(input.store.collection(READING_CREDIT_RECOVERIES_COLLECTION).doc(input.operationId))).data();
    if (view.bound !== null) {
      this.checkBound(view.bound, bindId, input.operationId);
      if (view.bound.state === 'consumed') return Object.freeze({ state: 'consumed' as const, disposition: 'consumed' as const });
      if (view.bound.state === 'reserved' || view.bound.state === 'held_unknown') return Object.freeze({ state: 'open' as const });
      throw spendCorrupt();
    }
    const own = !!recovery && recovery.ownerUserId === input.identityKey && recovery.operationId === input.operationId;
    if (own && (recovery.disposition === 'refunded' || recovery.disposition === 'revoked')) {
      return Object.freeze({ state: 'returned' as const, disposition: recovery.disposition as 'refunded' | 'revoked' });
    }
    if (view.fenced) return Object.freeze({ state: 'returned' as const, disposition: 'fenced' as const });
    throw spendCorrupt();
  }

  /**
   * D-213 PO-5 (b) — controlled refund of THIS decision's held credit through
   * the ledger's `prepareControlledRefundWithin` (reading layer; contract in
   * paid-reading-settlement.ts). Not implemented by the ledger → BLOCKED
   * (`fortune_pack_blocked`, surfaced as `unavailable`; nothing written).
   */
  async prepareControlledRefundWithin(
    tx: FirestoreTransactionLike,
    input: { identityKey: string; operationId: string; decisionId: string; holdRef: string; nowMs: number },
  ): Promise<ProtectedSettle> {
    const bindId = fortunePackBindIdFor(input.decisionId);
    if (input.holdRef !== bindId) throw spendCorrupt();
    const port = this.ledger as FortunePackLedgerPort & Partial<FortuneControlledRefundPort>;
    if (typeof port.prepareControlledRefundWithin !== 'function') throw new ProtectedAdapterError('fortune_pack_blocked');
    const prepared = await port.prepareControlledRefundWithin(tx, {
      ownerUserId: input.identityKey, operationId: input.operationId, bindId, now: input.nowMs,
    });
    if (!prepared || typeof prepared.apply !== 'function'
      || (prepared.disposition !== 'refunded' && prepared.disposition !== 'revoked')) {
      throw spendCorrupt();
    }
    return issueAdapterSettle(() => prepared.apply(), this);
  }

  async getHolding(identityKey: string, readingKind: string): Promise<number> {
    if (!this.supports(readingKind)) return 0;
    return this.ledger.availableCount(identityKey);
  }

  private checkSettleInput(input: ProtectedSettleInput): string {
    if (!this.supports(input.readingKind)) throw spendCorrupt();
    if (input.action !== 'commit' && input.action !== 'release') throw spendCorrupt();
    const bindId = fortunePackBindIdFor(input.decisionId);
    if (input.holdRef !== bindId) throw spendCorrupt();
    return bindId;
  }

  private checkBound(
    bound: { linkBindId: string | null; creditBindId: string | null; operationId: string | null; readingType: string | null },
    bindId: string,
    operationId: string,
  ): void {
    if (bound.linkBindId !== bindId || bound.creditBindId !== bindId || bound.operationId !== operationId
      || bound.readingType !== READING_TYPE) {
      throw spendCorrupt();
    }
  }
}

// D-209 B: the ONE real class allowed for `fortune_pack` (module top level, once).
registerAdapterClass('fortune_pack', FortunePackAdapter);

/**
 * Factory: still refuses this round (`fortune_pack_blocked`), so the
 * production orchestrator factory keeps failing closed (D-209 F4 pending).
 */
export function createFortunePackAdapter(_store?: unknown): never {
  throw new ProtectedAdapterError('fortune_pack_blocked');
}
