import { loadConfig } from './config.js';
import { loadEnvFile } from './load-env.js';
import { createProductionReadingWiring } from './reading/production-wiring.js';
import {
  APPROVED_PILOT_ENERGY_COST_TABLE,
  coffeeSpendPrerequisitesFor,
  createQaHeldReconcileWorker,
  resolveCoffeeSpendSettlementPort,
} from './reading/coffee-spend-port-resolver.js';
import { createCoffeeSpendProtectedAdapters } from './energy/orchestrator/adapters/index.js';
// D-220 Z3 — real review composition, bound only here (composition root).
import { ReviewAccessRepository, reviewDocId } from './review/review-access-repository.js';
import { bindReviewIdentityDocId } from './account/review-identity-port.js';
import { ReviewAwarePremiumGuard } from './review/review-aware-premium-guard.js';
import { ReviewFortuneCredits } from './review/review-fortune-credits.js';
import { createEnergyStoreNotices, registerEnergyWalletRoutes } from './routes/energy-wallet.js';
import { createEnergyStorePacks } from './routes/energy-wallet-wiring.js';
import { registerQaSchedulerWorkerRoutes } from './routes/qa-scheduler-workers.js';
import {
  IOS_REVIEW_GRANT_EXEMPT_PATHS,
  registerReviewAccessRoutes,
  reviewAccessPolicy,
} from './routes/review-access.js';
import { buildServer } from './server.js';
import { AiProxyService } from './ai/service.js';
import { createClosedSpendGuard, FirestoreSpendGuard } from './ai/spend-guard.js';
import { ReadingProcessor } from './reading/reading-processor.js';
import { wireAiConsent } from './privacy/ai-consent-wiring.js';
import { createBillingAccountTagStore } from './billing/billing-account-tags.js';
import {
  FIRESTORE_GATE_ACCEPTED_LINE,
  assertFirestoreStartupTarget,
  isGateIssuedFirestoreTarget,
  readFirestoreEnvSnapshot,
} from './firestore-target-startup-gate.js';

loadEnvFile();
const firestoreEnv = readFirestoreEnvSnapshot(process.env);
const config = loadConfig();
const firestoreTarget = assertFirestoreStartupTarget({ snapshot: firestoreEnv, config, recheck: readFirestoreEnvSnapshot(process.env) });
// D-198 P2(a): the accepted decision must be the one the gate registered for this process.
if (!isGateIssuedFirestoreTarget(firestoreTarget)) throw new Error('firestore_target:firestore_target_gate_invariant');
console.info(FIRESTORE_GATE_ACCEPTED_LINE);
// D-221 Z2 — the real review identity doc id for the account-deletion sweep (registration only;
// the existing startup gates above are unchanged and run first).
bindReviewIdentityDocId(reviewDocId);
// D-222 G2 — coffee spend settlement port: built only with an approved energy cost table, the real
// adapters and a binding builder; otherwise no port (previous wiring) and one explicit log line.
// D-223 — the binding builder (coffee-spend-port-resolver.ts) requires the approved cost table, the
// spend cap and the K0 admission ceiling. PO 09.12.2026 approved the pilot rules below.
// PO FIX 20 — the real adapter source is passed ONLY in the Play QA scope (or an unlocked local start
// with the flag on); production has no adapter source → no port, flag locked
// (COFFEE_SPEND_PRODUCTION_ENABLED=false) → the previous production wiring, unchanged.
const coffeeSpendQaScope = config.playQaService || config.iosReviewService || config.coffeeSpendOrchestratorEnabled;
const coffeeSpendAssembly = {
  costTable: APPROVED_PILOT_ENERGY_COST_TABLE,
  firstFreePolicy: 'oncePerAccountPilot' as const,
  weeklyFreeKinds: new Set(['coffee']),
  spendCapMicros: config.aiDailySpendCapMicros,
  killSwitch: config.aiSpendKillSwitch,
  admissionCeilingMicros: config.coffeeBudgetAdmissionCeilingMicros,
  protectedAdapters: coffeeSpendQaScope ? createCoffeeSpendProtectedAdapters : null,
};
const coffeeSpendPort = resolveCoffeeSpendSettlementPort(
  coffeeSpendPrerequisitesFor(coffeeSpendAssembly),
  (event) => console.warn(JSON.stringify(event)),
);
const readingWiring = createProductionReadingWiring(config, {
  createReviewAccess: (firestore, wiringConfig) => new ReviewAccessRepository(firestore, reviewAccessPolicy(wiringConfig)),
  createPremiumGuard: (purchaseEntitlement, reviewAccess, wiringConfig, clock) =>
    new ReviewAwarePremiumGuard(purchaseEntitlement, reviewAccess, wiringConfig, clock),
}, coffeeSpendPort);
const spendGuard = config.aiDailySpendCapMicros
  ? readingWiring.firestore
    ? new FirestoreSpendGuard(
        readingWiring.firestore,
        config.aiDailySpendCapMicros,
        config.aiSpendKillSwitch,
        () => readingWiring.clock?.now() ?? new Date(),
      )
    : createClosedSpendGuard()
  : null;
const processorService = new AiProxyService(config, undefined, readingWiring.stagedImages, spendGuard);
const readingProcessor =
  readingWiring.readingFlow && readingWiring.results
    ? new ReadingProcessor(
        readingWiring.repository,
        readingWiring.readingFlow,
        readingWiring.stagedImageRepository,
        readingWiring.stagedImages,
        readingWiring.results,
        processorService,
        readingWiring.clock,
        readingWiring.notifier,
        config.readingWorkerStopAfterStaged,
        readingWiring.providerStages ?? undefined,
        {
          pipelineVersion: 'reading-pipeline-r5',
          interpretationContractVersion: 'coffee-palm-contract-v2',
          promptRulesVersion: 'reading-prompts-r4',
          modelIdentifier: config.openaiModel,
        },
        readingWiring.soulmateInputs,
        readingWiring.soulmatePortraits,
        readingWiring.soulmateEntitlement,
        config.openaiImageModel,
        { config, store: readingWiring.firestore ?? undefined },
      )
    : undefined;
const billingAccountTags = createBillingAccountTagStore(readingWiring.firestore);
// E-07: re-plans a not-yet-due paid reconcile task on the existing queue.
if (readingWiring.fortuneLedger) readingProcessor?.setPaidReconcileScheduler(readingWiring.scheduler);
// G10F-CONSENT-HARDENING — builds the env-aware consent store and installs the
// worker gate on that same store. Null only in production/staging without a
// durable store; buildServer then refuses to start (ai_consent_store_unavailable).
const aiConsentRecords = wireAiConsent(config, readingWiring.firestore, readingProcessor);
// D-222 B2 — review credits, same three conditions as before (formerly built inside buildServer).
const reviewCredits =
  readingWiring.fortuneLedger && readingWiring.reviewAccess && readingWiring.soulmateEntitlement
    ? new ReviewFortuneCredits(
        readingWiring.fortuneLedger,
        readingWiring.reviewAccess,
        readingWiring.soulmateEntitlement,
        config,
        readingWiring.clock,
      )
    : null;
const app = await buildServer({
  aiConsentRecords: aiConsentRecords ?? undefined,
  billingAccountTags,
  config,
  logger: true,
  spendGuard,
  readingOperationRepository: readingWiring.repository,
  readingOperations: readingWiring.operations,
  readingClock: readingWiring.clock,
  readingWaitPolicy: readingWiring.policy,
  gemLedger: readingWiring.gemLedger ?? undefined,
  gemStore: readingWiring.firestore ?? undefined,
  soulmateEntitlement: readingWiring.soulmateEntitlement,
  // D-222 B2 — real reviewer-access routes with the durable store (same arguments as before).
  registerReviewAccess: (routeApp, routeConfig, deps) =>
    registerReviewAccessRoutes(routeApp, routeConfig, {
      appCheck: deps.appCheck,
      repository: readingWiring.reviewAccess,
      clock: deps.clock,
      sharedWindowStore: deps.sharedWindowStore,
    }),
  iosReviewAccessActive: readingWiring.reviewAccess
    ? (identityKey, nowMs) => readingWiring.reviewAccess!.isActive(identityKey, nowMs)
    : undefined,
  // IOS-REL-05B — the grant-exempt paths come from the same constant the routes above register.
  iosReviewGrantExemptPaths: IOS_REVIEW_GRANT_EXEMPT_PATHS,
  reviewCredits,
  // PO FIX 21 — energy balance + rewarded-ad energy (no-op outside the Play QA service).
  // FIX 26 — same Play QA gate: OIDC scheduler routes for existing workers.
  registerEnergyWallet: async (routeApp, routeConfig, deps) => {
    const firestore = readingWiring.firestore ?? null;
    const clock = deps.clock ?? readingWiring.clock;
    await registerEnergyWalletRoutes(routeApp, routeConfig, {
      firestore,
      appCheck: deps.appCheck,
      clock,
      sharedWindowStore: deps.sharedWindowStore,
    });
    const prodRecoveryAllowed =
      routeConfig.appEnv === 'production'
      && (process.env.K_SERVICE ?? '').trim() === 'oracly-api'
      && (routeConfig.firestoreDatabaseId === null || routeConfig.firestoreDatabaseId === '(default)');
    if ((!routeConfig.playQaService && !routeConfig.iosReviewService && !prodRecoveryAllowed) || !clock) return;
    const packs = createEnergyStorePacks(routeConfig, firestore, clock).packs;
    const heldWorker = firestore
      ? createQaHeldReconcileWorker(
          { ...coffeeSpendAssembly, protectedAdapters: createCoffeeSpendProtectedAdapters },
          firestore,
          clock,
        )
      : null;
    await registerQaSchedulerWorkerRoutes(routeApp, routeConfig, {
      firestore,
      packs,
      heldWorker,
    });
  },
  // PO FIX 22 — energy pack refund / cancel notices (null outside the Play QA ledger).
  energyStoreNotices: createEnergyStoreNotices(config, {
    firestore: readingWiring.firestore ?? null,
    clock: readingWiring.clock,
  }),
  deepTarotPasses: readingWiring.deepTarotPasses ?? undefined,
  freeTextQuotaStore: readingWiring.firestore ?? undefined,
  ritualQuotaStore: readingWiring.firestore ?? undefined,
  lunaAccessStore: readingWiring.firestore ?? undefined,
  speechGrantStore: readingWiring.firestore ?? undefined,
  speechObjectStore: readingWiring.stagedObjectStore,
  readingFlow: readingWiring.readingFlow ?? undefined,
  readingOperationInputRepository: readingWiring.inputRepository,
  readingStagedImageRepository: readingWiring.stagedImageRepository,
  readingStagedObjectStore: readingWiring.stagedObjectStore,
  readingStagedImages: readingWiring.stagedImages,
  readingTaskScheduler: readingWiring.scheduler,
  readingResults: readingWiring.results ?? undefined,
  readingProviderStages: readingWiring.providerStages ?? undefined,
  readingProcessor,
  readingNotificationTokens: readingWiring.notificationTokens ?? undefined,
  readingSoulmatePortraits: readingWiring.soulmatePortraits,
  fortuneLedger: readingWiring.fortuneLedger,
  // D-186 — Apple appAccountToken source, independent of the fortune flag (durable only).
  appleAccountTokenStore: readingWiring.firestore ?? undefined,
});

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, 'oracly-ai-proxy shutting down');
  try {
    await app.close();
  } catch (error) {
    app.log.error(error);
  }
  process.exit(0);
}

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

try {
  await app.listen({ host: config.host, port: config.port });
  const locked = config.appEnv === 'production' || config.appEnv === 'staging';
  const trafficReady =
    Boolean(config.openaiApiKey) &&
    (config.authMode === 'jwks' || config.authMode === 'hs256');
  app.log.info(
    {
      env: config.appEnv,
      host: config.host,
      port: config.port,
      authRequired: config.authRequired,
      authMode: config.authMode,
      vision: config.openaiVision,
      model: config.openaiModel,
      openaiConfigured: Boolean(config.openaiApiKey),
      trafficReady: locked ? trafficReady : undefined,
    },
    'oracly-ai-proxy listening',
  );
  if (locked && !trafficReady) {
    app.log.warn(
      {
        authMode: config.authMode,
        openaiConfigured: Boolean(config.openaiApiKey),
      },
      'oracly-ai-proxy not ready — set OPENAI_API_KEY and FIREBASE_PROJECT_ID (or JWKS)',
    );
  }
  if (locked && !config.openaiVision) {
    app.log.warn(
      { vision: false },
      'oracly-ai-proxy vision disabled — coffee_analysis and palm_analysis return image_analysis_unavailable',
    );
  }
  if (locked && !readingWiring.readingFlow) {
    app.log.warn(
      { firestoreConfigured: Boolean(config.firebaseProjectId) },
      'oracly-ai-proxy reading-flow unavailable — claim/complete/fail/active and gem acceleration return 503',
    );
  }
  if (locked && !config.readingStagingBucket) {
    app.log.warn(
      {},
      'oracly-ai-proxy READING_STAGING_BUCKET unset — Coffee/Palm staged-image upload and operation-based retrieval fail closed (no_configuration)',
    );
  }
} catch (error) {
  app.log.error(error);
  process.exit(1);
}
