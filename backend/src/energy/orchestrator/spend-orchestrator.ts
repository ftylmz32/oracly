/**
 * D-207 / D-208 — central, server-authoritative spend orchestrator.
 *
 * LOCAL INFRASTRUCTURE ONLY: not routed and not wired to any reading flow or
 * to any existing economy mechanism. Existing balances / collections are
 * never touched; protected rights are reached only through
 * `ProtectedRightAdapter` (this round: synthetic adapters in tests only).
 *
 * Every reading operation gets exactly ONE spend decision
 * `spendDecisions/{sha256("spend-decision\0"+identityKey+"\0"+operationId)}`
 * whose `kind` never changes. The source is chosen by the server, in this
 * fixed order:
 *   1. first free coffee reading   (`first_free`, ad-free)
 *   2. weekly free coffee reading  (`weekly_free`, ad-free)
 *   3. protected right of the kind  (`protected`, adapter order per kind)
 *   4. Oracle Energy                (`energy`, cost from the server cost table)
 *
 * D-208 §3 operation binding: the client sends only `{ operationId }`; any
 * other field (including `readingKind`) is `invalid_input`. Inside the same
 * transaction the orchestrator reads the server-created reading operation
 * (spend-operation-binding.ts): owner == authenticated identity (else
 * `not_found`, nothing written), the reading kind is derived from the
 * operation (unmapped → `unsupported_reading`), only a `waiting` operation can
 * be reserved (else `invalid_state`). The decision stores
 * `operationKindAtReserve` + `operationDocId`; commit / release re-read the
 * operation and refuse a changed owner / type (`corrupt_state`). The params
 * hash includes the operation type.
 *
 * Public surface (D-208 §3, updated D-210): the class is NOT exported.
 * `createSpendOrchestrator` returns a frozen user port with `reserve`,
 * `commit` and `release` only. `holdUnknown` / `resolveHeld` are NOT part of
 * it, have no export and stay module-private and unreachable. D-210 adds
 * three separate LOCAL factories: `createSpendReadingFlowSettle` (F4 read
 * phase, production validation rules, not routed), and
 * `createHeldReconcileWorker` / `createHeldOperatorPort` (held decisions:
 * persisted-evidence worker and an evidence-bound operator step) — both
 * refused outside the local test runner context: no verifiable production
 * operator boundary is approved, so held handling stays CLOSED in production.
 *
 * Every mutation is ONE ledger transaction (E-07 F15 runner, closed-read
 * retry): deletion barrier → operation binding → decision → candidate READS →
 * writes of the single chosen source + decision + event. Candidate modules
 * only read and return their writes as `apply()`.
 *
 * States: reserved → committed | released; held_unknown blocks commit /
 * release (`reservation_held`). A released decision is terminal (the
 * operationId is never re-reserved).
 *
 * D-209:
 *  - C (TTL): a commit / release of a `reserved` decision whose operation can
 *    no longer be read parks it as held_unknown (`operation_gone`): no
 *    automatic refund, no automatic consumption. A held decision is settled
 *    only by verifiable evidence (module-private `reconcileHeldFromEvidence`;
 *    a production evidence source does not exist yet — synthetic only);
 *  - D (in-flight provider call): release only while the operation is
 *    `waiting` / `failed`, commit only when it is `ready`; `processing` →
 *    `invalid_state`. Commit / release races conflict on the decision
 *    document and the loser sees the terminal state;
 *  - B (runtime test boundary): the synthetic factory and test doubles are
 *    refused outside the local test runner context; the production factory
 *    accepts only registered real adapter classes there.
 *
 * D-210 (local, not routed, no scheduler):
 *  - F4: `prepareSettleWithin` (engine method, NOT on the user port) is the
 *    orchestrator read phase of `settlePaidReading` (paid-reading-settlement):
 *    a `fortune_pack` decision is committed / released in the SAME
 *    transaction as the ledger consume / refund and the operation transition.
 *    The user-port commit of a `fortune_pack` decision is refused
 *    (`settled_by_reading_flow`). Handed out only by
 *    `createSpendReadingFlowSettle` (production validation rules);
 *  - G-1: a reservation refuses an operation that already carries an older
 *    payment binding (fortune credit link, reading-entitlement link, gem
 *    debit); a commit re-checks the two links (`corrupt_state`, nothing
 *    written) — one reading is never paid twice;
 *  - §6: coffee only with safe kind evidence (spend-operation-binding.ts);
 *    production factories have none → every coffee operation is
 *    `unsupported_kind` (pilot BLOCKED pending a PO decision);
 *  - §5: held decisions — persisted evidence (held-evidence.ts), a bounded
 *    local worker and a recorded operator step (held-reconcile-worker.ts);
 *    both factories work ONLY in the local test runner context.
 *
 * D-211 (local, not routed, no scheduler, default-off):
 *  - F4 extended: `prepareSettleWithin` also settles first_free / weekly_free /
 *    energy / reading_commerce decisions against a fortune-less E-07
 *    transition (`settlePaidReading` + `OperationTransitionPort`), same
 *    transaction; no decision → null (nothing written, existing path);
 *  - `readingFlowSettlement: true` (default off) marks new decisions
 *    `settlement: 'reading_flow'`; their user-port commit is refused;
 *  - every commit re-reads gem debit + fortune link + entitlement link +
 *    energy reservation (own source skipped) → corrupt_state, never held;
 *  - kind evidence: `PRODUCTION_KIND_EVIDENCE` (LIS-owned
 *    `coffeeReadingKindProof`) unless the test context injects one; the §6
 *    statement "production has none" above is superseded.
 *
 * D-213 (PO-2 / PO-4 / PO-5 approved; local, not routed, no scheduler, no
 * production worker / operator — both factories stay test-context only):
 *  - PO-2 hold: `prepareSettleWithin` action `hold` (via
 *    `holdUnknownPaidReading`): decision reserved → held_unknown + heldAtMs +
 *    `hold` event + durable `spendHeldReviews/{decisionId}` in the SAME
 *    transaction as the fortune ledger `hold`; energy stays reserved; the
 *    operation is not changed (stays `processing`). Server preconditions only
 *    (stage provider_outcome_unknown | in_flight, no result, no fence). The
 *    D-209 TTL hold writes the durable record too. Scope: energy, fortune_pack;
 *  - PO-4 ledger sync (`syncFromLedger`, worker): fortune decision follows a
 *    FINAL ledger outcome, one direction, never a ledger write;
 *  - PO-5 evidence: live persisted records only (held-evidence.ts);
 *  - PO-5 (b) controlled refund (`controlledRefundHeld`, operator port): after
 *    the 5-day window from the durable `firstHeldAtMs`, only for a still
 *    unknown outcome; E-07 fence = closure; only the decision's own source;
 *  - an E-07-fenced operation is never committed (`operation_closed`).
 */
import { assertNoDeletionBarrier } from '../../account/deletion-barrier.js';
import type { FirestoreDocRefLike, FirestoreLike, FirestoreTransactionLike } from '../../billing/entitlement-repository.js';
import { IOS_REVIEW_SERVICE, PLAY_QA_SERVICE } from '../../reading/reading-billing-qa.js';
import { runLedgerTransaction } from '../../reading/reading-transaction.js';
import { toEpochMs, type ServerClock } from '../../reading/clock.js';
import { EnergyLedgerError } from '../energy-ledger-errors.js';
import { FirestoreEnergyLedger } from '../energy-ledger.js';
import type {
  OperationTransitionPort,
  OrchestratorSettlePrepare,
  ReadingFlowSettleContext,
} from '../../reading/paid-reading-settlement.js';
import { readingFenceRef, writeReadingFenceInTx } from '../../reading/reading-credit-fence.js';
import { ENERGY_RESERVATIONS } from '../energy-ledger-model.js';
import {
  deriveHeldEvidence,
  READING_OPERATION_RESULTS_COLLECTION,
  READING_PROVIDER_STAGES_COLLECTION,
} from './held-evidence.js';
import {
  buildHeldDurableRecord,
  closeHeldDurableRecord,
  commercialRiskIdFor,
  heldReviewRef,
  heldSourceKindOf,
  readHeldDurableRecordWithin,
  readHeldSnapshot,
  requireReasonCode,
  SPEND_COMMERCIAL_RISK,
  type HeldDurableRecord,
  type HeldReviewClosure,
} from './held-support.js';
import {
  requireHeldOperatorAuthority,
  requireOperatorReason,
  runHeldReconcileBatch,
  type HeldCandidate,
  type HeldCandidateSource,
  type HeldReconcileReport,
} from './held-reconcile-worker.js';
import {
  decisionIdFor,
  decisionParamsHash,
  invalidInput,
  parseClientSpendRequest,
  parseDecision,
  parseRecovery,
  PROTECTED_ADAPTER_IDS,
  recoveryViaOf,
  requireIdentityKey,
  requireOperationId,
  SPEND_DECISIONS,
  SPEND_EVENTS,
  SPEND_RECOVERIES,
  spendCorrupt,
  SpendError,
  spendEventIdFor,
  spendTestContextActive,
  toSpendFailure,
  type DecisionDoc,
  type DecisionState,
  type HeldResolution,
  type LedgerDisposition,
  type ProtectedAdapterId,
  type RecoveryVia,
  type SpendEventAction,
  type SpendKind,
} from './spend-decision-model.js';
import {
  firstFreePolicyByName,
  firstFreeRef,
  prepareFirstFreeReserve,
  prepareFreeRightSettle,
  type FirstFreeEligibility,
  type FirstFreePolicyName,
} from './free-first-reading.js';
import { checkWeeklyFreeKinds, prepareWeeklyFreeReserve, weeklyFreeRef } from './weekly-free-reading.js';
import { istanbulDayKey, istanbulWeekKey, type LocalDateFormatterFactory } from './week-key.js';
import {
  assertNoForeignBinding,
  assertNoForeignPaymentBinding,
  assertReadingFlowHold,
  assertReadingFlowTransition,
  assertReservable,
  assertSettleState,
  checkKindEvidence,
  PRODUCTION_KIND_EVIDENCE,
  readOperationForReserve,
  readOperationForSettle,
  type BoundOperation,
  type OperationKindEvidence,
} from './spend-operation-binding.js';
import {
  isIssuedProtectedHold,
  isIssuedProtectedSettle,
  isProtectedAdapterId,
  isRegisteredAdapterInstance,
  PROPOSED_PROTECTED_ORDER,
  SyntheticProtectedRightAdapter,
  type ProtectedRightAdapter,
  type ProtectedSettle,
  type ProtectedSettleInput,
} from './protected-right-adapter.js';

/** Server cost table (no production values in code; injected by the caller). */
export type EnergyCostTable = {
  /** Part of the decision params hash: a changed table never replays an old decision. */
  readonly version: string;
  /** Energy units for one reading of this kind; null → energy cannot pay for it. */
  energyCost(readingKind: string): number | null;
};

export type SpendEnergyLedger = Pick<FirestoreEnergyLedger, 'prepareReserveWithin' | 'prepareSettleWithin'>;

export type SpendOrchestratorDeps = {
  /** Must be built on the SAME Firestore client as the orchestrator. */
  energyLedger: SpendEnergyLedger;
  costTable: EnergyCostTable;
  /** Weekly free scope: empty (off) or {coffee} (PO D-208 §5); anything else is refused. */
  weeklyFreeKinds: ReadonlySet<string>;
  adapters: readonly ProtectedRightAdapter[];
  /** Adapter order per reading kind; default PROPOSED_PROTECTED_ORDER (PO decision). */
  protectedOrder?: Readonly<Record<string, readonly ProtectedAdapterId[]>>;
  /** Named first-free policy; absent → `ineligible` (fail closed). Pilot: `oncePerAccountPilot`. */
  firstFreePolicy?: FirstFreePolicyName;
  /** Optional global cap of first-free reservations per Istanbul day (identity-free counter). */
  firstFreeDailyCap?: number;
  weekFormatter?: LocalDateFormatterFactory;
  /**
   * D-210 §6 safe kind evidence. Accepted ONLY inside the local test runner
   * context (a synthetic stand-in); a production context refuses it
   * (`not_configured`). D-211: absent → `PRODUCTION_KIND_EVIDENCE` (the
   * LIS-owned `coffeeReadingKindProof`), in every factory.
   */
  operationKindEvidence?: OperationKindEvidence;
  /**
   * D-211 F4 — default OFF. When true, NEW decisions are marked
   * `settlement: 'reading_flow'`: they are settled by the reading-flow
   * settlement (ready / failed transition in the same transaction) and the
   * user-port commit refuses them (`settled_by_reading_flow`, fortune-pack
   * precedent). User-port release stays open. Older / unmarked decisions keep
   * the D-210 user-port behaviour.
   */
  readingFlowSettlement?: boolean;
};

/** D-210 F4: the reading-flow surface of the real fortune-pack adapter (structural). */
type ReadingFlowAdapter = ProtectedRightAdapter & {
  prepareReadingFlowSettle(
    tx: FirestoreTransactionLike,
    input: ProtectedSettleInput,
    flow: ReadingFlowSettleContext & { bound: NonNullable<ReadingFlowSettleContext['bound']> },
  ): Promise<ProtectedSettle>;
};

/** D-210 F4 input of the orchestrator read phase (same shape `settlePaidReading` hands over). */
export type SpendReadingFlowSettleInput = Parameters<OrchestratorSettlePrepare>[1];

/** D-210 §5 local worker surface (no route, no scheduler). */
export type HeldReconcileWorker = {
  runBatch(input: { limit: number; afterDecisionId?: string | null }): Promise<HeldReconcileReport>;
  /**
   * D-213 PO-4 — one fortune_pack decision (reserved or held) follows its
   * FINAL ledger outcome (consumed → committed; returned → released) in one
   * transaction; an open credit changes nothing. Never writes the ledger.
   */
  syncFromLedger(input: SpendOperationInput): Promise<LedgerSyncResult>;
};

export type LedgerSyncResult = Readonly<{
  decisionId: string;
  outcome: 'committed' | 'released' | 'unchanged' | 'replayed';
}>;

/**
 * D-213 PO-5 (b) — controlled refund input (operator only): a machine reason
 * code (stored on the identity-free review closure) and a free-text reason
 * (stored ONLY on the owner-bound recovery record).
 */
export type ControlledRefundInput = {
  identityKey: string;
  operationId: string;
  reasonCode: string;
  reason: string;
};

/** D-210 §5 operator step input: a recorded manual decision with a mandatory reason. */
export type HeldOperatorInput = {
  identityKey: string;
  operationId: string;
  resolution: 'consume' | 'refund';
  reason: string;
};

/** D-210 §5 operator surface (separate from the user port; authority object mandatory). */
export type HeldOperatorPort = {
  settleHeld(authority: unknown, input: HeldOperatorInput): Promise<SpendSettleResult & { resolved: boolean }>;
  /** D-213 PO-5 (b) policy exception; see `SpendEngine.controlledRefundHeld`. */
  controlledRefundHeld(authority: unknown, input: ControlledRefundInput): Promise<SpendSettleResult & { resolved: boolean }>;
};

/** D-213: the fortune-pack adapter surface the engine uses for PO-4 / PO-5 (b) (structural). */
type FortuneLedgerOutcome =
  | Readonly<{ state: 'open' }>
  | Readonly<{ state: 'consumed'; disposition: 'consumed' }>
  | Readonly<{ state: 'returned'; disposition: Exclude<LedgerDisposition, 'consumed'> }>;
type FortuneHeldAdapter = ProtectedRightAdapter & {
  inspectLedgerOutcomeWithin(
    tx: FirestoreTransactionLike,
    input: { identityKey: string; operationId: string; decisionId: string; holdRef: string; store: FirestoreLike },
  ): Promise<FortuneLedgerOutcome>;
  prepareControlledRefundWithin(
    tx: FirestoreTransactionLike,
    input: { identityKey: string; operationId: string; decisionId: string; holdRef: string; nowMs: number },
  ): Promise<ProtectedSettle>;
};

const CONTROLLED_REFUND_POLICY = 'PO-D213';

/**
 * D-213 B-1: maximum deviation of a hold caller's `nowMs` from the engine's
 * server clock (same process clock, one transaction attempt; covers retries).
 */
const HOLD_CLOCK_TOLERANCE_MS = 60_000;

/** D-213 P1-2: evidence basis of a held decision committed by its reading-flow completion. */
const HELD_COMPLETION_BASIS = 'result_present';

/**
 * D-209 C — reconciliation evidence of a held_unknown decision (the provider
 * outcome could not be read, e.g. the operation expired by its TTL). Exactly
 * `{ decisionId, outcome }`; `delivered` supports ONLY consumption (commit),
 * `not_delivered` supports ONLY a refund (release). Anything else leaves the
 * decision held (`reservation_held`); a malformed value is `corrupt_state`.
 */
export type HeldEvidence = Readonly<{ decisionId: string; outcome: 'delivered' | 'not_delivered' }>;

/**
 * Reads only, inside the settlement transaction. `null` → no evidence (no
 * change). No production source exists this round (Economy D-209 contract
 * pending), so only the synthetic factory accepts one.
 */
export type HeldEvidenceSource = (
  tx: FirestoreTransactionLike,
  subject: Readonly<{ identityKey: string; operationId: string; decisionId: string }>,
) => Promise<HeldEvidence | null>;

/**
 * Synthetic construction (tests / local only, runtime-gated D-209 B): may
 * additionally inject an eligibility FUNCTION (failure injection) and a
 * SYNTHETIC held-evidence source. Never accepted by the production factory.
 */
export type SyntheticSpendOrchestratorDeps = SpendOrchestratorDeps & {
  firstFreeEligibility?: FirstFreeEligibility;
  heldEvidenceSource?: HeldEvidenceSource;
};

export type SpendAuth = { identityKey: string };
export type SpendOperationInput = { identityKey: string; operationId: string };

export type SpendReserveResult = {
  decisionId: string;
  kind: SpendKind;
  adFree: boolean;
  state: DecisionState;
  replayed: boolean;
};
export type SpendSettleResult = { decisionId: string; kind: SpendKind; state: DecisionState; replayed: boolean };

/** The ONLY surface handed out (D-208 §3): no holdUnknown, no resolveHeld. */
export type SpendUserPort = {
  reserve(auth: SpendAuth, body: unknown): Promise<SpendReserveResult>;
  commit(input: SpendOperationInput): Promise<SpendSettleResult>;
  release(input: SpendOperationInput): Promise<SpendSettleResult>;
};

type SpendResolveResult = SpendSettleResult & { resolved: boolean };

type Candidate = {
  kind: SpendKind;
  ref: string;
  adapterId: ProtectedAdapterId | null;
  weekKey: string | null;
  apply(): void;
};

type ReserveBase = { identityKey: string; operationId: string; readingKind: string; decisionId: string; nowMs: number };

const COST_TABLE_VERSION = /^[A-Za-z0-9._:-]{1,64}$/;

/** NOT exported (D-208 §3). Reachable only through the frozen user port. */
class SpendEngine {
  private readonly energyLedger: SpendEnergyLedger;
  private readonly costTable: EnergyCostTable;
  private readonly weeklyFreeKinds: ReadonlySet<string>;
  private readonly adapters: ReadonlyMap<ProtectedAdapterId, ProtectedRightAdapter>;
  private readonly protectedOrder: Readonly<Record<string, readonly ProtectedAdapterId[]>>;
  private readonly firstFreeEligibility: FirstFreeEligibility;
  private readonly firstFreeDailyCap: number | null;
  private readonly weekFormatter: LocalDateFormatterFactory | undefined;
  private readonly heldEvidence: HeldEvidenceSource | null;
  private readonly kindEvidence: OperationKindEvidence;
  private readonly readingFlowBound: boolean;
  /** D-213: E-07 transition port of the controlled refund (operator port only). */
  private readonly transition: OperationTransitionPort | null;

  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
    deps: SpendOrchestratorDeps,
    firstFreeEligibility: FirstFreeEligibility,
    heldEvidence: HeldEvidenceSource | null,
    kindEvidence: OperationKindEvidence | null,
    transition: OperationTransitionPort | null = null,
  ) {
    if (heldEvidence !== null && typeof heldEvidence !== 'function') throw new SpendError('not_configured');
    if (transition !== null && (!transition || typeof transition.prepareTransitionWithin !== 'function')) {
      throw new SpendError('not_configured');
    }
    this.transition = transition;
    // D-211: no injected (test-only) evidence → the LIS-owned production proof.
    this.kindEvidence = checkKindEvidence(kindEvidence) ?? PRODUCTION_KIND_EVIDENCE;
    if (deps && deps.readingFlowSettlement !== undefined && typeof deps.readingFlowSettlement !== 'boolean') {
      throw new SpendError('not_configured');
    }
    this.readingFlowBound = deps?.readingFlowSettlement === true;
    if (!deps || !deps.energyLedger || typeof deps.energyLedger.prepareReserveWithin !== 'function') {
      throw new SpendError('not_configured');
    }
    if (!deps.costTable || typeof deps.costTable.energyCost !== 'function'
      || typeof deps.costTable.version !== 'string' || !COST_TABLE_VERSION.test(deps.costTable.version)) {
      throw new SpendError('not_configured');
    }
    const weeklyFreeKinds = checkWeeklyFreeKinds(deps.weeklyFreeKinds);
    if (!Array.isArray(deps.adapters)) throw new SpendError('adapters_not_configured');
    const adapters = new Map<ProtectedAdapterId, ProtectedRightAdapter>();
    for (const adapter of deps.adapters) {
      if (!adapter || !isProtectedAdapterId(adapter.adapterId) || adapters.has(adapter.adapterId)) {
        throw new SpendError('adapters_not_configured');
      }
      adapters.set(adapter.adapterId, adapter);
    }
    const order = deps.protectedOrder ?? PROPOSED_PROTECTED_ORDER;
    for (const ids of Object.values(order)) {
      if (!Array.isArray(ids) || ids.some((id) => !isProtectedAdapterId(id)) || new Set(ids).size !== ids.length) {
        throw new SpendError('not_configured');
      }
    }
    const cap = deps.firstFreeDailyCap;
    if (cap !== undefined && (typeof cap !== 'number' || !Number.isSafeInteger(cap) || cap < 1)) {
      throw new SpendError('not_configured');
    }
    if (typeof firstFreeEligibility !== 'function') throw new SpendError('not_configured');
    this.energyLedger = deps.energyLedger;
    this.costTable = deps.costTable;
    this.weeklyFreeKinds = weeklyFreeKinds;
    this.adapters = adapters;
    this.protectedOrder = order;
    this.firstFreeEligibility = firstFreeEligibility;
    this.firstFreeDailyCap = cap ?? null;
    this.weekFormatter = deps.weekFormatter;
    this.heldEvidence = heldEvidence;
  }

  /**
   * Chooses and reserves the single spend source of `operationId`.
   * `body` is the raw client request: exactly `{ operationId }`.
   */
  async reserve(auth: SpendAuth, body: unknown): Promise<SpendReserveResult> {
    const identityKey = requireIdentityKey(auth?.identityKey);
    const { operationId } = parseClientSpendRequest(body);
    const decisionId = decisionIdFor(identityKey, operationId);
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decisionSnap = await tx.get(this.decisionRef(decisionId));
      if (decisionSnap.exists) {
        const existing = parseDecision(decisionSnap.data(), decisionId, identityKey);
        // Re-read the bound operation: its owner / type can never change after
        // the reservation (corrupt_state). A replay outlives an expired operation.
        await readOperationForSettle(tx, this.firestore, existing, this.kindEvidence);
        const replayHash = decisionParamsHash(
          identityKey, operationId, existing.readingKind, existing.operationKindAtReserve, this.costTable.version,
        );
        if (existing.paramsHash !== replayHash) throw new SpendError('replay_mismatch');
        return reserveView(existing, true);
      }
      const operation = await readOperationForReserve(tx, this.firestore, identityKey, operationId, this.kindEvidence);
      assertReservable(operation);
      // G-1 / D-211: no decision exists yet, so ANY older payment binding
      // (gem debit, fortune link, entitlement link, energy reservation) is foreign.
      await assertNoForeignBinding(tx, this.firestore, {
        identityKey, operationId, hasGemDebit: operation.hasGemDebit,
      }, null);
      const paramsHash = decisionParamsHash(
        identityKey, operationId, operation.readingKind, operation.operationKind, this.costTable.version,
      );
      const nowMs = this.now();
      const base: ReserveBase = { identityKey, operationId, readingKind: operation.readingKind, decisionId, nowMs };
      const chosen = await this.chooseSource(tx, base);
      const decision: DecisionDoc = {
        schemaVersion: 2, decisionId, identityKey, operationId, readingKind: operation.readingKind,
        operationKindAtReserve: operation.operationKind, operationDocId: operation.operationId,
        kind: chosen.kind, adapterId: chosen.adapterId, ref: chosen.ref, weekKey: chosen.weekKey,
        state: 'reserved', paramsHash, createdAtMs: nowMs, settledAtMs: null, heldAtMs: null,
        ...(this.readingFlowBound ? { settlement: 'reading_flow' as const } : {}),
      };
      // All reads are done: only the chosen source writes.
      chosen.apply();
      tx.set(this.decisionRef(decisionId), { ...decision });
      this.writeEvent(tx, decision, 'reserve', nowMs);
      return reserveView(decision, false);
    });
  }

  commit(input: SpendOperationInput): Promise<SpendSettleResult> {
    return this.settle(input, 'commit');
  }

  release(input: SpendOperationInput): Promise<SpendSettleResult> {
    return this.settle(input, 'release');
  }

  // ------------------------------------------------ held handling (UNREACHABLE)
  //
  // D-208 §3: `holdUnknown` / `resolveHeld` are not on the user port, have no
  // export and no caller. D-210: the reachable held paths are the evidence
  // reconciliation and `operatorSettleHeld` below, only through the local
  // worker / operator factories (test runner context only, closed in production).

  /** Ambiguous provider result: park the decision; the source stays reserved. */
  private async holdUnknown(input: SpendOperationInput): Promise<SpendSettleResult> {
    const { identityKey, decisionId } = this.checkOperation(input);
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
      if (decision.state === 'held_unknown') return settleView(decision, true);
      if (decision.state === 'committed') throw new SpendError('reservation_committed');
      if (decision.state === 'released') throw new SpendError('reservation_released');
      const nowMs = this.now();
      const next: DecisionDoc = { ...decision, state: 'held_unknown', heldAtMs: nowMs };
      tx.set(this.decisionRef(decisionId), { ...next });
      this.writeEvent(tx, next, 'hold', nowMs);
      return settleView(next, false);
    });
  }

  /** Operator decision for a held_unknown spend, once (`spendRecoveries/{decisionId}`). */
  private async resolveHeld(input: SpendOperationInput & { resolution: HeldResolution }): Promise<SpendResolveResult> {
    const { identityKey, decisionId } = this.checkOperation(input);
    const resolution = input.resolution;
    if (resolution !== 'consume' && resolution !== 'refund' && resolution !== 'unknown') throw new SpendError('invalid_input');
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      const operation = await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
      if (resolution === 'unknown') return { ...settleView(decision, false), resolved: false };
      const recoverySnap = await tx.get(this.recoveryRef(decisionId));
      if (recoverySnap.exists) {
        const recovery = parseRecovery(recoverySnap.data(), decisionId, identityKey);
        if (recovery.resolution !== resolution) throw new SpendError('replay_mismatch');
        const expected: DecisionState = resolution === 'consume' ? 'committed' : 'released';
        if (decision.state !== expected) throw spendCorrupt();
        return { ...settleView(decision, true), resolved: true };
      }
      if (decision.state === 'reserved') throw new SpendError('not_held');
      if (decision.state === 'committed') throw new SpendError('reservation_committed');
      if (decision.state === 'released') throw new SpendError('reservation_released');
      const next = await this.applyHeldResolution(tx, decision, operation, resolution, this.now());
      return { ...settleView(next, false), resolved: true };
    });
  }

  /**
   * D-209 C — module-private, evidence-driven settlement of a held_unknown
   * decision (no export, not on the user port). Reached only from a
   * commit / release of a held decision when a held-evidence source exists
   * (synthetic factory only this round). Rules:
   *  - no source / no evidence → null (nothing changes, stays held);
   *  - evidence must name this decision; malformed → corrupt_state;
   *  - `delivered` supports only commit (consume), `not_delivered` only
   *    release (refund); the other step → null (stays held);
   *  - a still-readable operation must agree (commit only `ready`, release
   *    only `waiting` / `failed`) → else invalid_state;
   *  - exactly once: an existing recovery record of a held decision is
   *    corrupt_state; the resolution writes the recovery record, the source
   *    settlement, the decision and one event in the same transaction.
   */
  private async reconcileHeldFromEvidence(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    operation: BoundOperation | null,
    action: 'commit' | 'release' | 'auto',
  ): Promise<DecisionDoc | null> {
    if (this.heldEvidence === null || decision.state !== 'held_unknown') return null;
    const raw: unknown = await this.heldEvidence(tx, Object.freeze({
      identityKey: decision.identityKey, operationId: decision.operationId, decisionId: decision.decisionId,
    }));
    const evidence = parseHeldEvidence(raw, decision.decisionId);
    if (evidence === null) return null;
    const supported: 'commit' | 'release' = evidence.outcome === 'delivered' ? 'commit' : 'release';
    // `auto` (D-210 worker): the step the evidence supports; a user step must match it.
    if (action !== 'auto' && supported !== action) return null;
    if (operation) assertSettleState(operation, supported);
    const recoverySnap = await tx.get(this.recoveryRef(decision.decisionId));
    if (recoverySnap.exists) throw spendCorrupt();
    return this.applyHeldResolution(
      tx, decision, operation, supported === 'commit' ? 'consume' : 'refund', this.now(), { via: 'evidence' },
    );
  }

  /**
   * D-210 §5 — ONE held candidate of the bounded local worker, in its own
   * transaction. Settles only on persisted evidence (`delivered` → consume,
   * `not_delivered` → refund); unknown → stays held. Idempotent: a decision
   * that is no longer held reports `not_held` and writes nothing.
   */
  async reconcileHeldCandidate(candidate: HeldCandidate): Promise<'committed' | 'released' | 'still_held' | 'not_held'> {
    const { identityKey, decisionId } = this.checkOperation(candidate);
    if (candidate.decisionId !== decisionId) throw spendCorrupt();
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      if (decision.state !== 'held_unknown') return 'not_held' as const;
      const sourceKind = heldSourceKindOf(decision);
      // D-213 PO-4: a fortune decision follows ONLY the final ledger outcome
      // (the ledger is the authority; the decision never writes the ledger).
      if (sourceKind === 'fortune_pack') {
        const synced = await this.prepareLedgerSyncWithin(tx, decision);
        if (synced === 'open') return 'still_held' as const;
        if (synced === 'replay') return 'not_held' as const;
        synced.apply();
        return synced.next.state === 'committed' ? 'committed' as const : 'released' as const;
      }
      // D-213: energy is out of the ledger-sync scope — a held decision whose
      // reservation is already final is corrupt (no automatic repair).
      if (sourceKind === 'energy') await this.assertEnergyReservationOpen(tx, decision);
      const operation = await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
      const reconciled = await this.reconcileHeldFromEvidence(tx, decision, operation, 'auto');
      if (reconciled === null) return 'still_held' as const;
      return reconciled.state === 'committed' ? 'committed' as const : 'released' as const;
    });
  }

  /**
   * D-210 §5 — recorded MANUAL operator decision for a held decision (not on
   * the user port). Needs an issued operator authority (never a user
   * identity), a mandatory reason, and is applied ONLY in agreement with
   * persisted evidence: delivered → consume only, not_delivered → refund
   * only (the other step → invalid_state); unknown evidence (incl. a missing
   * operation record) → reservation_held for BOTH steps, nothing written
   * (PO D-210 §5; an operator exception would need a separate PO decision).
   * Exactly once: the recovery record carries `via: operator`, the operator
   * id, the reason and the evidence basis; a repeat with the same resolution
   * replays, a different one is replay_mismatch.
   */
  async operatorSettleHeld(authority: unknown, input: HeldOperatorInput): Promise<SpendResolveResult> {
    const { identityKey, decisionId } = this.checkOperation(input);
    const operatorId = requireHeldOperatorAuthority(authority, identityKey);
    const resolution = input.resolution;
    if (resolution !== 'consume' && resolution !== 'refund') throw invalidInput();
    const reason = requireOperatorReason(input.reason);
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      const operation = await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
      const recoverySnap = await tx.get(this.recoveryRef(decisionId));
      if (recoverySnap.exists) {
        const recovery = parseRecovery(recoverySnap.data(), decisionId, identityKey);
        const via = recoveryViaOf(recoverySnap.data());
        if (recovery.resolution !== resolution || via?.via !== 'operator') throw new SpendError('replay_mismatch');
        if (decision.state !== (resolution === 'consume' ? 'committed' : 'released')) throw spendCorrupt();
        return { ...settleView(decision, true), resolved: true };
      }
      if (decision.state === 'reserved') throw new SpendError('not_held');
      if (decision.state === 'committed') throw new SpendError('reservation_committed');
      if (decision.state === 'released') throw new SpendError('reservation_released');
      const derived = await deriveHeldEvidence((ref) => tx.get(ref), this.firestore, {
        identityKey, operationId: decision.operationId,
      });
      // PO D-210 §5: an ambiguous outcome keeps the decision held — also for an
      // operator (no operator exception exists). A missing operation record
      // (TTL) is unknown and never yields a refund or a consumption.
      if (derived.outcome === 'unknown') throw new SpendError('reservation_held');
      if ((derived.outcome === 'delivered' && resolution === 'refund')
        || (derived.outcome === 'not_delivered' && resolution === 'consume')) {
        throw new SpendError('invalid_state');
      }
      if (operation) assertSettleState(operation, resolution === 'consume' ? 'commit' : 'release');
      const next = await this.applyHeldResolution(tx, decision, operation, resolution, this.now(), {
        via: 'operator', operatorId, reason, evidenceBasis: derived.basis,
      });
      return { ...settleView(next, false), resolved: true };
    });
  }

  // ------------------------------------------------ D-213 PO-4 ledger sync

  /** D-213 PO-4 — worker entry: one fortune_pack decision follows its final ledger outcome. */
  async syncFromLedger(input: SpendOperationInput): Promise<LedgerSyncResult> {
    const { identityKey, decisionId } = this.checkOperation(input);
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      if (heldSourceKindOf(decision) !== 'fortune_pack') throw new SpendError('out_of_scope');
      const synced = await this.prepareLedgerSyncWithin(tx, decision);
      if (synced === 'open') return Object.freeze({ decisionId, outcome: 'unchanged' as const });
      if (synced === 'replay') return Object.freeze({ decisionId, outcome: 'replayed' as const });
      synced.apply();
      return Object.freeze({ decisionId, outcome: synced.next.state === 'committed' ? 'committed' as const : 'released' as const });
    });
  }

  /**
   * Reads only. One direction (ledger → decision), never a ledger write:
   *  - consumed credit (bind ids equal) → committed;
   *  - no link + this owner's fence / ledger recovery refunded|revoked → released;
   *  - reserved / held_unknown credit → 'open' (nothing changes);
   *  - decision already in the matching final state → 'replay' (no write);
   *  - final decision vs a different / open ledger state → corrupt_state.
   * The write closes decision + event + `spendRecoveries {via:'ledger_sync'}` + review.
   */
  private async prepareLedgerSyncWithin(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
  ): Promise<'open' | 'replay' | { next: DecisionDoc; apply(): void }> {
    const adapter = this.adapters.get('fortune_pack') as FortuneHeldAdapter | undefined;
    if (!adapter || typeof adapter.inspectLedgerOutcomeWithin !== 'function') throw new SpendError('adapters_not_configured');
    const outcome = await adapter.inspectLedgerOutcomeWithin(tx, {
      identityKey: decision.identityKey, operationId: decision.operationId, decisionId: decision.decisionId, holdRef: decision.ref,
      store: this.firestore,
    });
    const final = decision.state === 'committed' || decision.state === 'released';
    if (!outcome || typeof outcome !== 'object') throw spendCorrupt();
    if (outcome.state === 'open') {
      if (final) throw spendCorrupt();
      return 'open';
    }
    if (outcome.state !== 'consumed' && outcome.state !== 'returned') throw spendCorrupt();
    const target: DecisionState = outcome.state === 'consumed' ? 'committed' : 'released';
    if (decision.state === target) return 'replay';
    if (final) throw spendCorrupt();
    const recoverySnap = await tx.get(this.recoveryRef(decision.decisionId));
    if (recoverySnap.exists) throw spendCorrupt();
    const record = await readHeldDurableRecordWithin(tx, this.firestore, decision.decisionId);
    if (record !== null && (decision.state !== 'held_unknown' || record.status !== 'open')) throw spendCorrupt();
    const nowMs = this.now();
    const next: DecisionDoc = { ...decision, state: target, settledAtMs: nowMs };
    const resolution = target === 'committed' ? 'consume' as const : 'refund' as const;
    let applied = false;
    return {
      next,
      apply: (): void => {
        if (applied) throw spendCorrupt();
        applied = true;
        tx.set(this.decisionRef(decision.decisionId), { ...next });
        tx.set(this.recoveryRef(decision.decisionId), {
          schemaVersion: 1, decisionId: decision.decisionId, identityKey: decision.identityKey, resolution,
          previousState: decision.state, resolvedAtMs: nowMs, via: 'ledger_sync', ledgerDisposition: outcome.disposition,
        });
        this.writeEvent(tx, next, target === 'committed' ? 'sync_commit' : 'sync_release', nowMs);
        if (record !== null) {
          this.writeReview(tx, closeHeldDurableRecord(record, {
            type: 'ledger_sync', decidedAtMs: nowMs, ledgerDisposition: outcome.disposition,
          }));
        }
      },
    };
  }

  /** D-213: an energy decision may stay held only while its reservation is still `reserved`. */
  private async assertEnergyReservationOpen(tx: FirestoreTransactionLike, decision: DecisionDoc): Promise<number> {
    const snap = await tx.get(this.firestore.collection(ENERGY_RESERVATIONS).doc(decision.ref));
    const data = snap.exists ? snap.data() : undefined;
    if (!data || data.identityKey !== decision.identityKey || data.state !== 'reserved'
      || typeof data.amount !== 'number' || !Number.isSafeInteger(data.amount) || data.amount < 1) {
      throw spendCorrupt();
    }
    return data.amount;
  }

  // ------------------------------------------------ D-213 PO-2 durable held record

  /**
   * Reads only: the durable review record of a decision that is parked
   * held_unknown NOW (`next`). In scope (energy / fortune_pack) only; an
   * existing record is never overwritten (`firstHeldAtMs` is fixed by the
   * first write). Returns its write as `apply()`.
   */
  private async prepareHeldReview(
    tx: FirestoreTransactionLike,
    next: DecisionDoc,
    nowMs: number,
  ): Promise<{ apply(): void }> {
    const sourceKind = heldSourceKindOf(next);
    if (sourceKind === null) return { apply: () => undefined };
    const sourceUnits = sourceKind === 'energy' ? await this.assertEnergyReservationOpen(tx, next) : 1;
    const existing = await readHeldDurableRecordWithin(tx, this.firestore, next.decisionId);
    // A record exists only for a decision that is (or was) held: a reserved decision with one is corrupt.
    if (existing !== null) throw spendCorrupt();
    const snapshot = await readHeldSnapshot((ref) => tx.get(ref), this.firestore, {
      identityKey: next.identityKey, operationId: next.operationId,
    });
    const record = buildHeldDurableRecord(next, { sourceKind, sourceUnits }, snapshot, nowMs);
    return { apply: () => this.writeReview(tx, record) };
  }

  private writeReview(tx: FirestoreTransactionLike, record: HeldDurableRecord): void {
    tx.set(heldReviewRef(this.firestore, record.decisionId), {
      ...record, snapshot: { ...record.snapshot }, closure: record.closure ? { ...record.closure } : null,
    });
  }

  /**
   * D-213 PO-2 — hold read phase inside `holdUnknownPaidReading` (same
   * transaction as the ledger `hold` of a fortune credit). Server-only: the
   * provider stage must be `provider_outcome_unknown` / `in_flight`, the
   * operation `processing` (unchanged), no stored result, no fence; anything
   * else → invalid_state, nothing written. Energy: the reservation stays
   * `reserved` (no energy-ledger write). Reading commerce / free rights /
   * deep tarot → null (nothing written; the reading flow keeps its existing
   * path). A repeated hold is a no-op (heldAtMs and the durable record are kept).
   */
  private async prepareHoldWithin(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    operation: BoundOperation | null,
    flow: ReadingFlowSettleContext,
    nowMs: number,
  ): Promise<{ apply(): void; noop?: true } | null> {
    const sourceKind = heldSourceKindOf(decision);
    // Out of scope (reading commerce, free rights, deep tarot): null, nothing
    // written, never an error (an error would loop the reading-flow retry).
    // A fortune credit next to an out-of-scope decision is still corrupt.
    if (sourceKind === null) {
      if (flow.bound !== null) throw spendCorrupt();
      return null;
    }
    if (flow.bound !== null) {
      const bound = flow.bound;
      if (sourceKind !== 'fortune_pack' || decision.ref !== bound.linkBindId || bound.creditBindId !== decision.ref
        || bound.operationId !== decision.operationId || (bound.state !== 'reserved' && bound.state !== 'held_unknown')) {
        throw spendCorrupt();
      }
    } else if (sourceKind !== 'energy') {
      // A fortune decision without its bound credit.
      throw spendCorrupt();
    }
    if (decision.state === 'committed') throw new SpendError('reservation_committed');
    if (decision.state === 'released') throw new SpendError('reservation_released');
    if (!operation || operation.status !== 'processing') throw new SpendError('invalid_state');
    assertReadingFlowHold(flow.operationAfter, decision, this.kindEvidence);
    const opId = decision.operationDocId;
    if ((await tx.get(readingFenceRef(this.firestore, opId))).exists) throw new SpendError('invalid_state');
    if ((await tx.get(this.firestore.collection(READING_OPERATION_RESULTS_COLLECTION).doc(opId))).exists) {
      throw new SpendError('invalid_state');
    }
    const stage = (await tx.get(this.firestore.collection(READING_PROVIDER_STAGES_COLLECTION).doc(opId))).data();
    if (!stage || (typeof stage.ownerUserId === 'string' && stage.ownerUserId !== decision.identityKey)
      || (stage.state !== 'provider_outcome_unknown' && stage.state !== 'in_flight')) {
      throw new SpendError('invalid_state');
    }
    if (decision.state === 'held_unknown') {
      if (sourceKind === 'energy') await this.assertEnergyReservationOpen(tx, decision);
      return Object.freeze({ apply: () => undefined, noop: true as const });
    }
    const next: DecisionDoc = { ...decision, state: 'held_unknown', heldAtMs: nowMs };
    const review = await this.prepareHeldReview(tx, next, nowMs);
    let applied = false;
    return Object.freeze({
      apply: (): void => {
        if (applied) throw spendCorrupt();
        applied = true;
        tx.set(this.decisionRef(decision.decisionId), { ...next });
        this.writeEvent(tx, next, 'hold', nowMs);
        review.apply();
      },
    });
  }

  // ------------------------------------------------ D-213 PO-5 (b) controlled refund

  /**
   * D-213 PO-5 (b) — operator-run CONTROLLED REFUND of a held decision whose
   * outcome is still unknown after the 5-day evidence window. A policy
   * exception, separate from evidence settlement. Operator only (issued
   * authority, test runner context only: no production operator boundary
   * exists → BLOCKED in production); never a worker / scheduler.
   *
   * One transaction. Reads: deletion barrier, decision held_unknown, open
   * durable record (firstHeldAtMs == decision.heldAtMs), server time ≥
   * evidenceWindowEndsAtMs, NO fence, NO stored result, stage not
   * provider_completed / persisted, live evidence `unknown` (delivered /
   * not_delivered → evidence_not_unknown: the normal settlement applies),
   * fortune ledger credit still open, source, transition, risk counter.
   * Writes: E-07 fence (`reason: controlled_refund`, the closure of the old
   * operation) + refund of ONLY the decision's source (energy reservation
   * release / fortune ledger controlled refund) + operation failed through the
   * transition port + decision released + recovery (`via: controlled_refund`,
   * free-text reason) + review closed + event + identity-free risk counter.
   * Idempotent: a repeat replays; any other recorded resolution → replay_mismatch.
   * A closure that cannot be read / written fails the transaction (`unavailable`,
   * nothing written, review stays open).
   */
  async controlledRefundHeld(authority: unknown, input: ControlledRefundInput): Promise<SpendResolveResult> {
    const { identityKey, decisionId } = this.checkOperation(input);
    const operatorId = requireHeldOperatorAuthority(authority, identityKey);
    const reason = requireOperatorReason(input.reason);
    const reasonCode = requireReasonCode(input.reasonCode);
    if (this.transition === null) throw new SpendError('not_configured');
    const transition = this.transition;
    return this.run(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      const sourceKind = heldSourceKindOf(decision);
      if (sourceKind === null) throw new SpendError('out_of_scope');
      const operation = await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
      const recoverySnap = await tx.get(this.recoveryRef(decisionId));
      if (recoverySnap.exists) {
        const recovery = parseRecovery(recoverySnap.data(), decisionId, identityKey);
        const via = recoveryViaOf(recoverySnap.data());
        if (via?.via !== 'controlled_refund' || recovery.resolution !== 'refund') throw new SpendError('replay_mismatch');
        if (decision.state !== 'released') throw spendCorrupt();
        return { ...settleView(decision, true), resolved: true };
      }
      if (decision.state === 'reserved') throw new SpendError('not_held');
      if (decision.state === 'committed') throw new SpendError('reservation_committed');
      if (decision.state === 'released') throw new SpendError('reservation_released');
      const record = await readHeldDurableRecordWithin(tx, this.firestore, decisionId);
      if (record === null) throw new SpendError('held_record_missing');
      if (record.status !== 'open' || record.firstHeldAtMs !== decision.heldAtMs || record.sourceKind !== sourceKind) {
        throw spendCorrupt();
      }
      // Server time only (injected clock); never a caller / client value.
      const nowMs = this.now();
      if (nowMs < record.evidenceWindowEndsAtMs) throw new SpendError('evidence_window_open');
      const opId = decision.operationDocId;
      // Closure read: an existing fence means the ledger / E-07 already closed it (sync path).
      if ((await tx.get(readingFenceRef(this.firestore, opId))).exists) throw new SpendError('operation_closed');
      // Result + stage reads are MANDATORY: they conflict with a late persistOnce in this transaction.
      if ((await tx.get(this.firestore.collection(READING_OPERATION_RESULTS_COLLECTION).doc(opId))).exists) {
        throw new SpendError('invalid_state');
      }
      const stage = (await tx.get(this.firestore.collection(READING_PROVIDER_STAGES_COLLECTION).doc(opId))).data();
      if (stage && (stage.state === 'provider_completed' || stage.state === 'persisted')) throw new SpendError('invalid_state');
      const derived = await deriveHeldEvidence((ref) => tx.get(ref), this.firestore, { identityKey, operationId: opId });
      if (derived.outcome !== 'unknown') throw new SpendError('evidence_not_unknown');
      let source: { apply(): void };
      if (sourceKind === 'energy') {
        await this.assertEnergyReservationOpen(tx, decision);
        const energy = await this.energyLedger.prepareSettleWithin(tx, { identityKey, reservationId: decision.ref }, 'release');
        if (energy.result.replayed) throw spendCorrupt();
        source = { apply: () => energy.apply() };
      } else {
        const adapter = this.adapters.get('fortune_pack') as FortuneHeldAdapter | undefined;
        if (!adapter || typeof adapter.inspectLedgerOutcomeWithin !== 'function'
          || typeof adapter.prepareControlledRefundWithin !== 'function') {
          throw new SpendError('adapters_not_configured');
        }
        const ledgerState = await adapter.inspectLedgerOutcomeWithin(tx, {
          identityKey, operationId: decision.operationId, decisionId, holdRef: decision.ref, store: this.firestore,
        });
        // A final ledger outcome is followed by the ledger sync, never refunded again.
        if (ledgerState.state !== 'open') throw new SpendError('invalid_state');
        const settle = await adapter.prepareControlledRefundWithin(tx, {
          identityKey, operationId: decision.operationId, decisionId, holdRef: decision.ref, nowMs,
        });
        if (!isIssuedProtectedSettle(settle, adapter)) throw new SpendError('invalid_source');
        source = settle;
      }
      // E-07 transition (operation failed + admission slot) — only while the operation record exists.
      let opTransition: { apply(): void } | null = null;
      if (operation) {
        const prepared = await transition.prepareTransitionWithin(tx, { ownerUserId: identityKey, operationId: opId },
          (current) => ({ ...current, status: 'failed', failureCode: 'unavailable', updatedAtMs: nowMs }), nowMs);
        if (!prepared || !prepared.next || prepared.next.status !== 'failed' || typeof prepared.apply !== 'function') {
          throw spendCorrupt();
        }
        opTransition = prepared;
      }
      const riskId = commercialRiskIdFor(nowMs, decision.readingKind, sourceKind);
      const riskRef = this.firestore.collection(SPEND_COMMERCIAL_RISK).doc(riskId);
      const risk = (await tx.get(riskRef)).data();
      const count = typeof risk?.count === 'number' && Number.isSafeInteger(risk.count) ? risk.count : 0;
      const units = typeof risk?.units === 'number' && Number.isSafeInteger(risk.units) ? risk.units : 0;
      // ---- writes (no read below)
      const next: DecisionDoc = { ...decision, state: 'released', settledAtMs: nowMs };
      // Closure of the old operation = the E-07 fence. Fortune: written by the
      // ledger's controlled-refund apply (same transaction); energy: here.
      if (sourceKind === 'energy') {
        writeReadingFenceInTx(tx, this.firestore, {
          ownerUserId: identityKey, operationId: opId, reason: 'controlled_refund', atMs: nowMs,
        });
      }
      source.apply();
      opTransition?.apply();
      tx.set(this.decisionRef(decisionId), { ...next });
      tx.set(this.recoveryRef(decisionId), {
        schemaVersion: 1, decisionId, identityKey, resolution: 'refund', previousState: 'held_unknown', resolvedAtMs: nowMs,
        via: 'controlled_refund', operatorId, reason, evidenceBasis: derived.basis,
      });
      const closure: HeldReviewClosure = {
        type: 'controlled_refund', operatorId, reasonCode, decidedAtMs: nowMs, evidenceRecheck: derived.basis,
        firstHeldAtMs: record.firstHeldAtMs, evidenceWindowEndsAtMs: record.evidenceWindowEndsAtMs, policy: CONTROLLED_REFUND_POLICY,
      };
      this.writeReview(tx, closeHeldDurableRecord(record, closure));
      this.writeEvent(tx, next, 'controlled_refund', nowMs);
      tx.set(riskRef, {
        schemaVersion: 1, dayKey: riskId.slice(0, 10), readingKind: decision.readingKind, sourceKind,
        count: count + 1, units: units + record.sourceUnits, updatedAtMs: nowMs,
      });
      return { ...settleView(next, false), resolved: true };
    });
  }

  /** Shared by the operator paths and the evidence path: reads first, then writes. */
  private async applyHeldResolution(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    operation: BoundOperation | null,
    resolution: 'consume' | 'refund',
    nowMs: number,
    via?: RecoveryVia,
  ): Promise<DecisionDoc> {
    const { decisionId, identityKey } = decision;
    const action = resolution === 'consume' ? 'commit' : 'release';
    const source = await this.prepareSourceSettle(tx, decision, operation, action, nowMs);
    // D-213: the durable record (if any) is closed in the same transaction.
    const record = await readHeldDurableRecordWithin(tx, this.firestore, decisionId);
    if (record !== null && record.status !== 'open') throw spendCorrupt();
    const next: DecisionDoc = {
      ...decision, state: action === 'commit' ? 'committed' : 'released', settledAtMs: nowMs,
    };
    source.apply();
    tx.set(this.decisionRef(decisionId), { ...next });
    tx.set(this.recoveryRef(decisionId), {
      schemaVersion: 1, decisionId, identityKey, resolution, previousState: 'held_unknown', resolvedAtMs: nowMs,
      ...(via ?? {}),
    });
    this.writeEvent(tx, next, resolution === 'consume' ? 'resolve_consume' : 'resolve_refund', nowMs);
    if (record !== null) {
      const type = via?.via === 'operator' ? 'operator' as const : 'evidence' as const;
      this.writeReview(tx, closeHeldDurableRecord(record, {
        type, decidedAtMs: nowMs, resolution,
        ...(via && 'evidenceBasis' in via ? { evidenceBasis: via.evidenceBasis } : {}),
      }));
    }
    return next;
  }

  // ------------------------------------------------ D-210 F4 reading-flow settle

  /**
   * Orchestrator READ phase of `settlePaidReading` (paid-reading-settlement):
   * runs inside the caller's transaction, reads only, returns its writes as a
   * single-use `apply()` (fortune-pack settle → decision → event). Never on
   * the user port. Errors propagate unchanged (the caller's transaction
   * runner keeps its retry semantics).
   *  - the decision must be `protected` / `fortune_pack` and its ref must be
   *    the bind id of the credit the ledger settles (else corrupt_state):
   *    an energy (or any other) decision can never get a fortune consume;
   *  - an already settled decision with the requested state → no-op replay;
   *  - the operation AFTER the transition must match the step (commit only
   *    `ready` + result id, release only `failed`).
   */
  async prepareSettleWithin(
    tx: FirestoreTransactionLike,
    input: SpendReadingFlowSettleInput,
  ): Promise<{ apply(): void; noop?: true } | null> {
    if (!input || typeof input !== 'object') throw invalidInput();
    const { identityKey, decisionId } = this.checkOperation(input);
    const action = input.action;
    if (action !== 'commit' && action !== 'release' && action !== 'hold') throw invalidInput();
    const nowMs = input.nowMs;
    if (typeof nowMs !== 'number' || !Number.isSafeInteger(nowMs) || nowMs < 0) throw invalidInput();
    const flow = input.readingFlow;
    if (!flow || typeof flow !== 'object' || !flow.operationAfter) throw spendCorrupt();
    // D-211: `bound === null` → fortune-less settlement (transition port); anything else must be a bound credit.
    if (flow.bound !== null && typeof flow.bound !== 'object') throw spendCorrupt();
    const expectedDisposition = action === 'commit' ? 'consume' : action === 'release' ? 'refund' : 'hold';
    if (flow.nowMs !== nowMs || flow.disposition !== expectedDisposition) throw spendCorrupt();
    // D-213 B-1: the hold time (heldAtMs / firstHeldAtMs, start of the 5-day
    // window) comes ONLY from the engine's injected server clock. The caller's
    // nowMs is a consistency check: a deviation beyond the tolerance is refused.
    const holdAtMs = action === 'hold' ? this.now() : null;
    if (holdAtMs !== null && Math.abs(nowMs - holdAtMs) > HOLD_CLOCK_TOLERANCE_MS) throw invalidInput();
    const fortuneFlow = flow.bound !== null;
    await assertNoDeletionBarrier(tx, this.firestore, identityKey);
    let decision: DecisionDoc;
    if (fortuneFlow) {
      decision = await this.readDecision(tx, decisionId, identityKey);
    } else {
      const snap = await tx.get(this.decisionRef(decisionId));
      // No decision and no fortune credit: nothing is settled here (existing path).
      if (!snap.exists) return null;
      decision = parseDecision(snap.data(), decisionId, identityKey);
    }
    const operation = await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
    // D-213 PO-2: the hold path (same transaction as the ledger hold of a fortune credit).
    if (action === 'hold') return this.prepareHoldWithin(tx, decision, operation, flow, holdAtMs as number);
    // D-213: an operation closed by its E-07 fence (controlled refund / ledger return) is never committed.
    if (action === 'commit' && (await tx.get(readingFenceRef(this.firestore, decision.operationDocId))).exists) {
      throw new SpendError('operation_closed');
    }
    if (fortuneFlow) {
      if (!isFortunePackDecision(decision) || decision.ref !== (flow.bound as FortuneBoundLink).linkBindId) throw spendCorrupt();
    } else if (isFortunePackDecision(decision) || !READING_FLOW_SOURCES.has(sourceKeyOf(decision))) {
      // A fortune decision without its bound credit, or a source the reading flow cannot settle.
      throw spendCorrupt();
    }
    const target: DecisionState = action === 'commit' ? 'committed' : 'released';
    if (decision.state === target) return Object.freeze({ apply: () => undefined });
    if (decision.state === 'committed') throw new SpendError('reservation_committed');
    if (decision.state === 'released') throw new SpendError('reservation_released');
    // D-213 P1-2 (PO-5 "delivered → consumption only"): a held decision is
    // committed ONLY by the reading-flow completion carrying its own delivery
    // proof in THIS transaction (see `heldCompletionRecord`); everything else
    // (release, no proof, legacy hold without a durable record) stays held.
    let heldRecord: HeldDurableRecord | null = null;
    if (decision.state === 'held_unknown') {
      if (action !== 'commit') throw new SpendError('reservation_held');
      heldRecord = await this.heldCompletionRecord(tx, decision, operation, flow);
    }
    // The ledger / transition port read the operation in this transaction: it cannot be missing here.
    if (!operation) throw spendCorrupt();
    assertReadingFlowTransition(flow.operationAfter, decision, action, this.kindEvidence);
    if (action === 'commit') {
      // D-211 Görev 2: every foreign binding is re-read at commit (own source skipped).
      await this.revalidateCommit(tx, decision, operation);
    } else if (fortuneFlow) {
      // D-210 release check of the fortune flow (unchanged): the two links.
      await assertNoForeignPaymentBinding(tx, this.firestore, operation, 'fortune_pack', false);
    }
    let settle: { apply(): void };
    if (fortuneFlow) {
      const adapter = this.adapters.get('fortune_pack') as ReadingFlowAdapter | undefined;
      if (!adapter || typeof adapter.prepareReadingFlowSettle !== 'function') throw new SpendError('adapters_not_configured');
      const issued = await adapter.prepareReadingFlowSettle(tx, {
        identityKey, operationId: decision.operationId, readingKind: decision.readingKind,
        decisionId, nowMs, holdRef: decision.ref, action,
      }, flow as ReadingFlowSettleContext & { bound: FortuneBoundLink });
      if (!isIssuedProtectedSettle(issued, adapter)) throw new SpendError('invalid_source');
      settle = issued;
    } else {
      // E-07 result relation (same rule as the ledger's paid settle): a commit
      // needs the stored result of THIS ready transition; a release is refused
      // once a result is stored (a delayed failure never refunds a delivery).
      const stored = (await tx.get(this.firestore.collection(READING_OPERATION_RESULTS_COLLECTION).doc(decision.operationDocId))).data();
      if (action === 'commit') {
        const after = flow.operationAfter;
        if (!stored || stored.ownerUserId !== identityKey || stored.operationId !== decision.operationDocId
          || stored.readingType !== after.readingType || stored.resultId !== after.resultId) {
          throw new SpendError('invalid_state');
        }
      } else if (stored) {
        throw new SpendError('invalid_state');
      }
      settle = await this.sourceSettle(tx, decision, action, nowMs);
    }
    const next: DecisionDoc = { ...decision, state: target, settledAtMs: nowMs };
    let applied = false;
    return Object.freeze({
      apply: (): void => {
        if (applied) throw spendCorrupt();
        applied = true;
        settle.apply();
        tx.set(this.decisionRef(decisionId), { ...next });
        if (heldRecord === null) {
          this.writeEvent(tx, next, action, nowMs);
          return;
        }
        // Held → committed on the delivery proof of this completion.
        tx.set(this.recoveryRef(decisionId), {
          schemaVersion: 1, decisionId, identityKey, resolution: 'consume', previousState: 'held_unknown',
          resolvedAtMs: nowMs, via: 'evidence', evidenceBasis: HELD_COMPLETION_BASIS,
        });
        this.writeEvent(tx, next, 'resolve_consume', nowMs);
        this.writeReview(tx, closeHeldDurableRecord(heldRecord, {
          type: 'evidence', decidedAtMs: nowMs, resolution: 'consume', evidenceBasis: HELD_COMPLETION_BASIS,
        }));
      },
    });
  }

  /**
   * D-213 P1-2 — read phase of the reading-flow COMPLETION of a held decision
   * (PO-5: delivered → consumption only). Allowed only when, in THIS
   * transaction: the source is in scope (energy / fortune_pack); an OPEN
   * durable record exists (a D-213 server hold — a legacy hold without one
   * stays `reservation_held`); no recovery exists; the operation is still
   * `processing` before this transition (the fence was already refused by
   * the caller: `operation_closed`); the transition goes to `ready` with a
   * result id; the stored result matches it (owner / operation / readingType
   * / resultId). Otherwise `reservation_held` / `invalid_state`, nothing written.
   * Never reachable from the user port (its commit of a held decision stays
   * `reservation_held`).
   */
  private async heldCompletionRecord(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    operation: BoundOperation | null,
    flow: ReadingFlowSettleContext,
  ): Promise<HeldDurableRecord> {
    if (heldSourceKindOf(decision) === null) throw new SpendError('reservation_held');
    // Only a D-213 durable record (schemaVersion 2) qualifies; a D-211 design /
    // manual review entry is not a server hold record → stays held.
    const raw = await tx.get(heldReviewRef(this.firestore, decision.decisionId));
    if (!raw.exists || raw.data()?.schemaVersion !== 2) throw new SpendError('reservation_held');
    const record = await readHeldDurableRecordWithin(tx, this.firestore, decision.decisionId);
    if (record === null || record.status !== 'open') throw new SpendError('reservation_held');
    if (record.firstHeldAtMs !== decision.heldAtMs) throw spendCorrupt();
    if ((await tx.get(this.recoveryRef(decision.decisionId))).exists) throw spendCorrupt();
    if (!operation || operation.status !== 'processing') throw new SpendError('invalid_state');
    const after = flow.operationAfter;
    if (after.status !== 'ready' || typeof after.resultId !== 'string' || after.resultId.length === 0) {
      throw new SpendError('invalid_state');
    }
    const stored = (await tx.get(this.firestore.collection(READING_OPERATION_RESULTS_COLLECTION).doc(decision.operationDocId))).data();
    if (!stored || stored.ownerUserId !== decision.identityKey || stored.operationId !== decision.operationDocId
      || stored.readingType !== after.readingType || stored.resultId !== after.resultId) {
      throw new SpendError('invalid_state');
    }
    return record;
  }

  // ---------------------------------------------------------------- internals

  /**
   * D-209 C / D. One transaction:
   *  - a settled decision replays (even after its operation expired);
   *  - held_unknown → evidence reconciliation or `reservation_held`;
   *  - reserved + operation GONE (TTL / deleted) → the decision is parked as
   *    held_unknown (no refund, no consumption) and the call fails with
   *    `operation_gone` AFTER that write committed;
   *  - reserved + operation present → state allow-list (assertSettleState).
   */
  private async settle(input: SpendOperationInput, action: 'commit' | 'release'): Promise<SpendSettleResult> {
    const { identityKey, decisionId } = this.checkOperation(input);
    const target: DecisionState = action === 'commit' ? 'committed' : 'released';
    const outcome = await this.run(async (tx): Promise<{ view: SpendSettleResult; gone: boolean }> => {
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const decision = await this.readDecision(tx, decisionId, identityKey);
      // Re-read the bound operation: changed owner / type → corrupt_state.
      const operation: BoundOperation | null = await readOperationForSettle(tx, this.firestore, decision, this.kindEvidence);
      if (decision.state === target) return { view: settleView(decision, true), gone: false };
      if (decision.state === 'committed') throw new SpendError('reservation_committed');
      if (decision.state === 'released') throw new SpendError('reservation_released');
      // D-210 F4: a fortune credit is consumed only together with the ready
      // transition (reading-flow settlement); never by the user port.
      // D-211: the same for every decision marked `settlement: 'reading_flow'`.
      if (action === 'commit' && (isFortunePackDecision(decision) || decision.settlement === 'reading_flow')) {
        throw new SpendError('settled_by_reading_flow');
      }
      if (decision.state === 'held_unknown') {
        const reconciled = await this.reconcileHeldFromEvidence(tx, decision, operation, action);
        if (reconciled === null) throw new SpendError('reservation_held');
        return { view: settleView(reconciled, false), gone: false };
      }
      const nowMs = this.now();
      if (!operation) {
        // The provider outcome can no longer be read: never refund, never consume.
        const held: DecisionDoc = { ...decision, state: 'held_unknown', heldAtMs: nowMs };
        // D-213: the durable review record is written in the SAME transaction (energy / fortune_pack).
        const review = await this.prepareHeldReview(tx, held, nowMs);
        tx.set(this.decisionRef(decisionId), { ...held });
        this.writeEvent(tx, held, 'hold', nowMs);
        review.apply();
        return { view: settleView(held, false), gone: true };
      }
      assertSettleState(operation, action);
      const source = await this.prepareSourceSettle(tx, decision, operation, action, nowMs);
      const next: DecisionDoc = { ...decision, state: target, settledAtMs: nowMs };
      source.apply();
      tx.set(this.decisionRef(decisionId), { ...next });
      this.writeEvent(tx, next, action, nowMs);
      return { view: settleView(next, false), gone: false };
    });
    if (outcome.gone) throw new SpendError('operation_gone');
    return outcome.view;
  }

  /** Fixed order. Reads only; returns the first available source. */
  private async chooseSource(tx: FirestoreTransactionLike, base: ReserveBase): Promise<Candidate> {
    // 1. First free coffee reading (optional global, identity-free daily cap).
    const cap = this.firstFreeDailyCap === null
      ? null
      : { limit: this.firstFreeDailyCap, dayKey: istanbulDayKey(base.nowMs, this.weekFormatter) };
    const first = await prepareFirstFreeReserve(tx, this.firestore, this.firstFreeEligibility, base, cap);
    if (first) return { kind: 'first_free', ref: first.ref, adapterId: null, weekKey: null, apply: first.apply };

    // 2. Weekly free coffee reading (week key fixed now, from the server clock).
    if (this.weeklyFreeKinds.has(base.readingKind)) {
      const weekKey = istanbulWeekKey(base.nowMs, this.weekFormatter);
      const weekly = await prepareWeeklyFreeReserve(tx, this.firestore, { ...base, weekKey });
      if (weekly) return { kind: 'weekly_free', ref: weekly.ref, adapterId: null, weekKey, apply: weekly.apply };
    }

    // 3. Protected rights of this reading kind, in the configured order.
    for (const adapterId of this.protectedOrder[base.readingKind] ?? []) {
      const adapter = this.adapters.get(adapterId);
      if (!adapter) throw new SpendError('adapters_not_configured');
      if (!adapter.supports(base.readingKind)) continue;
      const hold = await adapter.prepareReserve(tx, base);
      if (hold === null) continue;
      // D-209 B: minted by the module AND for this very adapter object.
      if (!isIssuedProtectedHold(hold, adapter)) throw new SpendError('invalid_source');
      return { kind: 'protected', ref: hold.holdRef, adapterId, weekKey: null, apply: () => hold.apply() };
    }

    // 4. Oracle Energy, amount from the server cost table only.
    const cost = this.costTable.energyCost(base.readingKind);
    if (cost === null || cost === undefined) throw new SpendError('no_spend_source');
    if (typeof cost !== 'number' || !Number.isSafeInteger(cost) || cost < 1) throw new SpendError('not_configured');
    let energy;
    try {
      energy = await this.energyLedger.prepareReserveWithin(tx, {
        identityKey: base.identityKey, operationId: base.operationId, amount: cost,
      });
    } catch (error) {
      if (error instanceof EnergyLedgerError && error.code === 'insufficient_energy') {
        throw new SpendError('insufficient_energy', error);
      }
      throw error;
    }
    // An energy reservation of this operation without a decision cannot be ours.
    if (energy.result.replayed || energy.result.state !== 'reserved') throw spendCorrupt();
    return { kind: 'energy', ref: energy.result.reservationId, adapterId: null, weekKey: null, apply: () => energy.apply() };
  }

  /**
   * Reads only; the settlement of exactly the source recorded on the decision.
   * D-211 Görev 2: every commit (user port, held evidence, operator) re-reads
   * all foreign bindings first; a release never does (it never consumes, so a
   * late gem debit / link can never lock the reserved source).
   */
  private async prepareSourceSettle(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    operation: BoundOperation | null,
    action: 'commit' | 'release',
    nowMs: number,
  ): Promise<{ apply(): void }> {
    if (action === 'commit') await this.revalidateCommit(tx, decision, operation);
    return this.sourceSettle(tx, decision, action, nowMs);
  }

  /**
   * D-211 Görev 2 — commit re-validation: gem debit (re-read operation; null =
   * record gone, not checkable), fortune credit link, reading-entitlement link
   * and Oracle Energy reservation of this reading; the decision's OWN source
   * is skipped. Any foreign binding → corrupt_state, nothing written; the
   * decision stays `reserved` (never parked held), so release stays open.
   */
  private async revalidateCommit(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    operation: BoundOperation | null,
  ): Promise<void> {
    await assertNoForeignBinding(tx, this.firestore, {
      identityKey: decision.identityKey,
      operationId: decision.operationDocId,
      hasGemDebit: operation ? operation.hasGemDebit : null,
    }, { kind: decision.kind, adapterId: decision.adapterId, ref: decision.ref });
  }

  /** Reads only; the source write of the decision (no binding checks). */
  private async sourceSettle(
    tx: FirestoreTransactionLike,
    decision: DecisionDoc,
    action: 'commit' | 'release',
    nowMs: number,
  ): Promise<{ apply(): void }> {
    const { identityKey, decisionId } = decision;
    switch (decision.kind) {
      case 'first_free':
        return prepareFreeRightSettle(tx, firstFreeRef(this.firestore, identityKey), {
          identityKey, decisionId, weekKey: null, action, nowMs,
        });
      case 'weekly_free':
        return prepareFreeRightSettle(tx, weeklyFreeRef(this.firestore, identityKey, decision.weekKey as string), {
          identityKey, decisionId, weekKey: decision.weekKey, action, nowMs,
        });
      case 'protected': {
        const adapter = this.adapters.get(decision.adapterId as ProtectedAdapterId);
        if (!adapter) throw new SpendError('adapters_not_configured');
        const settle = await adapter.prepareSettle(tx, {
          identityKey, operationId: decision.operationId, readingKind: decision.readingKind,
          decisionId, nowMs, holdRef: decision.ref, action,
        });
        if (!isIssuedProtectedSettle(settle, adapter)) throw new SpendError('invalid_source');
        return { apply: () => settle.apply() };
      }
      case 'energy': {
        const energy = await this.energyLedger.prepareSettleWithin(tx, { identityKey, reservationId: decision.ref }, action);
        if (energy.result.replayed) throw spendCorrupt();
        return { apply: () => energy.apply() };
      }
      default:
        throw spendCorrupt();
    }
  }

  private checkOperation(input: SpendOperationInput): { identityKey: string; decisionId: string } {
    const identityKey = requireIdentityKey(input?.identityKey);
    const operationId = requireOperationId(input.operationId);
    return { identityKey, decisionId: decisionIdFor(identityKey, operationId) };
  }

  private async readDecision(tx: FirestoreTransactionLike, decisionId: string, identityKey: string): Promise<DecisionDoc> {
    const snap = await tx.get(this.decisionRef(decisionId));
    if (!snap.exists) throw new SpendError('not_found');
    return parseDecision(snap.data(), decisionId, identityKey);
  }

  private async run<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    try {
      return await runLedgerTransaction(this.firestore, fn);
    } catch (error) {
      throw toSpendFailure(error);
    }
  }

  private now(): number {
    return toEpochMs(this.clock.now());
  }

  private writeEvent(tx: FirestoreTransactionLike, decision: DecisionDoc, action: SpendEventAction, nowMs: number): void {
    tx.set(this.firestore.collection(SPEND_EVENTS).doc(spendEventIdFor(decision.decisionId, action)), {
      schemaVersion: 1, action, identityKey: decision.identityKey, decisionId: decision.decisionId,
      operationId: decision.operationId, readingKind: decision.readingKind, kind: decision.kind, atMs: nowMs,
    });
  }

  private decisionRef(decisionId: string): FirestoreDocRefLike {
    return this.firestore.collection(SPEND_DECISIONS).doc(decisionId);
  }

  private recoveryRef(decisionId: string): FirestoreDocRefLike {
    return this.firestore.collection(SPEND_RECOVERIES).doc(decisionId);
  }
}

function reserveView(decision: DecisionDoc, replayed: boolean): SpendReserveResult {
  return {
    decisionId: decision.decisionId, kind: decision.kind,
    // PO D-208 §5: the first free AND the weekly free reading never require an ad.
    adFree: decision.kind === 'first_free' || decision.kind === 'weekly_free',
    state: decision.state, replayed,
  };
}

function settleView(decision: DecisionDoc, replayed: boolean): SpendSettleResult {
  return { decisionId: decision.decisionId, kind: decision.kind, state: decision.state, replayed };
}

function isFortunePackDecision(decision: DecisionDoc): boolean {
  return decision.kind === 'protected' && decision.adapterId === 'fortune_pack';
}

type FortuneBoundLink = NonNullable<ReadingFlowSettleContext['bound']>;

/**
 * D-211 F4 — sources the fortune-less reading-flow settlement settles
 * (transition port + orchestrator in one transaction). `fortune_pack` goes
 * through the ledger path; `deep_tarot_pass` has no bindable reading operation.
 */
const READING_FLOW_SOURCES: ReadonlySet<string> = new Set([
  'first_free', 'weekly_free', 'energy', 'protected:reading_commerce',
]);

function sourceKeyOf(decision: DecisionDoc): string {
  return decision.kind === 'protected' ? `protected:${decision.adapterId}` : decision.kind;
}

/** D-210 §5 — held evidence derived ONLY from persisted server records (held-evidence.ts). */
function persistedHeldEvidence(firestore: FirestoreLike): HeldEvidenceSource {
  return async (tx, subject) => {
    const derived = await deriveHeldEvidence((ref) => tx.get(ref), firestore, subject);
    return derived.outcome === 'unknown' ? null : { decisionId: subject.decisionId, outcome: derived.outcome };
  };
}

const EVIDENCE_KEYS: ReadonlySet<string> = new Set(['decisionId', 'outcome']);

/** null / undefined → no evidence; anything not exactly `{ decisionId, outcome }` of this decision → corrupt_state. */
function parseHeldEvidence(raw: unknown, decisionId: string): HeldEvidence | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw spendCorrupt();
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw spendCorrupt();
  const keys = Reflect.ownKeys(raw);
  if (keys.length !== EVIDENCE_KEYS.size || keys.some((k) => typeof k !== 'string' || !EVIDENCE_KEYS.has(k))) {
    throw spendCorrupt();
  }
  const value = raw as Record<string, unknown>;
  if (value.decisionId !== decisionId) throw spendCorrupt();
  if (value.outcome !== 'delivered' && value.outcome !== 'not_delivered') throw spendCorrupt();
  return Object.freeze({ decisionId, outcome: value.outcome });
}

/** Frozen closures: the engine instance (and its private held paths) never escapes. */
function userPort(engine: SpendEngine): SpendUserPort {
  return Object.freeze({
    reserve: (auth: SpendAuth, body: unknown) => engine.reserve(auth, body),
    commit: (input: SpendOperationInput) => engine.commit(input),
    release: (input: SpendOperationInput) => engine.release(input),
  });
}

/**
 * Production factory — fails closed. It refuses to build without a durable
 * Firestore, the real energy ledger, a server cost table, the weekly scope
 * and REAL adapters for every protected right. The first-free policy is
 * chosen by NAME only (no ad-hoc function); no held-evidence source.
 *
 * D-209 B (runtime allow-list per adapterId): an adapter is accepted only as
 * a DIRECT instance of the class registered for its adapterId
 * (`registerAdapterClass`, protected-right-adapter.ts). Synthetic adapters
 * are always refused. A non-registered (stand-in) adapter is tolerated only
 * inside the local test runner context; in a production context it is
 * `adapters_not_configured`.
 */
export function createSpendOrchestrator(
  firestore: FirestoreLike | null,
  clock: ServerClock,
  deps: Partial<SpendOrchestratorDeps>,
): SpendUserPort {
  return userPort(productionEngine(firestore, clock, deps, null));
}

/**
 * D-210 F4 — the orchestrator read phase for `settlePaidReading`
 * (`OrchestratorSettlePrepare`), built with the SAME fail-closed rules as the
 * production factory. D-211: settles fortune_pack (ledger path) and
 * first_free / weekly_free / energy / reading_commerce (fortune-less path with
 * the reading layer's `OperationTransitionPort`). Not routed; the reading-flow
 * wiring belongs to the reading layer behind its default-off flag. Frozen
 * function; the engine never escapes.
 */
export function createSpendReadingFlowSettle(
  firestore: FirestoreLike | null,
  clock: ServerClock,
  deps: Partial<SpendOrchestratorDeps>,
): OrchestratorSettlePrepare {
  const engine = productionEngine(firestore, clock, deps, null);
  return Object.freeze((tx: FirestoreTransactionLike, input: SpendReadingFlowSettleInput) => engine.prepareSettleWithin(tx, input));
}

/**
 * D-210 §5 — bounded held-reconciliation worker. Evidence comes only from
 * persisted server records; candidates from the injected source
 * (deterministic, bounded). Allowed in the local test runner, or when the
 * Play QA composition root sets `qaSchedulerBound` on `oracly-api-play-qa`
 * (FIX 26 OIDC scheduler route). Never enabled on production `oracly-api`.
 */
export function createHeldReconcileWorker(
  firestore: FirestoreLike | null,
  clock: ServerClock,
  deps: Partial<SpendOrchestratorDeps> & {
    candidates?: HeldCandidateSource;
    /** Play QA scheduler composition only (FIX 26). */
    qaSchedulerBound?: boolean;
    /** Production scheduler composition only (REL-02B-1). */
    productionSchedulerBound?: boolean;
  },
): HeldReconcileWorker {
  const service = (process.env.K_SERVICE ?? '').trim();
  const qaBound = deps?.qaSchedulerBound === true
    && (service === PLAY_QA_SERVICE || service === IOS_REVIEW_SERVICE);
  const prodBound = deps?.productionSchedulerBound === true
    && service === 'oracly-api';
  if (!spendTestContextActive() && !qaBound && !prodBound) throw new SpendError('test_factory_not_allowed');
  if (!deps || typeof deps.candidates !== 'function') throw new SpendError('not_configured');
  const source = deps.candidates;
  const { candidates: _omit, qaSchedulerBound: _qa, productionSchedulerBound: _prod, ...rest } = deps;
  const engine = productionEngine(firestore, clock, rest, firestore ? persistedHeldEvidence(firestore) : null);
  return Object.freeze({
    runBatch: (input: { limit: number; afterDecisionId?: string | null }) => runHeldReconcileBatch({
      source,
      reconcileOne: (candidate) => engine.reconcileHeldCandidate(candidate),
      limit: input?.limit as number,
      afterDecisionId: input?.afterDecisionId ?? null,
    }),
    syncFromLedger: (input: SpendOperationInput) => engine.syncFromLedger(input),
  });
}

/**
 * D-210 §5 — LOCAL operator port (separate from the user port). Refused
 * outside the local test runner context: no production operator boundary is
 * approved (D-208 §3). Every call needs an issued operator authority.
 * D-213: + `controlledRefundHeld` (PO-5 (b)); its E-07 operation transition
 * comes from the reading layer's `OperationTransitionPort` (`operationTransition`);
 * without it the controlled refund is `not_configured`.
 */
export function createHeldOperatorPort(
  firestore: FirestoreLike | null,
  clock: ServerClock,
  deps: Partial<SpendOrchestratorDeps> & { operationTransition?: OperationTransitionPort },
): HeldOperatorPort {
  if (!spendTestContextActive()) throw new SpendError('test_factory_not_allowed');
  const { operationTransition, ...rest } = deps ?? {};
  const engine = productionEngine(firestore, clock, rest, null, operationTransition ?? null);
  return Object.freeze({
    settleHeld: (authority: unknown, input: HeldOperatorInput) => engine.operatorSettleHeld(authority, input),
    controlledRefundHeld: (authority: unknown, input: ControlledRefundInput) => engine.controlledRefundHeld(authority, input),
  });
}

/** Kind evidence of a production-validated engine: only inside the local test runner context. */
function testContextKindEvidence(deps: Partial<SpendOrchestratorDeps>): OperationKindEvidence | null {
  if (deps.operationKindEvidence === undefined) return null;
  if (!spendTestContextActive()) throw new SpendError('not_configured');
  return checkKindEvidence(deps.operationKindEvidence);
}

function productionEngine(
  firestore: FirestoreLike | null,
  clock: ServerClock,
  deps: Partial<SpendOrchestratorDeps>,
  heldEvidence: HeldEvidenceSource | null,
  transition: OperationTransitionPort | null = null,
): SpendEngine {
  if (!firestore) throw new SpendError('unavailable');
  if (!(deps?.energyLedger instanceof FirestoreEnergyLedger)) throw new SpendError('not_configured');
  if (!deps.costTable) throw new SpendError('not_configured');
  if (!(deps.weeklyFreeKinds instanceof Set)) throw new SpendError('not_configured');
  if ('firstFreeEligibility' in deps || 'heldEvidenceSource' in deps) throw new SpendError('not_configured');
  const eligibility = firstFreePolicyByName(deps.firstFreePolicy);
  const adapters = deps.adapters;
  if (!Array.isArray(adapters)) throw new SpendError('adapters_not_configured');
  const testContext = spendTestContextActive();
  const real = adapters.filter((a) => a && a.synthetic !== true && !(a instanceof SyntheticProtectedRightAdapter)
    && (isRegisteredAdapterInstance(a) || testContext));
  if (real.length !== adapters.length) throw new SpendError('adapters_not_configured');
  const ids = new Set(real.map((a) => a.adapterId));
  if (PROTECTED_ADAPTER_IDS.some((id) => !ids.has(id))) throw new SpendError('adapters_not_configured');
  const kindEvidence = testContextKindEvidence(deps);
  return new SpendEngine(firestore, clock, deps as SpendOrchestratorDeps, eligibility, heldEvidence, kindEvidence, transition);
}

/**
 * Synthetic factory — LOCAL / TEST ONLY, never for production wiring (a static
 * test proves no other src module references it) and, since D-209 B, refused
 * at RUN TIME outside the local test runner context (`test_factory_not_allowed`,
 * before anything else is checked). It accepts ONLY adapters flagged
 * `synthetic: true`, so a real economy adapter can never run behind it. It
 * returns the SAME user port (reserve / commit / release only); held
 * decisions are reachable only through the synthetic evidence source.
 */
export function createSyntheticSpendOrchestrator(
  firestore: FirestoreLike | null,
  clock: ServerClock,
  deps: Partial<SyntheticSpendOrchestratorDeps>,
): SpendUserPort {
  if (!spendTestContextActive()) throw new SpendError('test_factory_not_allowed');
  if (!firestore) throw new SpendError('unavailable');
  if (!deps || !Array.isArray(deps.adapters)) throw new SpendError('adapters_not_configured');
  if (deps.adapters.some((a) => !a || a.synthetic !== true)) throw new SpendError('adapters_not_configured');
  if (deps.firstFreeEligibility !== undefined && deps.firstFreePolicy !== undefined) throw new SpendError('not_configured');
  const eligibility = deps.firstFreeEligibility ?? firstFreePolicyByName(deps.firstFreePolicy);
  return userPort(new SpendEngine(
    firestore, clock, deps as SpendOrchestratorDeps, eligibility, deps.heldEvidenceSource ?? null,
    checkKindEvidence(deps.operationKindEvidence),
  ));
}
