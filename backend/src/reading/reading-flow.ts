/**
 * Shared lifecycle for Coffee / Palm / Soulmate.
 * Feature pipelines stay outside. This layer only claims, completes, and recovers.
 */
import { createHash } from 'node:crypto';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { assertNoDeletionBarrier, findAccountDeletedError } from '../account/deletion-barrier.js';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';
import { GemLedger, GemLedgerError } from './gem-ledger.js';
import type { FirestoreReadingCreditLedger, ReconcileOutcome } from './reading-credit-ledger.js';
import { isReadingFenced, ReadingFencedError } from './reading-credit-fence.js';
import type { ReadingEntitlementLedger } from './reading-entitlement-ledger.js';
import {
  isFailureCode,
  isOperationId,
  isReadingType,
  parseResultId,
  parseStoredRecord,
  toStoredDocument,
  type FailureCode,
  type ReadingOperationRecord,
  type ReadingType,
} from './operation-model.js';
import { ReadingOperationError, type ReadingOperationService } from './operation-service.js';
import type { PaidReadingSettleInput, PreparedCreditWrite } from './paid-reading-settlement.js';
import type { FirestoreTransactionLike } from '../billing/entitlement-repository.js';
import type { CoffeeBudgetAdmission } from './coffee-budget-admission.js';

const OPERATIONS = 'readingOperations';

// ---------------------------------------------------------------- D-211 coffee spend (dark)
//
// Ports only: nothing in src installs them while `coffeeSpendOrchestratorEnabled`
// is off (default, and always off in production by the config lock). Unset
// ports keep every path of this file, the operation service and the worker
// exactly as before (no extra read, no extra write).

/** Read-only answer of the orchestrator (`readSpendDecisionForProcessing`). */
export type CoffeeSpendProcessingDecision = 'reserved' | 'not_required' | 'refuse';

const SPEND_PROCESSING_DECISIONS: ReadonlySet<string> = new Set(['reserved', 'not_required', 'refuse']);

/**
 * Processor gate, read before the paid provider call:
 *  - `reserved`     a reserved spend decision pays for this operation;
 *  - `not_required` no spend decision is bound (legacy operation, legacy path);
 *  - `refuse`       anything else (released / committed / held / corrupt ...).
 */
export type CoffeeSpendProcessingGate = Readonly<{
  decisionForProcessing(input: { identityKey: string; operationId: string }): Promise<CoffeeSpendProcessingDecision>;
}>;

/** Create port: the orchestrator user-port `reserve`, mapped (see `coffeeSpendReserveFromUserPort`). */
export type CoffeeSpendReserveOutcome = 'reserved' | 'no_source';
export type CoffeeSpendReservePort = Readonly<{
  reserve(input: { identityKey: string; operationId: string }): Promise<CoffeeSpendReserveOutcome>;
  /**
   * D-222 TX-0 — AI budget admission (K0 hold) checked by the create BEFORE
   * `reserve` (coffee-budget-admission.ts). Absent: the D-211 / D-221 create,
   * unchanged (test seams only — the production assembly must supply it; a
   * guard-less or ceiling-less admission refuses every create, fail-closed).
   */
  budgetAdmission?: Pick<CoffeeBudgetAdmission, 'admit'> & Partial<Pick<CoffeeBudgetAdmission, 'release'>>;
  /**
   * P1-2 recovery (optional): read the decision and settle the failed
   * transition + release after a reserve call that threw. Absent → a thrown
   * reserve ends the waiting operation failed (previous behaviour).
   */
  decisionForProcessing?: CoffeeSpendBinding['decisionForProcessing'];
  settle?: CoffeeSpendBinding['settle'];
}>;

/**
 * D-213 — `closed`: the operation carries the E-07 fence
 * (`readingCreditFences/{operationId}`, e.g. reason `controlled_refund`): it
 * is permanently closed against re-consumption and late delivery.
 * `held`: the spend decision is held_unknown (no fence).
 */
export type CoffeeSpendHoldState = 'held' | 'closed' | 'none';

/** D-213 — outcome of the server hold (`holdUnknownPaidReading`). */
export type CoffeeSpendHoldOutcome = 'held' | 'replayed' | null;

/**
 * D-213 — held port of the binding:
 *  - `decisionState`: plain reads, the stored state of THIS identity's
 *    decision for THIS operation, null when there is none
 *    (`held-support.readDecisionState`; a corrupt decision throws);
 *  - `hold`: the ONE-transaction server hold of an unknown provider outcome
 *    (`paid-reading-settlement.holdUnknownPaidReading`): decision
 *    held_unknown + review record (+ fortune ledger hold); the operation is
 *    NOT changed (stays processing). null → out of scope (reading commerce /
 *    free rights): nothing written.
 */
export type CoffeeSpendHeldPort = Readonly<{
  decisionState(input: { identityKey: string; operationId: string }): Promise<string | null>;
  hold(input: { identityKey: string; operationId: string }): Promise<CoffeeSpendHoldOutcome>;
}>;

/**
 * Reading-flow binding: the gate plus the settlement that moves the operation
 * to ready / failed and commits / releases the decision in ONE transaction
 * (`bindPaidReadingSettlement`). `settle` returns null when it settled nothing.
 * D-213: the optional `held` port enables the hold / late-success / closure
 * paths; without it every path is the D-211 one.
 */
export type CoffeeSpendBinding = CoffeeSpendProcessingGate & Readonly<{
  settle(input: PaidReadingSettleInput): Promise<ReadingOperationRecord | null>;
  held?: CoffeeSpendHeldPort;
  /**
   * D-222 TX-0 — release of the create's K0 budget admission hold. Part of
   * the SETTLEMENT binding (not the reserve port), so a flag turned off still
   * releases the holds of already-accepted operations.
   */
  budgetAdmission?: Pick<CoffeeBudgetAdmission, 'release'>;
}>;

/**
 * D-213 — a late provider success for an operation whose spend decision is
 * held_unknown (no closure): the result is durable, the operation is NOT made
 * ready and the decision is NOT committed here; the held resolution (stored
 * result = delivery evidence) settles it. Never retried at the provider.
 */
export class CoffeeSpendHeldError extends Error {
  constructor() {
    super('coffee_spend_held');
    this.name = 'CoffeeSpendHeldError';
  }
}

/** Structural view of the orchestrator user port (`SpendUserPort.reserve`). */
type SpendReserveUserPort = {
  reserve(auth: { identityKey: string }, body: unknown): Promise<{ state: string }>;
};

const NO_SPEND_SOURCE_CODES: ReadonlySet<string> = new Set(['no_spend_source', 'insufficient_energy']);

/**
 * Maps the orchestrator user port onto the create port. The client never
 * supplies the body: the server sends exactly `{ operationId }` of the
 * operation it created, under the authenticated identity. A reserved (or
 * replayed, already committed) decision is `reserved`; no free right, no
 * protected right and too little energy is `no_source`; everything else throws.
 */
export function coffeeSpendReserveFromUserPort(
  port: SpendReserveUserPort,
  recovery: CoffeeSpendBinding | null = null,
  /** D-222 TX-0 — budget admission checked by the create before `reserve`. */
  admission: (Pick<CoffeeBudgetAdmission, 'admit'> & Partial<Pick<CoffeeBudgetAdmission, 'release'>>) | null = null,
): CoffeeSpendReservePort {
  if (!port || typeof port.reserve !== 'function') throw new ReadingOperationError('unavailable');
  if (recovery !== null &&
      (typeof recovery?.decisionForProcessing !== 'function' || typeof recovery.settle !== 'function')) {
    throw new ReadingOperationError('unavailable');
  }
  if (admission !== null && typeof admission?.admit !== 'function') throw new ReadingOperationError('unavailable');
  return Object.freeze({
    ...(recovery
      ? { decisionForProcessing: recovery.decisionForProcessing, settle: recovery.settle }
      : {}),
    ...(admission
      ? {
          budgetAdmission: Object.freeze({
            admit: admission.admit.bind(admission),
            // D-222 P1-A — K0 return for a create that ends before the worker (no_source / refused / ended).
            ...(typeof admission.release === 'function' ? { release: admission.release.bind(admission) } : {}),
          }),
        }
      : {}),
    reserve: async (input: { identityKey: string; operationId: string }): Promise<CoffeeSpendReserveOutcome> => {
      let result: { state: string };
      try {
        result = await port.reserve({ identityKey: input.identityKey }, { operationId: input.operationId });
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (typeof code === 'string' && NO_SPEND_SOURCE_CODES.has(code)) return 'no_source';
        throw error;
      }
      if (result?.state === 'reserved' || result?.state === 'committed') return 'reserved';
      throw new ReadingOperationError('unavailable');
    },
  });
}

/**
 * D-211 — assembles the reading-flow binding from the REAL parts, injected by
 * the caller (no orchestrator module is imported here, so the dark default
 * loads nothing new):
 *  - `readDecision`: `readSpendDecisionForProcessing` (spend-processor-gate);
 *    a store failure throws (never a decision → no provider call, retry);
 *  - `settle`: `bindPaidReadingSettlement(store, clock, ledger,
 *    createSpendReadingFlowSettle(...), createOperationTransitionPort(repo))`.
 * Production wiring does not call this (the flag is refused there).
 *
 * D-213 (optional, both or neither) — the held port:
 *  - `readDecisionState`: `held-support.readDecisionState` (plain reads);
 *  - `holdUnknown`: `(input) => holdUnknownPaidReading(store, clock, ledger,
 *    createSpendReadingFlowSettle(...), input)` (ONE transaction).
 * Absent → no `held` port → D-211 behaviour unchanged.
 */
export function createCoffeeSpendBinding(deps: {
  store: FirestoreLike;
  readDecision: (store: FirestoreLike, subject: { identityKey: string; operationId: string }) => Promise<string>;
  settle: (input: PaidReadingSettleInput) => Promise<ReadingOperationRecord | null>;
  readDecisionState?: (store: FirestoreLike, subject: { identityKey: string; operationId: string }) => Promise<string | null>;
  holdUnknown?: (input: { ownerUserId: string; operationId: string }) => Promise<CoffeeSpendHoldOutcome>;
  /** D-222 TX-0 — K0 release (settlement side, flag-independent). */
  budgetAdmission?: Pick<CoffeeBudgetAdmission, 'release'>;
}): CoffeeSpendBinding {
  if (!deps || !deps.store || typeof deps.readDecision !== 'function' || typeof deps.settle !== 'function') {
    throw new ReadingOperationError('unavailable');
  }
  if (deps.budgetAdmission !== undefined && typeof deps.budgetAdmission?.release !== 'function') {
    throw new ReadingOperationError('unavailable');
  }
  const admission = deps.budgetAdmission;
  const hasState = deps.readDecisionState !== undefined;
  const hasHold = deps.holdUnknown !== undefined;
  if (hasState !== hasHold ||
      (hasState && (typeof deps.readDecisionState !== 'function' || typeof deps.holdUnknown !== 'function'))) {
    throw new ReadingOperationError('unavailable');
  }
  const { store, readDecision, settle, readDecisionState, holdUnknown } = deps;
  const held: CoffeeSpendHeldPort | null = readDecisionState && holdUnknown
    ? Object.freeze({
        decisionState: (input: { identityKey: string; operationId: string }) =>
          readDecisionState(store, { identityKey: input.identityKey, operationId: input.operationId }),
        hold: (input: { identityKey: string; operationId: string }) =>
          holdUnknown({ ownerUserId: input.identityKey, operationId: input.operationId }),
      })
    : null;
  return Object.freeze({
    decisionForProcessing: async (input: { identityKey: string; operationId: string }) => {
      const verdict = await readDecision(store, { identityKey: input.identityKey, operationId: input.operationId });
      return SPEND_PROCESSING_DECISIONS.has(verdict) ? verdict as CoffeeSpendProcessingDecision : 'refuse';
    },
    settle: (input: PaidReadingSettleInput) => settle(input),
    ...(held ? { held } : {}),
    ...(admission ? { budgetAdmission: Object.freeze({ release: admission.release.bind(admission) }) } : {}),
  });
}

/** Unknown / malformed gate answers fail closed (`refuse`). */
export async function readCoffeeSpendDecision(
  gate: CoffeeSpendProcessingGate,
  ownerUserId: string,
  operationId: string,
): Promise<CoffeeSpendProcessingDecision> {
  const decision: unknown = await gate.decisionForProcessing({ identityKey: ownerUserId, operationId });
  return typeof decision === 'string' && SPEND_PROCESSING_DECISIONS.has(decision)
    ? decision as CoffeeSpendProcessingDecision
    : 'refuse';
}
const ACTIVE = 'readingOperationActive';

/** Same logical operation may resume after a dropped client, not start a second one. */
export const PROCESSING_LEASE_MS = 12 * 60 * 1000;

export type ClaimResult = {
  execute: boolean;
  operation: ReadingOperationRecord;
};

export class ReadingFlow {
  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
    private readonly operations: ReadingOperationService,
    private readonly ledger: GemLedger | null,
    private readonly entitlements: ReadingEntitlementLedger | null = null,
    private readonly fortuneCredits: FirestoreReadingCreditLedger | null = null,
  ) {}

  /** D-211 — unset (default): every path below is the existing one. */
  private coffeeSpend: CoffeeSpendBinding | null = null;

  /** D-211 — installs the coffee spend binding (dark; only a callable pair is accepted). */
  setCoffeeSpendBinding(binding: CoffeeSpendBinding): void {
    if (!binding || typeof binding.decisionForProcessing !== 'function' || typeof binding.settle !== 'function') {
      throw new ReadingOperationError('unavailable');
    }
    const held = binding.held;
    if (held !== undefined &&
        (!held || typeof held.decisionState !== 'function' || typeof held.hold !== 'function')) {
      throw new ReadingOperationError('unavailable');
    }
    const admission = binding.budgetAdmission;
    if (admission !== undefined && (!admission || typeof admission.release !== 'function')) {
      throw new ReadingOperationError('unavailable');
    }
    this.coffeeSpend = Object.freeze({
      decisionForProcessing: binding.decisionForProcessing.bind(binding),
      settle: binding.settle.bind(binding),
      ...(held
        ? { held: Object.freeze({ decisionState: held.decisionState.bind(held), hold: held.hold.bind(held) }) }
        : {}),
      ...(admission ? { budgetAdmission: Object.freeze({ release: admission.release.bind(admission) }) } : {}),
    });
  }

  /**
   * D-222 TX-0 — settles the create's K0 budget admission hold with 0 actual
   * cost (worker: spend decision reserved, BEFORE the provider stage claim; or
   * a spend-required operation ended without a provider call). Idempotent; a
   * missing hold is a no-op. No binding / no admission port: nothing to do.
   * A failure is thrown (nothing else was written; ordinary retry).
   */
  async releaseCoffeeBudgetAdmission(operationId: string): Promise<void> {
    const admission = this.coffeeSpend?.budgetAdmission;
    if (!admission || !isOperationId(operationId)) return;
    await admission.release({ operationId });
  }

  /**
   * D-222 TX-C — a DEFINITIVE spend-guard (budget) refusal of a provider
   * request of a decision-paid coffee operation (the guard refuses before the
   * request is sent: this request never reached the provider). ONE
   * transaction (`settlePaidReading` with `alsoWithin`):
   *   reads: operation (transition port) → orchestrator decision (deletion
   *   barrier first) → provider stage + spend scopes (`stagePrepare`);
   *   writes: operation failed → decision released + source returned (the
   *   existing reading-flow release contract) → provider stage
   *   `rejected_terminal` / `spend_guard` (last write).
   * A replay (decision released, stage already terminal for this attempt) is
   * a no-op. A held / closed decision: nothing is written. A stage that is not
   * this in-flight attempt any more → `ProviderStageNotRejectableError`
   * (nothing written; the caller holds, never refunds). Any other failure
   * writes nothing and is thrown (retry). No legacy restore / refund path.
   * `stagePrepare` null (no provider stage repository): the release alone.
   */
  async failSpendBudgetRejected(
    input: { ownerUserId: string; operationId: string; failureCode?: FailureCode },
    stagePrepare: ((tx: FirestoreTransactionLike) => Promise<PreparedCreditWrite>) | null,
  ): Promise<ReadingOperationRecord> {
    const spend = this.coffeeSpend;
    if (!spend) throw new ReadingOperationError('unavailable');
    if (stagePrepare !== null && typeof stagePrepare !== 'function') throw new ReadingOperationError('unavailable');
    const failureCode = input.failureCode ?? 'unavailable';
    if (!isFailureCode(failureCode)) throw new ReadingOperationError('invalid');
    const current = await this.operations.get(input.ownerUserId, input.operationId);
    if (current.status === 'ready') throw new ReadingOperationError('conflict');
    // D-213 — a held / closed decision waits for (or already has) its resolution.
    if (await this.coffeeSpendBlocked(current)) return current;
    const settled = await spend.settle({
      ownerUserId: input.ownerUserId,
      operationId: input.operationId,
      disposition: 'refund',
      apply: (record) => {
        if (record.status === 'ready' || (record.status === 'failed' && record.failureCode !== failureCode)) {
          throw new ReadingOperationError('conflict');
        }
        if (record.status === 'failed') return record;
        return { ...record, status: 'failed', failureCode, updatedAtMs: toEpochMs(this.clock.now()) };
      },
      ...(stagePrepare ? { alsoWithin: stagePrepare } : {}),
    });
    // No decision bound (nothing settled, nothing written): never a legacy path here.
    if (!settled) throw new ReadingOperationError('unavailable');
    return settled;
  }

  /**
   * D-213 — closure / held state of THIS owner's operation. null without an
   * installed held port (flag off / D-211 binding: no read at all).
   * `closed` = the E-07 fence exists (checked first: a fenced operation is
   * permanently closed whatever the decision says); `held` = the decision is
   * held_unknown. A non-string answer or a corrupt decision (`corrupt_state`)
   * fails closed as `held` (nothing runs, nothing is written); an identity the
   * orchestrator cannot hold a decision for (`invalid_input`) is `none`; any
   * other read failure is thrown (retryable, no provider call).
   */
  async coffeeSpendHoldState(ownerUserId: string, operationId: string): Promise<CoffeeSpendHoldState | null> {
    const held = this.coffeeSpend?.held;
    if (!held || !isOperationId(operationId)) return null;
    if (await isReadingFenced(this.firestore, operationId)) return 'closed';
    let state: unknown;
    try {
      state = await held.decisionState({ identityKey: ownerUserId, operationId });
    } catch (error) {
      const code = errorCode(error);
      if (code === 'corrupt_state') return 'held';
      if (code === 'invalid_input') return 'none';
      throw error;
    }
    if (state === null) return 'none';
    if (typeof state !== 'string') return 'held';
    return state === 'held_unknown' ? 'held' : 'none';
  }

  /** D-213 — true when the held port reports a held or closed decision. */
  private async coffeeSpendBlocked(current: ReadingOperationRecord): Promise<CoffeeSpendHoldState | null> {
    if (current.readingType !== 'coffee') return null;
    const state = await this.coffeeSpendHoldState(current.ownerUserId, current.operationId);
    return state === 'held' || state === 'closed' ? state : null;
  }

  /**
   * D-211 — the worker's spend gate comes from the SAME installed binding, so
   * a gate never exists without the matching settlement. Null when unset.
   */
  coffeeSpendGate(): CoffeeSpendProcessingGate | null {
    const spend = this.coffeeSpend;
    return spend ? Object.freeze({ decisionForProcessing: spend.decisionForProcessing }) : null;
  }

  /** The durable reservation, never a request flag, authorizes paid execution. */
  async usesPaidCredit(ownerUserId: string, operationId: string): Promise<boolean> {
    const credit = await this.fortuneCredits?.inspectByOperation(operationId);
    if (credit) {
      const operation = await this.operations.get(ownerUserId, operationId);
      if (credit.ownerUserId !== ownerUserId || credit.operationId !== operationId ||
          credit.readingType !== operation.readingType ||
          (credit.state !== 'reserved' && credit.state !== 'held_unknown')) {
        throw new ReadingOperationError('credit_required');
      }
      // A held (unknown-outcome) credit is still paid: it never falls to the free daily path.
      return true;
    }
    // Commerce entitlement bound at create is also paid — never the free daily/ad path.
    if (this.entitlements && (await this.entitlements.isBoundOperation(ownerUserId, operationId))) {
      return true;
    }
    return false;
  }

  /** E-07 — a held paid operation waits for reconciliation; a redelivery must not run it. */
  async paidCreditHeld(ownerUserId: string, operationId: string): Promise<boolean> {
    return (await this.paidCreditState(ownerUserId, operationId)) === 'held_unknown';
  }

  /** E-07 — state of THIS owner's credit bound to the operation; null when free. */
  async paidCreditState(ownerUserId: string, operationId: string): Promise<string | null> {
    const credit = await this.fortuneCredits?.inspectByOperation(operationId);
    if (!credit) return null;
    if (credit.ownerUserId !== ownerUserId || credit.operationId !== operationId) return 'foreign';
    return credit.state;
  }

  /** E-07 — UX wait before reconciliation (ledger value, floor-clamped). */
  paidReconcileAfterMs(): number | null {
    return this.fortuneCredits?.reconcileAfterMs ?? null;
  }

  /** E-07 — settles an unfinished paid operation from stored records only (no provider). */
  async reconcilePaid(ownerUserId: string, operationId: string): Promise<ReconcileOutcome | null> {
    return this.fortuneCredits ? this.fortuneCredits.reconcileOperation({ ownerUserId, operationId }) : null;
  }

  async remember(record: ReadingOperationRecord): Promise<void> {
    if (record.status !== 'waiting' && record.status !== 'processing') return;
    const ref = this.firestore.collection(ACTIVE).doc(activeId(record.ownerUserId, record.readingType));
    await this.firestore.runTransaction(async (tx) => {
      tx.set(ref, {
        operationId: record.operationId,
        ownerUserId: record.ownerUserId,
        readingType: record.readingType,
      });
    });
  }

  async active(
    ownerUserId: string,
    readingType: ReadingType,
  ): Promise<ReadingOperationRecord | null> {
    const snap = await this.firestore
      .collection(ACTIVE)
      .doc(activeId(ownerUserId, readingType))
      .get();
    const operationId = snap.data()?.operationId;
    if (typeof operationId !== 'string' || !isOperationId(operationId)) return null;
    return this.operations.get(ownerUserId, operationId);
  }

  async claim(ownerUserId: string, operationId: string): Promise<ClaimResult> {
    const nowMs = toEpochMs(this.clock.now());
    const operation = await this.mutate(ownerUserId, operationId, (current) => {
      if (current.status === 'ready' || current.status === 'failed') {
        return { record: current, execute: false };
      }
      const eligible =
        nowMs >= current.readyAtMs || current.acceleratedAtMs != null;
      if (current.status === 'waiting') {
        if (!eligible) return { record: current, execute: false };
        return {
          execute: true,
          record: {
            ...current,
            status: 'processing',
            executionStartedAtMs: nowMs,
            updatedAtMs: nowMs,
          },
        };
      }
      if (current.status !== 'processing') {
        return { record: current, execute: false };
      }
      if (current.resultId) return { record: current, execute: false };
      const started = current.executionStartedAtMs;
      if (started != null && nowMs - started < PROCESSING_LEASE_MS) {
        return { record: current, execute: false };
      }
      return {
        execute: true,
        record: {
          ...current,
          executionStartedAtMs: nowMs,
          updatedAtMs: nowMs,
        },
      };
    });
    return operation;
  }

  /**
   * After a retryable post-claim failure, expire the processing lease so
   * Cloud Tasks redelivery can reclaim the SAME operation immediately
   * instead of burning retries against an active lease window.
   */
  async releaseClaim(ownerUserId: string, operationId: string): Promise<void> {
    const nowMs = toEpochMs(this.clock.now());
    await this.mutate(ownerUserId, operationId, (current) => {
      if (current.status !== 'processing' || current.resultId) {
        return { record: current, execute: false };
      }
      return {
        execute: true,
        record: {
          ...current,
          executionStartedAtMs: nowMs - PROCESSING_LEASE_MS - 1,
          updatedAtMs: nowMs,
        },
      };
    });
  }

  async complete(input: {
    ownerUserId: string;
    operationId: string;
    resultId: string;
  }): Promise<ReadingOperationRecord> {
    const resultId = parseResultId(input.resultId);
    if (!resultId) throw new ReadingOperationError('invalid');
    const current = await this.operations.get(input.ownerUserId, input.operationId);
    if (current.status === 'waiting') throw new ReadingOperationError('conflict');
    if (this.coffeeSpend && current.readingType === 'coffee') {
      const spent = await this.completeWithSpend(this.coffeeSpend, input, current, resultId);
      if (spent) return spent;
    }
    // D-221 K9 — a spend-required operation completes ONLY with its spend
    // decision (above). Without an installed binding or a decision it is never
    // completed through the legacy fortune / free / entitlement path.
    if (current.spendRequired === true) throw new ReadingOperationError('conflict');
    const paid = await this.fortuneCredits?.settleOperation(input, (record) => {
      if (record.status === 'ready' && record.resultId === resultId) return record;
      if (record.status !== 'processing') throw new ReadingOperationError('conflict');
      return { ...record, status: 'ready', resultId, failureCode: null,
        updatedAtMs: toEpochMs(this.clock.now()) };
    }, 'consume');
    // E-07: an already-refunded paid operation (fence) is never revived as free.
    if (!paid && this.fortuneCredits && isOperationId(input.operationId) &&
        await isReadingFenced(this.firestore, input.operationId)) {
      throw new ReadingFencedError();
    }
    const attached = paid ?? await this.operations.attachResult({
      ownerUserId: input.ownerUserId,
      operationId: input.operationId,
      resultId,
    });
    if (this.entitlements) {
      await this.entitlements.noteCompleted(
        input.ownerUserId,
        input.operationId,
        toEpochMs(this.clock.now()),
      );
    }
    return attached;
  }

  /**
   * Client `/fail`. A paid Coffee/Palm operation (credit bound in the ledger)
   * is settled only by the worker from server evidence: a client failure
   * during the provider call would refund the credit while the worker still
   * persists a readable result. The binding exists before the operation and
   * only disappears with a terminal settlement, so this read cannot race it.
   */
  async failFromClient(input: { ownerUserId: string; operationId: string }): Promise<ReadingOperationRecord> {
    await this.refuseClientOnPaid(input.ownerUserId, input.operationId);
    return this.failFinal(input);
  }

  /**
   * Client `/claim`. The app never claims a paid Coffee/Palm operation
   * (server-owned completion); only the worker runs it. A client claim would
   * take the worker's lease, and its staged-input failure branch would refund.
   */
  async claimFromClient(ownerUserId: string, operationId: string): Promise<ClaimResult> {
    await this.refuseClientOnPaid(ownerUserId, operationId);
    return this.claim(ownerUserId, operationId);
  }

  /** A credit bound to THIS owner marks a paid operation. A foreign or
   * malformed id falls through unchanged (not_found as before). */
  private async refuseClientOnPaid(ownerUserId: string, operationId: string): Promise<void> {
    const credit = isOperationId(operationId)
      ? await this.fortuneCredits?.inspectByOperation(operationId)
      : null;
    if (credit && credit.ownerUserId === ownerUserId) {
      throw new ReadingOperationError('conflict');
    }
    // D-211 — an operation paid by a reserved spend decision is server-owned too.
    if (this.coffeeSpend && isOperationId(operationId) &&
        await readCoffeeSpendDecision(this.coffeeSpend, ownerUserId, operationId) === 'reserved') {
      throw new ReadingOperationError('conflict');
    }
    // D-213 — a held / closed decision is server-owned as well (no client fail / claim).
    const hold = await this.coffeeSpendHoldState(ownerUserId, operationId);
    if (hold === 'held' || hold === 'closed') throw new ReadingOperationError('conflict');
    // D-221 K9 — a spend-required operation is server-owned whatever its
    // decision state (no client claim / fail, before or after the decision).
    if (isOperationId(operationId)) {
      const record = await this.operations.get(ownerUserId, operationId).catch(() => null);
      if (record?.spendRequired === true) throw new ReadingOperationError('conflict');
    }
  }

  async failFinal(input: {
    ownerUserId: string;
    operationId: string;
    failureCode?: FailureCode;
    creditOutcome?: 'unknown';
    /**
     * D-211 — the processor's spend gate refused this operation before any
     * provider call (nothing delivered): it ends failed; a decision that is
     * still reserved is RELEASED in the same transaction, never committed
     * (`failRefusedSpend`). Legacy refunds / restores are not used. Absent
     * everywhere else.
     */
    spendRefused?: true;
  }): Promise<ReadingOperationRecord> {
    const failureCode = input.failureCode ?? 'unavailable';
    if (!isFailureCode(failureCode)) throw new ReadingOperationError('invalid');
    const current = await this.operations.get(input.ownerUserId, input.operationId);
    if (current.status === 'ready') throw new ReadingOperationError('conflict');
    if (input.spendRefused === true) {
      // D-213 — a held / closed decision waits for its resolution: no write.
      if (await this.coffeeSpendBlocked(current)) return current;
      // The gate refused BEFORE any provider call: nothing was delivered.
      return this.failRefusedSpend(input, current, failureCode);
    }
    if (this.coffeeSpend && current.readingType === 'coffee') {
      const spent = await this.failWithSpend(this.coffeeSpend, input, current, failureCode);
      if (spent) return spent;
    }
    // D-221 K9 — a spend-required operation never reaches the legacy fortune
    // settle, gem refund or entitlement restore (it holds no legacy payment):
    // without a settled decision it only ends failed. Nothing is refunded or
    // consumed here without the decision's own evidence.
    if (current.spendRequired === true) {
      return this.operations.fail({ ownerUserId: input.ownerUserId, operationId: input.operationId, failureCode });
    }
    const hold = input.creditOutcome === 'unknown';
    const paid = await this.fortuneCredits?.settleOperation(input, (record) => {
      if (record.status === 'ready' || (record.status === 'failed' && record.failureCode !== failureCode)) {
        throw new ReadingOperationError('conflict');
      }
      // E-07 (D-32): an unknown provider outcome is held, not refunded, and the
      // operation stays processing until reconciliation decides from records.
      if (hold) return record;
      return { ...record, status: 'failed', failureCode, updatedAtMs: toEpochMs(this.clock.now()) };
    }, hold ? 'hold' : 'refund');
    // Only a bound credit makes 'unknown' effective; a free operation fails as before.
    if (hold && paid) return paid;
    if (current.gemDebitId && this.ledger) {
      try {
        const refunded = await this.ledger.refundFailedAcceleration({
          ownerUserId: input.ownerUserId,
          operationId: input.operationId,
          failureCode,
        });
        return refunded.operation;
      } catch (error) {
        if (error instanceof GemLedgerError && error.code === 'conflict') {
          return this.operations.get(input.ownerUserId, input.operationId);
        }
        throw new ReadingOperationError('unavailable');
      }
    }
    const failed = paid ?? await this.operations.fail({
      ownerUserId: input.ownerUserId,
      operationId: input.operationId,
      failureCode,
    });
    if (this.entitlements) {
      await this.entitlements.restoreByOperation(input.ownerUserId, input.operationId);
    }
    return failed;
  }

  /**
   * D-211 — ready transition of an operation paid by a spend decision: the
   * result is already persisted (E-07 order); the operation becomes ready and
   * the decision is committed in ONE transaction. The legacy ledger settle,
   * fence probe and entitlement note are NOT used for such an operation (no
   * double settlement). null → no decision bound: the legacy path runs.
   */
  private async completeWithSpend(
    spend: CoffeeSpendBinding,
    input: { ownerUserId: string; operationId: string },
    current: ReadingOperationRecord,
    resultId: string,
  ): Promise<ReadingOperationRecord | null> {
    if (current.status === 'ready' && current.resultId === resultId) return current;
    // D-213 — E-07 fence (closure, e.g. controlled refund): a late success is
    // never made ready / consumed, whatever source paid (energy has no
    // fortune credit, so the ledger's in-transaction fence read never runs for
    // it). Refusal writes nothing. With the held port only (D-211 unchanged).
    const hold = await this.coffeeSpendBlocked(current);
    if (hold === 'closed') throw new ReadingFencedError();
    const decision = await readCoffeeSpendDecision(spend, input.ownerUserId, input.operationId);
    if (decision === 'not_required') return null;
    if (decision !== 'reserved') {
      if (hold !== 'held') throw new ReadingOperationError('conflict');
      // D-213 P1-2 — held_unknown + stored result (delivery evidence) + no
      // fence: the SAME reading-flow commit (op ready + decision committed +
      // source consumed, one transaction). Its read phase re-checks the fence
      // (`operation_closed`) and the stored result in that transaction.
      return this.commitHeldWithSpend(spend, input, resultId);
    }
    const settled = await spend.settle({
      ownerUserId: input.ownerUserId,
      operationId: input.operationId,
      disposition: 'consume',
      apply: (record) => {
        if (record.status === 'ready' && record.resultId === resultId) return record;
        if (record.status !== 'processing') throw new ReadingOperationError('conflict');
        return { ...record, status: 'ready', resultId, failureCode: null,
          updatedAtMs: toEpochMs(this.clock.now()) };
      },
    });
    // A reserved decision that cannot be settled atomically is never completed
    // without it (fail closed, retryable; nothing was written).
    if (!settled) throw new ReadingOperationError('unavailable');
    return settled;
  }

  /**
   * D-213 P1-2 — late success of a held decision, committed through the
   * reading-flow settlement. Fence → `ReadingFencedError` (nothing written).
   * A settlement that does not (yet) commit a held decision
   * (`reservation_held`) → `CoffeeSpendHeldError`: the result stays durable,
   * the held resolution decides; never a provider call.
   */
  private async commitHeldWithSpend(
    spend: CoffeeSpendBinding,
    input: { ownerUserId: string; operationId: string },
    resultId: string,
  ): Promise<ReadingOperationRecord> {
    let settled: ReadingOperationRecord | null;
    try {
      settled = await spend.settle({
        ownerUserId: input.ownerUserId,
        operationId: input.operationId,
        disposition: 'consume',
        apply: (record) => {
          if (record.status === 'ready' && record.resultId === resultId) return record;
          if (record.status !== 'processing') throw new ReadingOperationError('conflict');
          return { ...record, status: 'ready', resultId, failureCode: null,
            updatedAtMs: toEpochMs(this.clock.now()) };
        },
      });
    } catch (error) {
      if (findAccountDeletedError(error)) throw error;
      const code = errorCode(error);
      if (error instanceof ReadingFencedError || code === 'operation_closed') throw new ReadingFencedError();
      if (code === 'reservation_held') throw new CoffeeSpendHeldError();
      throw error;
    }
    if (!settled) throw new ReadingOperationError('unavailable');
    return settled;
  }

  /**
   * D-211 — failure of an operation paid by a spend decision:
   *  - reserved + unknown provider outcome (E-07), D-213 held port installed:
   *    `holdUnknownPaidReading` — ONE transaction: decision held_unknown +
   *    durable review record (+ fortune ledger hold); the operation is not
   *    changed (stays processing). null (reading commerce / free rights) →
   *    nothing written; `invalid_state` → nothing written, the existing
   *    completion path decides; account deletion → thrown (owner_deleted);
   *    any other failure writes nothing and is retryable (never a provider
   *    call: the checkpoint stays provider_outcome_unknown). The legacy
   *    credit-only ledger hold is never used while a decision is bound;
   *  - reserved + unknown provider outcome WITHOUT the held port (D-211):
   *    NOTHING is written — no release, no commit, no legacy hold / restore;
   *    the operation stays as it is and the decision stays reserved;
   *  - refuse + held / closed decision (D-213 held port): nothing is written;
   *  - reserved: failed transition + decision release in ONE transaction; the
   *    legacy ledger settle, gem refund and entitlement restore are not used;
   *  - refuse: failed without any settlement (no refund);
   *  - not_required → null: the legacy path runs unchanged.
   */
  private async failWithSpend(
    spend: CoffeeSpendBinding,
    input: { ownerUserId: string; operationId: string; creditOutcome?: 'unknown' },
    current: ReadingOperationRecord,
    failureCode: FailureCode,
  ): Promise<ReadingOperationRecord | null> {
    const decision = await readCoffeeSpendDecision(spend, input.ownerUserId, input.operationId);
    if (decision === 'not_required') return null;
    if (decision === 'refuse') {
      // D-213 — a held / closed decision waits for (or already has) its resolution.
      if (await this.coffeeSpendBlocked(current)) return current;
      // D-213 — the gate also refuses for a deleting owner: with the held port
      // an unknown outcome then stops (owner_deleted), never writes a failure.
      if (spend.held && input.creditOutcome === 'unknown') {
        await this.firestore.runTransaction((tx) => assertNoDeletionBarrier(tx, this.firestore, input.ownerUserId));
      }
      // An ambiguous provider outcome never releases (E-07): failed only, as before.
      if (input.creditOutcome === 'unknown') {
        return this.operations.fail({ ownerUserId: input.ownerUserId, operationId: input.operationId, failureCode });
      }
      return this.failRefusedSpend(input, current, failureCode);
    }
    if (input.creditOutcome === 'unknown') {
      if (!spend.held) return current;
      let outcome: CoffeeSpendHoldOutcome;
      try {
        outcome = await spend.held.hold({ identityKey: input.ownerUserId, operationId: input.operationId });
      } catch (error) {
        // The owner is being deleted: stop (the worker ends owner_deleted).
        if (findAccountDeletedError(error)) throw error;
        // A hold precondition no longer holds (e.g. a result was persisted, the
        // stage moved on): nothing was written; the existing completion path
        // (stored result → complete) decides, never a refund here.
        if (errorCode(error) === 'invalid_state') return current;
        throw error;
      }
      // null: out of scope (reading commerce / free rights) — nothing written.
      if (outcome === null) return current;
      // held / replayed: the operation itself is unchanged (stays processing).
      return this.operations.get(input.ownerUserId, input.operationId);
    }
    const settled = await spend.settle({
      ownerUserId: input.ownerUserId,
      operationId: input.operationId,
      disposition: 'refund',
      apply: (record) => {
        if (record.status === 'ready' || (record.status === 'failed' && record.failureCode !== failureCode)) {
          throw new ReadingOperationError('conflict');
        }
        if (record.status === 'failed') return record;
        return { ...record, status: 'failed', failureCode, updatedAtMs: toEpochMs(this.clock.now()) };
      },
    });
    if (!settled) throw new ReadingOperationError('unavailable');
    return settled;
  }

  /**
   * D-211 Security bulgu 6 — a refused spend for a reading that was NOT
   * delivered (the gate refused before the provider call, or a definitive
   * failure). A decision that is still `reserved` (e.g. refused because a gem
   * debit was added after the reservation) must not stay locked: the failed
   * transition and the orchestrator RELEASE run in ONE transaction (the same
   * reading-flow settlement as `failWithSpend`). An already released decision
   * is a no-op replay (no second refund). Committed / held / corrupt decisions
   * are refused by the orchestrator: the operation then ends failed with the
   * decision left as it is (previous behaviour). No decision → null from the
   * settlement → failed only. Gem refunds are out of scope (gem ledger
   * untouched). Without an installed binding: failed only (unchanged).
   */
  private async failRefusedSpend(
    input: { ownerUserId: string; operationId: string },
    current: ReadingOperationRecord,
    failureCode: FailureCode,
  ): Promise<ReadingOperationRecord> {
    const spend = this.coffeeSpend;
    if (spend && current.readingType === 'coffee') {
      try {
        const settled = await spend.settle({
          ownerUserId: input.ownerUserId,
          operationId: input.operationId,
          disposition: 'refund',
          apply: (record) => {
            if (record.status === 'ready' || (record.status === 'failed' && record.failureCode !== failureCode)) {
              throw new ReadingOperationError('conflict');
            }
            if (record.status === 'failed') return record;
            return { ...record, status: 'failed', failureCode, updatedAtMs: toEpochMs(this.clock.now()) };
          },
        });
        if (settled) return settled;
      } catch (error) {
        // The owner is being deleted: stop, never write the operation here.
        if (findAccountDeletedError(error)) throw error;
        // D-221 (Economy KİLİT 2) — only a DEFINITIVE release refusal (the
        // decision is committed / released / held / corrupt / gone, or the
        // operation transition conflicts) ends the operation failed with the
        // decision left as it is (previous behaviour). Any other error is
        // transient (storage, unavailable, unknown): nothing is written and the
        // error is rethrown, so the delivery is retried and a still-reserved
        // decision is never stranded next to a failed operation.
        if (!isDefinitiveReleaseRefusal(error)) throw error;
      }
    }
    return this.operations.fail({ ownerUserId: input.ownerUserId, operationId: input.operationId, failureCode });
  }

  private async mutate(
    ownerUserId: string,
    operationId: string,
    apply: (
      current: ReadingOperationRecord,
    ) => { record: ReadingOperationRecord; execute: boolean },
  ): Promise<ClaimResult> {
    if (!isOperationId(operationId)) throw new ReadingOperationError('not_found');
    const ref = this.firestore.collection(OPERATIONS).doc(operationId);
    try {
      return await this.firestore.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        const current = parseStoredRecord(snap.data());
        if (!current || current.ownerUserId !== ownerUserId) {
          throw new ReadingOperationError('not_found');
        }
        const next = apply(current);
        if (next.execute) tx.set(ref, toStoredDocument(next.record));
        return { execute: next.execute, operation: next.record };
      });
    } catch (error) {
      if (error instanceof ReadingOperationError) throw error;
      throw new ReadingOperationError('unavailable');
    }
  }
}

/** `code` of a typed error (e.g. the orchestrator's `SpendError`); null otherwise. */
/**
 * D-221 — orchestrator refusals that are a final state of the decision /
 * operation (never a storage condition). Structural (name + code) so this
 * module does not import the orchestrator.
 */
const DEFINITIVE_SPEND_REFUSALS: ReadonlySet<string> = new Set([
  'not_found',
  'reservation_committed',
  'reservation_released',
  'reservation_held',
  'not_held',
  'corrupt_state',
  'unsupported_reading',
  'unsupported_kind',
  'settled_by_reading_flow',
  'invalid_state',
  'operation_gone',
  'operation_closed',
  'out_of_scope',
  'held_record_missing',
  'replay_mismatch',
]);
const DEFINITIVE_OPERATION_REFUSALS: ReadonlySet<string> = new Set(['conflict', 'not_found', 'forbidden']);

function isDefinitiveReleaseRefusal(error: unknown): boolean {
  let current: unknown = error;
  for (let i = 0; i < 6 && current != null; i++) {
    if (current instanceof ReadingOperationError) return DEFINITIVE_OPERATION_REFUSALS.has(current.code);
    if (current instanceof Error && current.name === 'SpendError') {
      const code = errorCode(current);
      return code !== null && DEFINITIVE_SPEND_REFUSALS.has(code);
    }
    current = current instanceof Error ? current.cause : null;
  }
  return false;
}

function errorCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : null;
}

export function activeId(ownerUserId: string, readingType: ReadingType): string {
  return createHash('sha256').update(`${ownerUserId}\0${readingType}`).digest('hex');
}

export function parseReadingTypeQuery(value: unknown): ReadingType | null {
  return isReadingType(value) ? value : null;
}
