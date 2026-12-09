/**
 * BATCH 5F — completes the existing ReadingOperation/ReadingFlow/GemLedger
 * wiring for the real server entrypoint.
 *
 * Before this file, `backend/src/index.ts` called `buildServer({ config })`
 * without `readingFlow` or `gemLedger`. `registerReadingOperationRoutes`
 * already falls back to real defaults when those options are absent, but
 * `registerReadingFlowRoutes` and `registerGemAccelerationRoutes` do not —
 * every claim/complete/fail/active/acceleration route unconditionally
 * returned 503 in production. This is not a new system: it constructs the
 * same already-tested classes (`ReadingOperationService`, `GemLedger`,
 * `ReadingFlow`) the exact way `backend/tests/reading-flow.test.ts` does,
 * just wired to the real Firestore client instead of a test fake.
 */
import type { AppConfig } from '../config.js';
import { durableFirestoreFor } from '../firestore-client-factory.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { systemClock, type ServerClock } from './clock.js';
import { DeepTarotPassLedger } from './deep-tarot-passes.js';
import { provisionalGemCostPolicy } from './gem-cost-policy.js';
import { GemLedger } from './gem-ledger.js';
import { ReadingEntitlementLedger } from './reading-entitlement-ledger.js';
import {
  createReadingOperationInputRepository,
  type ReadingOperationInputRepository,
} from './operation-input-repository.js';
import { ReadingOperationInputService } from './operation-input-service.js';
import {
  FailClosedSoulmatePortraitStore,
  GcsSoulmatePortraitStore,
  type SoulmatePortraitStore,
} from './soulmate-portrait-store.js';
import {
  createSoulmateEntitlementGuard,
  type SoulmateEntitlementGuard,
} from './soulmate-entitlement-guard.js';
import {
  createReadingOperationRepository,
  type ReadingOperationRepository,
} from './operation-repository.js';
import { ReadingOperationService } from './operation-service.js';
import {
  createReadingCreditGate,
  FirestoreReadingCreditLedger,
} from './reading-credit-ledger.js';
import {
  createReadingStagedImageRepository,
  type ReadingStagedImageRepository,
} from './operation-staged-image-repository.js';
import { ReadingStagedImageService } from './operation-staged-image-service.js';
import { ReadingFlow, type CoffeeSpendBinding, type CoffeeSpendReservePort } from './reading-flow.js';
import { ReadingResultRepository } from './reading-result-repository.js';
import { createReadingTaskScheduler, type ReadingTaskScheduler } from './reading-task-scheduler.js';
import {
  FirebaseReadingCompletionNotifier,
  ReadingNotificationTokens,
} from './reading-notifications.js';
import type { ReadingCompletionNotifier } from './reading-processor.js';
import { FirestoreProviderStageRepository, type ProviderStageRepository } from './provider-stage-repository.js';
import {
  createReadingStagedObjectStore,
  type ReadingStagedObjectStore,
} from './staged-object-store.js';
import {
  provisionalWaitPolicy,
  SOULMATE_NO_COMMERCIAL_WAIT_MS,
  type WaitPolicy,
} from './wait-policy.js';

/**
 * D-220 Z3 — review composition port (PO D-220 §2). The real implementations
 * (review access repository + policy, review-aware Premium guard) are bound
 * ONLY in the composition root (src/index.ts); this module no longer imports
 * them. The port is REQUIRED: a missing or malformed port throws before any
 * wiring is built (fail-closed). There is no default and no test stub here.
 * Construction order and arguments are exactly the previous ones.
 */
export type ProductionReviewPort<R> = {
  /** Called only when the durable Firestore client exists (as before). */
  createReviewAccess(firestore: FirestoreLike, config: AppConfig): R;
  /** Purchase binding OR server-held review grant — every Premium gate. */
  createPremiumGuard(
    purchaseEntitlement: SoulmateEntitlementGuard,
    reviewAccess: R | null,
    config: AppConfig,
    clock: ServerClock,
  ): SoulmateEntitlementGuard;
};

function assertProductionReviewPort<R>(review: ProductionReviewPort<R> | undefined): asserts review is ProductionReviewPort<R> {
  if (
    review == null ||
    typeof review.createReviewAccess !== 'function' ||
    typeof review.createPremiumGuard !== 'function'
  ) {
    throw new Error('production_wiring:review_port_missing');
  }
}

/**
 * D-221 G2 — coffee spend SETTLEMENT binding port (processor gate + settle +
 * held state of already-accepted decisions). Independent of the coffee spend
 * flag: the flag only gates NEW reservations (the reserve port, installed only
 * while the flag is on — PO FIX 20, Play QA scope). When the port is given,
 * the binding is installed on the reading flow whatever the flag says, so a
 * flag turned off never strands reserved / held_unknown / processing decisions
 * (they keep settling through the existing orchestrator paths). No port →
 * exactly the previous wiring. A given port without a durable store or with a
 * malformed result throws (fail-closed: never a silent legacy fallback).
 */
export type ProductionCoffeeSpendPort = {
  /** Must build the binding on the SAME Firestore client as the reading flow. */
  createBinding(firestore: FirestoreLike, clock: ServerClock): CoffeeSpendBinding;
  /** PO FIX 20 — reserve port + its binding on the same parts; required while the flag is on. */
  createReserve?(
    firestore: FirestoreLike,
    clock: ServerClock,
  ): Readonly<{ reserve: CoffeeSpendReservePort; binding: CoffeeSpendBinding }> | null;
};

function coffeeSpendReserveParts(
  port: ProductionCoffeeSpendPort,
  firestore: FirestoreLike | null,
  clock: ServerClock,
): Readonly<{ reserve: CoffeeSpendReservePort; binding: CoffeeSpendBinding }> {
  if (!firestore) throw new Error('coffee_spend_binding:no_durable_store');
  const parts = port.createReserve?.(firestore, clock) ?? null;
  // Mandatory K0 admission: a reserve port without it is never installed.
  if (!parts || typeof parts.reserve?.reserve !== 'function' || typeof parts.reserve.budgetAdmission?.admit !== 'function') {
    throw new Error('coffee_spend_binding:port_invalid');
  }
  return parts;
}

function installCoffeeSpendBinding(
  port: ProductionCoffeeSpendPort | undefined,
  firestore: FirestoreLike | null,
  readingFlow: ReadingFlow | null,
  clock: ServerClock,
): void {
  if (port === undefined) return;
  if (port === null || typeof port !== 'object' || typeof port.createBinding !== 'function') {
    throw new Error('coffee_spend_binding:port_invalid');
  }
  if (!firestore || !readingFlow) throw new Error('coffee_spend_binding:no_durable_store');
  // setCoffeeSpendBinding validates the shape (throws on a malformed binding).
  readingFlow.setCoffeeSpendBinding(port.createBinding(firestore, clock));
}

export type ProductionReadingWiring<R = unknown> = {
  clock: ServerClock;
  policy: WaitPolicy;
  repository: ReadingOperationRepository;
  operations: ReadingOperationService;
  firestore: FirestoreLike | null;
  gemLedger: GemLedger | null;
  readingFlow: ReadingFlow | null;
  inputRepository: ReadingOperationInputRepository;
  stagedImageRepository: ReadingStagedImageRepository;
  stagedObjectStore: ReadingStagedObjectStore;
  stagedImages: ReadingStagedImageService;
  results: ReadingResultRepository | null;
  scheduler: ReadingTaskScheduler;
  notificationTokens: ReadingNotificationTokens | null;
  notifier: ReadingCompletionNotifier;
  providerStages: ProviderStageRepository | null;
  soulmateInputs: ReadingOperationInputService;
  soulmatePortraits: SoulmatePortraitStore;
  /** Purchase binding OR server-held review grant — every Premium gate. */
  soulmateEntitlement: SoulmateEntitlementGuard;
  /** Durable reviewer-access store (null → review access stays closed). */
  reviewAccess: R | null;
  /** Deep Tarot passes (null → non-members are refused; never opened). */
  deepTarotPasses: DeepTarotPassLedger | null;
  /** Present only when paid credits are required and Firestore exists. */
  fortuneLedger: FirestoreReadingCreditLedger | null;
};

/** Fails closed (null) exactly like createReadingOperationRepository — never
 * an in-process fake pretending to be durable. WP3: the client comes from the
 * central factory (gate-issued target only). */
function firestoreClient(config: AppConfig): FirestoreLike | null {
  if (!config.firebaseProjectId || !config.entitlementDurableRequired) {
    return null;
  }
  try {
    return durableFirestoreFor(config);
  } catch {
    return null;
  }
}

/**
 * Builds the same real objects the reading-flow/gem-acceleration routes
 * need, for the production entrypoint to pass into buildServer(). Returns
 * null pieces (never a fake) when Firestore truly is not configured —
 * routes then keep their existing fail-closed 503 behavior, unchanged.
 */
export function createProductionReadingWiring<R>(
  config: AppConfig,
  review: ProductionReviewPort<R>,
  /** D-221 G2 — optional settlement binding (see ProductionCoffeeSpendPort). */
  coffeeSpend?: ProductionCoffeeSpendPort,
): ProductionReadingWiring<R> {
  // D-220 Z3 — the review port is required; nothing is built without it.
  assertProductionReviewPort(review);
  // PO FIX 20 — the config lock keeps the coffee spend flag off in production /
  // staging / Cloud Run except the Play QA service (COFFEE_SPEND_PRODUCTION_ENABLED
  // stays false). A flag that is on needs the create-side reserve port; without it
  // the start is refused instead of silently running the legacy flow.
  const spendOn = config.coffeeSpendOrchestratorEnabled === true;
  if (spendOn && typeof coffeeSpend?.createReserve !== 'function') {
    throw new Error('coffee_spend_orchestrator:not_wired');
  }
  const clock = systemClock();
  // BATCH 5G: Soulmate has no commercial wait in the live product today —
  // see SOULMATE_NO_COMMERCIAL_WAIT_MS. Coffee/Palm keep their real
  // provisional durations untouched.
  //
  // `config.readingWaitOverrideMs` is a development-only escape hatch
  // (hard-locked to null in production/staging by config.ts itself, same
  // rule as devAuthBypass/appCheckBypass) for live end-to-end testing of
  // the create -> stage -> wait -> resume/claim -> execute pipeline
  // without a real multi-hour wait. It never touches Soulmate's own
  // already-near-zero wait, and it is not a commercial value change.
  const waitOverride = config.readingWaitOverrideMs;
  const policy = provisionalWaitPolicy({
    soulmate: SOULMATE_NO_COMMERCIAL_WAIT_MS,
    ...(waitOverride != null
      ? { coffee: waitOverride, palm: waitOverride }
      : {}),
  });
  const repository = createReadingOperationRepository(config);
  const firestore = firestoreClient(config);
  const readingCredits = createReadingCreditGate(
    config.paidReadingCreditsRequired,
    firestore,
    clock,
  );
  const fortuneLedger = readingCredits instanceof FirestoreReadingCreditLedger
    ? readingCredits
    : null;
  const spend = spendOn ? coffeeSpendReserveParts(coffeeSpend!, firestore, clock) : null;
  const operations = new ReadingOperationService(repository, clock, policy, undefined, undefined, spend?.reserve ?? null);
  const inputRepository = createReadingOperationInputRepository(config);
  const stagedImageRepository = createReadingStagedImageRepository(config);
  const stagedObjectStore = createReadingStagedObjectStore(config);
  const stagedImages = new ReadingStagedImageService(
    stagedImageRepository,
    stagedObjectStore,
    operations,
    clock,
    config,
    (event) => console.error(JSON.stringify(event)),
  );
  const gemLedger = firestore
    ? new GemLedger(firestore, clock, provisionalGemCostPolicy())
    : null;
  const readingEntitlements = firestore ? new ReadingEntitlementLedger(firestore) : null;
  const readingFlow = firestore
    ? new ReadingFlow(firestore, clock, operations, gemLedger, readingEntitlements, fortuneLedger)
    : null;
  // D-221 G2 — settlement of already-accepted decisions, independent of the flag.
  // Flag on: the binding built with the reserve port (same parts) is the one installed.
  if (spend) readingFlow!.setCoffeeSpendBinding(spend.binding);
  else installCoffeeSpendBinding(coffeeSpend, firestore, readingFlow, clock);
  const results = firestore ? new ReadingResultRepository(firestore) : null;
  const providerStages = firestore ? new FirestoreProviderStageRepository(firestore) : null;
  // A paid Coffee V3 operation (credit bound in the ledger) is processed by
  // this release's worker, which settles fortune credits (see scheduler).
  const scheduler = createReadingTaskScheduler(
    config,
    fortuneLedger
      ? async (operationId) => (await fortuneLedger.inspectByOperation(operationId)) != null
      : undefined,
  );
  const notificationTokens = firestore ? new ReadingNotificationTokens(firestore) : null;
  const notifier = notificationTokens
    ? new FirebaseReadingCompletionNotifier(config, notificationTokens)
    : { async notifyCompleted() {} };
  const soulmateInputs = new ReadingOperationInputService(inputRepository, operations, clock);
  // SMD1 — same bucket Coffee/Palm staged images already use
  // (`config.readingStagingBucket`), a distinct object-path prefix. No
  // new bucket, no infra change.
  const soulmatePortraits: SoulmatePortraitStore = firestore
    ? new GcsSoulmatePortraitStore(stagedObjectStore, firestore)
    : new FailClosedSoulmatePortraitStore();
  const purchaseEntitlement = createSoulmateEntitlementGuard(
    config,
    () => durableFirestoreFor(config),
  );
  const reviewAccess = firestore
    ? review.createReviewAccess(firestore, config)
    : null;
  const deepTarotPasses = firestore ? new DeepTarotPassLedger(firestore) : null;
  const soulmateEntitlement = review.createPremiumGuard(
    purchaseEntitlement,
    reviewAccess,
    config,
    clock,
  );
  return {
    clock,
    policy,
    repository,
    operations,
    firestore,
    gemLedger,
    readingFlow,
    inputRepository,
    stagedImageRepository,
    stagedObjectStore,
    stagedImages,
    results,
    scheduler,
    notificationTokens,
    notifier,
    providerStages,
    soulmateInputs,
    soulmatePortraits,
    soulmateEntitlement,
    reviewAccess,
    deepTarotPasses,
    fortuneLedger,
  };
}
