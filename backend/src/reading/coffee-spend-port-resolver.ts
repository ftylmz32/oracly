/**
 * D-222 G2 — local composition rule of the coffee spend SETTLEMENT port
 * (`ProductionCoffeeSpendPort`, production-wiring.ts) for the production
 * entrypoint (src/index.ts).
 *
 * The port is built ONLY when every orchestrator prerequisite exists:
 *  - an APPROVED energy cost table (no production value exists: null today),
 *  - the real protected-right adapters,
 *  - a binding builder (orchestrator read phase + E-07 transition port +
 *    processor gate + held port + K0 admission release on the SAME client).
 * The durable store is checked by `createProductionReadingWiring` itself
 * (`coffee_spend_binding:no_durable_store`, fail-closed).
 * Any missing prerequisite → NO port (the previous wiring, unchanged) and ONE
 * explicit, value-free log event naming the missing prerequisites. Nothing
 * here enables the spend flag: `COFFEE_SPEND_PRODUCTION_ENABLED` stays false.
 * PO FIX 20: a port built from the full assembly also carries `createReserve`
 * (the create-side reserve port); a flag turned on without it still stops at
 * `coffee_spend_orchestrator:not_wired`.
 * The only amount here is the PO-approved pilot coffee cost; no price is decided.
 */
import type { ProductionCoffeeSpendPort } from './production-wiring.js';
import type { FirestoreLike, FirestoreQueryStoreLike } from '../billing/entitlement-repository.js';
import { FirestoreSpendGuard } from '../ai/spend-guard.js';
import { FirestoreEnergyLedger } from '../energy/energy-ledger.js';
import type { ProtectedRightAdapter } from '../energy/orchestrator/protected-right-adapter.js';
import type { FirstFreePolicyName } from '../energy/orchestrator/free-first-reading.js';
import { readDecisionState } from '../energy/orchestrator/held-support.js';
import {
  createHeldReconcileWorker,
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type EnergyCostTable,
  type HeldReconcileWorker,
  type SpendOrchestratorDeps,
} from '../energy/orchestrator/spend-orchestrator.js';
import { firestoreHeldCandidateSource } from '../energy/orchestrator/held-reconcile-worker.js';
import { readSpendDecisionForProcessing } from '../energy/orchestrator/spend-processor-gate.js';
import type { ServerClock } from './clock.js';
import { createCoffeeBudgetAdmission, type CoffeeBudgetAdmission } from './coffee-budget-admission.js';
import { createOperationTransitionPort, FirestoreReadingOperationRepository } from './operation-repository.js';
import { bindPaidReadingSettlement, holdUnknownPaidReading } from './paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from './reading-credit-ledger.js';
import {
  coffeeSpendReserveFromUserPort,
  createCoffeeSpendBinding,
  type CoffeeSpendBinding,
  type CoffeeSpendReservePort,
} from './reading-flow.js';

export type CoffeeSpendPortPrerequisites = Readonly<{
  /** Approved server cost table (structural); null → not approved. */
  costTable: Readonly<{ version: string; energyCost(readingKind: string): number | null }> | null;
  /** True only when the real (registered) protected-right adapters are built. */
  adaptersReady: boolean;
  /** Builds the settlement binding; null → no builder. */
  createBinding: ProductionCoffeeSpendPort['createBinding'] | null;
  /** PO FIX 20 — builds the reserve port with its binding; absent → no reserve. */
  createReserve?: ProductionCoffeeSpendPort['createReserve'] | null;
}>;

export type CoffeeSpendPortMissing = 'cost_table_unapproved' | 'adapters_unavailable' | 'binding_builder_unavailable';

export type CoffeeSpendPortLogEvent = Readonly<{
  event: 'coffee_spend_port_not_bound';
  missing: readonly CoffeeSpendPortMissing[];
}>;

export function resolveCoffeeSpendSettlementPort(
  prerequisites: CoffeeSpendPortPrerequisites,
  log: (event: CoffeeSpendPortLogEvent) => void,
): ProductionCoffeeSpendPort | undefined {
  const missing: CoffeeSpendPortMissing[] = [];
  const table = prerequisites?.costTable ?? null;
  if (!table || typeof table.energyCost !== 'function' || typeof table.version !== 'string' || table.version.length === 0) {
    missing.push('cost_table_unapproved');
  }
  if (prerequisites?.adaptersReady !== true) missing.push('adapters_unavailable');
  const build = prerequisites?.createBinding ?? null;
  if (typeof build !== 'function') missing.push('binding_builder_unavailable');
  if (missing.length > 0 || typeof build !== 'function') {
    log(Object.freeze({ event: 'coffee_spend_port_not_bound' as const, missing: Object.freeze(missing) }));
    return undefined;
  }
  const reserve = prerequisites.createReserve;
  return Object.freeze({ createBinding: build, ...(typeof reserve === 'function' ? { createReserve: reserve } : {}) });
}

// ------------------------------------------------------------------ D-223 production binding builder
//
// Assembles the EXISTING parts (no new economy module) on ONE Firestore client:
//   FirestoreEnergyLedger + the protected-right adapters (INJECTED by the caller: the D-208
//   static guard lets only the composition root src/index.ts import their factory, and it passes it
//   only in the Play QA scope (PO FIX 20) → production has no adapter source → no builder, fail-closed;
//   the engine factory still refuses any non-registered adapter outside the test runner)
//   → createSpendReadingFlowSettle (orchestrator read phase)
//   → bindPaidReadingSettlement (+ E-07 OperationTransitionPort) → held port
//   (readDecisionState + holdUnknownPaidReading) → K0 release (createCoffeeBudgetAdmission).
// MANDATORY K0 admission: no approved cost table, no spend cap (guard) or no K0 ceiling →
// nothing is built (fail-closed). The approved pilot values (PO 09.12.2026) are passed in by the
// composition root; absent inputs keep weekly free OFF and first-free `ineligible`.
// Nothing here turns the spend flag on.

/** PO 09.12.2026 pilot: one coffee reading costs 20 energy; energy pays for nothing else. */
export const APPROVED_PILOT_ENERGY_COST_TABLE: EnergyCostTable = Object.freeze({
  version: 'po-2026-12-09-pilot',
  energyCost: (readingKind: string): number | null => (readingKind === 'coffee' ? 20 : null),
});

export type CoffeeSpendAssemblyInputs = Readonly<{
  /** Approved server cost table; null → not approved (fail-closed). */
  costTable: EnergyCostTable | null;
  /** Named first-free policy; absent → `ineligible` (fail closed). */
  firstFreePolicy?: FirstFreePolicyName;
  /** Weekly free scope: absent / empty → off; {coffee} → one free coffee reading per week. */
  weeklyFreeKinds?: ReadonlySet<string>;
  /** Daily AI spend cap (config.aiDailySpendCapMicros); null → no guard → no K0 (fail-closed). */
  spendCapMicros: number | null;
  /** config.aiSpendKillSwitch. */
  killSwitch: boolean;
  /** K0 ceiling (config.coffeeBudgetAdmissionCeilingMicros); null → no K0 (fail-closed). */
  admissionCeilingMicros: number | null;
  /**
   * Protected-right adapters on the SAME client (and the same fortune credit ledger);
   * null → no adapter source (production today) → no builder (fail-closed).
   */
  protectedAdapters: ((firestore: FirestoreLike, ledger: FirestoreReadingCreditLedger) => readonly ProtectedRightAdapter[]) | null;
}>;

function validCostTable(table: EnergyCostTable | null | undefined): table is EnergyCostTable {
  return !!table && typeof table.energyCost === 'function' && typeof table.version === 'string' && table.version.length > 0;
}

function positiveSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** Static readiness (no client needed): cost table, spend cap and K0 ceiling all present. */
export function coffeeSpendAssemblyReady(inputs: CoffeeSpendAssemblyInputs | null | undefined): boolean {
  return !!inputs && validCostTable(inputs.costTable) &&
    positiveSafeInteger(inputs.spendCapMicros) && positiveSafeInteger(inputs.admissionCeilingMicros) &&
    typeof inputs.killSwitch === 'boolean' && typeof inputs.protectedAdapters === 'function';
}

type AssembledParts = Readonly<{
  deps: Partial<SpendOrchestratorDeps>;
  ledger: FirestoreReadingCreditLedger;
  admission: CoffeeBudgetAdmission;
}>;

function assembleParts(inputs: CoffeeSpendAssemblyInputs, firestore: FirestoreLike, clock: ServerClock): AssembledParts {
  if (!coffeeSpendAssemblyReady(inputs)) throw new Error('coffee_spend_binding:prerequisites_missing');
  if (!firestore || typeof firestore.runTransaction !== 'function') throw new Error('coffee_spend_binding:no_durable_store');
  // Same client for the guard (K0), the ledgers, the adapters and the orchestrator.
  const guard = new FirestoreSpendGuard(firestore, inputs.spendCapMicros as number, inputs.killSwitch, () => clock.now());
  const admission = createCoffeeBudgetAdmission(guard, inputs.admissionCeilingMicros);
  if (!admission.configured) throw new Error('coffee_spend_binding:admission_unconfigured');
  const ledger = new FirestoreReadingCreditLedger(firestore, clock);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(firestore, clock),
    costTable: inputs.costTable as EnergyCostTable,
    weeklyFreeKinds: new Set<string>(inputs.weeklyFreeKinds ?? []),
    ...(inputs.firstFreePolicy ? { firstFreePolicy: inputs.firstFreePolicy } : {}),
    adapters: (inputs.protectedAdapters as NonNullable<CoffeeSpendAssemblyInputs['protectedAdapters']>)(firestore, ledger),
    readingFlowSettlement: true,
  };
  return Object.freeze({ deps, ledger, admission });
}

function bindingFromParts(firestore: FirestoreLike, clock: ServerClock, parts: AssembledParts): CoffeeSpendBinding {
  const transition = createOperationTransitionPort(new FirestoreReadingOperationRepository(firestore));
  // The engine factory validates the deps (real ledger, registered adapters) and throws fail-closed.
  const flowSettle = createSpendReadingFlowSettle(firestore, clock, parts.deps);
  const settle = bindPaidReadingSettlement(firestore, clock, parts.ledger, flowSettle, transition);
  return createCoffeeSpendBinding({
    store: firestore,
    readDecision: readSpendDecisionForProcessing,
    settle,
    readDecisionState,
    holdUnknown: (input) => holdUnknownPaidReading(firestore, clock, parts.ledger, flowSettle, input),
    budgetAdmission: parts.admission,
  });
}

/**
 * D-223 — the settlement binding builder for `ProductionCoffeeSpendPort.createBinding`.
 * null when the static prerequisites (cost table, spend cap, K0 ceiling) are missing.
 */
export function createCoffeeSpendBindingBuilder(
  inputs: CoffeeSpendAssemblyInputs,
): ProductionCoffeeSpendPort['createBinding'] | null {
  if (!coffeeSpendAssemblyReady(inputs)) return null;
  return (firestore: FirestoreLike, clock: ServerClock) => bindingFromParts(firestore, clock, assembleParts(inputs, firestore, clock));
}

/**
 * D-223 — production prerequisites for `resolveCoffeeSpendSettlementPort` (src/index.ts).
 * Missing cost table / cap / K0 ceiling → no builder and no adapters (previous wiring).
 */
export function coffeeSpendPrerequisitesFor(inputs: CoffeeSpendAssemblyInputs): CoffeeSpendPortPrerequisites {
  const createBinding = createCoffeeSpendBindingBuilder(inputs);
  return Object.freeze({
    costTable: validCostTable(inputs?.costTable) ? inputs.costTable : null,
    adaptersReady: createBinding !== null,
    createBinding,
    createReserve: createBinding === null
      ? null
      : (firestore: FirestoreLike, clock: ServerClock) => createCoffeeSpendReservePort(inputs, firestore, clock),
  });
}

/**
 * D-223 — create-side reserve port (orchestrator user port + P1-2 recovery + MANDATORY K0
 * admission), built on the same client and deps as its settlement binding. null when the
 * prerequisites are missing: no admission → no reserve port. Installed by the production
 * wiring only while the coffee spend flag is on (PO FIX 20: Play QA scope).
 */
export function createCoffeeSpendReservePort(
  inputs: CoffeeSpendAssemblyInputs,
  firestore: FirestoreLike,
  clock: ServerClock,
): Readonly<{ reserve: CoffeeSpendReservePort; binding: CoffeeSpendBinding }> | null {
  if (!coffeeSpendAssemblyReady(inputs)) return null;
  const parts = assembleParts(inputs, firestore, clock);
  const binding = bindingFromParts(firestore, clock, parts);
  const reserve = coffeeSpendReserveFromUserPort(createSpendOrchestrator(firestore, clock, parts.deps), binding, parts.admission);
  if (typeof reserve.budgetAdmission?.admit !== 'function') throw new Error('coffee_spend_binding:admission_unconfigured');
  return Object.freeze({ reserve, binding });
}

/**
 * FIX 26 — Play QA held-reconcile worker for the existing OIDC scheduler route.
 * Null when assembly prerequisites are missing. Sets `qaSchedulerBound` so the
 * factory may run on `oracly-api-play-qa` (never on production `oracly-api`).
 */
export function createQaHeldReconcileWorker(
  inputs: CoffeeSpendAssemblyInputs,
  firestore: FirestoreLike,
  clock: ServerClock,
): HeldReconcileWorker | null {
  if (!inputs || !validCostTable(inputs.costTable) || typeof inputs.protectedAdapters !== 'function') return null;
  if (!firestore || typeof firestore.runTransaction !== 'function') return null;
  const ledger = new FirestoreReadingCreditLedger(firestore, clock);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(firestore, clock),
    costTable: inputs.costTable as EnergyCostTable,
    weeklyFreeKinds: new Set<string>(inputs.weeklyFreeKinds ?? []),
    ...(inputs.firstFreePolicy ? { firstFreePolicy: inputs.firstFreePolicy } : {}),
    adapters: inputs.protectedAdapters(firestore, ledger),
    readingFlowSettlement: true,
  };
  const service = (process.env.K_SERVICE ?? '').trim();
  return createHeldReconcileWorker(firestore, clock, {
    ...deps,
    candidates: firestoreHeldCandidateSource(firestore as FirestoreQueryStoreLike),
    qaSchedulerBound: service === 'oracly-api-play-qa' || service === 'oracly-api-ios-review' || service === '',
    productionSchedulerBound: service === 'oracly-api',
  });
}
