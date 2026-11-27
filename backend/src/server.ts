import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import './types.js';
import { AiProxyService } from './ai/service.js';
import type { AppCheckVerifier } from './auth/app-check.js';
import { createAppCheckVerifier } from './auth/app-check.js';
import type { AppConfig } from './config.js';
import { ErrorCode, ProxyError, errorEnvelope } from './errors.js';
import { createRequestId, logSafe } from './logging.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerReadingOperationRoutes } from './routes/reading-operations.js';
import { registerGemAccelerationRoutes } from './routes/gem-acceleration.js';
import { registerRewardedAdRoutes, type RewardedAdRouteOptions } from './routes/rewarded-ads.js';
import { registerReadingFlowRoutes } from './routes/reading-flow-routes.js';
import { registerReadingOperationInputRoutes } from './routes/reading-operation-input-routes.js';
import { registerReadingStagedImageRoutes } from './routes/reading-staged-image-routes.js';
import { registerHealth } from './routes/health.js';
import { registerBillingRoutes } from './routes/billing.js';
import { registerReadingCommerceRoutes } from './routes/reading-commerce.js';
import { registerFortunePackAccessRoute } from './routes/fortune-pack-access.js';
import { registerFortunePackRoutes } from './routes/fortune-pack-billing.js';
import { registerFortunePackRecoveryRoute } from './routes/fortune-pack-recovery.js';
import { registerFortunePackNotificationRoutes } from './routes/fortune-pack-notifications.js';
import { registerPaidReadingOperationRoute } from './routes/paid-reading-operations.js';
import { registerRitualQuotaRoute } from './routes/ritual-quota.js';
import { registerRitualRewardRoutes } from './routes/ritual-reward-ssv.js';
import type { AdMobSsvVerifier } from './ads/admob-ssv.js';
import { ReviewFortuneCredits } from './review/review-fortune-credits.js';
import type { ConsumableVerifier } from './reading/reading-commerce-verify.js';
import { createReadingConsumableVerifier } from './reading/reading-consumable-verifier.js';
import { registerReviewAccessRoutes } from './routes/review-access.js';
import { registerDeepTarotPassRoutes } from './routes/deep-tarot-passes.js';
import type { BillingProviders } from './billing/types.js';
import { createBillingProviders, verifyPurchase } from './billing/verify.js';
import { createPremiumAckOutbox, runPremiumAckSweep } from './billing/premium-play-ack.js';
import { recoverUncommittedPremiumPurchase } from './billing/premium-purchase-recovery.js';
import { bindAiConsentRecords } from './privacy/third-party-consent.js';
import { registerAiConsentRoute } from './routes/ai-consent.js';
import type { EntitlementBindingRepository } from './billing/entitlement-repository.js';
import { createEntitlementRepository } from './billing/entitlement-repository.js';
import {
  createReadingOperationRepository,
  type ReadingOperationRepository,
} from './reading/operation-repository.js';
import type { ReadingOperationInputRepository } from './reading/operation-input-repository.js';
import {
  createReadingStagedImageRepository,
  type ReadingStagedImageRepository,
} from './reading/operation-staged-image-repository.js';
import { ReadingOperationService } from './reading/operation-service.js';
import { ReadingStagedImageService } from './reading/operation-staged-image-service.js';
import {
  createReadingStagedObjectStore,
  type ReadingStagedObjectStore,
} from './reading/staged-object-store.js';
import { systemClock, type ServerClock } from './reading/clock.js';
import { provisionalWaitPolicy, type WaitPolicy } from './reading/wait-policy.js';
import type { GemLedger } from './reading/gem-ledger.js';
import type { FirestoreLike } from './billing/entitlement-repository.js';
import type { ReadingFlow } from './reading/reading-flow.js';
import type { OpenAiFetch } from './types.js';
import type { ReadingTaskScheduler } from './reading/reading-task-scheduler.js';
import type { ReadingResultRepository } from './reading/reading-result-repository.js';
import type { ProviderStageRepository } from './reading/provider-stage-repository.js';
import type { ReadingProcessor } from './reading/reading-processor.js';
import type { SoulmatePortraitStore } from './reading/soulmate-portrait-store.js';
import type { SoulmateEntitlementGuard } from './reading/soulmate-entitlement-guard.js';
import { registerReadingWorkerRoutes } from './routes/reading-worker-routes.js';
import { registerReadingNotificationRoutes } from './routes/reading-notification-routes.js';
import type { ReadingNotificationTokens } from './reading/reading-notifications.js';
import { registerAccountDeletionRoute } from './routes/account-deletion.js';
import { registerAccountDeletionCodeRoutes } from './routes/account-deletion-code.js';
import type { DeletionCodeStore } from './account/deletion-code.js';
import type { FirebaseAuthUserDeleter } from './account/firebase-auth-deleter.js';
import type { AccountDeletionRepository } from './account/account-deletion.js';
import type { SharedWindowStore } from './rate-limit/shared-window-store.js';
import type { ResponseReplayRepository } from './middleware/response-replay-repository.js';
import { registerContentReportRoutes } from './routes/content-reports.js';
import type { ContentReportRepository } from './content-reports/content-report-repository.js';

export type BuildOptions = {
  config: AppConfig;
  fetchImpl?: OpenAiFetch;
  logger?: boolean;
  /** Override App Check verifier (tests). */
  appCheck?: AppCheckVerifier;
  /** Override billing store verifiers (tests). */
  billing?: BillingProviders;
  /** Override the durable entitlement-binding store (tests). */
  entitlementRepository?: EntitlementBindingRepository;
  /** Override the durable reading-operation store (tests). */
  readingOperationRepository?: ReadingOperationRepository;
  /** Durable store for a reading operation's structured input (Soulmate). */
  readingOperationInputRepository?: ReadingOperationInputRepository;
  readingClock?: ServerClock;
  readingWaitPolicy?: WaitPolicy;
  /** Durable gem ledger. Required for acceleration. */
  gemLedger?: GemLedger;
  /** Same store the gem ledger uses. Deep tarot holds live here. */
  gemStore?: FirestoreLike;
  /** Test seam. Production uses the closed consumable verifier. */
  readingCommerceVerifier?: ConsumableVerifier;
  rewardedAds?: Omit<RewardedAdRouteOptions, 'ledger' | 'appCheck' | 'clock'>;
  readingFlow?: ReadingFlow;
  /** Durable Coffee/Palm staged-image metadata store (BATCH 5I). */
  readingStagedImageRepository?: ReadingStagedImageRepository;
  /** Private GCS object store for staged Coffee/Palm images (BATCH 5I). */
  readingStagedObjectStore?: ReadingStagedObjectStore;
  /**
   * Shared staged-image service — used by both the staging route and the
   * AI proxy's retrieval-for-processing path. Built from the two options
   * above when absent (tests may also override this directly).
   */
  readingStagedImages?: ReadingStagedImageService;
  readingTaskScheduler?: ReadingTaskScheduler;
  readingResults?: ReadingResultRepository;
  readingProviderStages?: ProviderStageRepository;
  readingProcessor?: ReadingProcessor;
  aiConsentRecords?: import('./privacy/ai-consent-record.js').AiConsentRecords;
  billingAccountTags?: import('./billing/billing-account-tags.js').BillingAccountTagStore;
  /** SMD1 — private authenticated Soulmate portrait storage. */
  readingSoulmatePortraits?: SoulmatePortraitStore;
  /** Same premium proof the soulmate worker uses, applied to /v1/ai/complete. */
  soulmateEntitlement?: SoulmateEntitlementGuard;
  /** Server-held Deep Tarot passes (Gem → pass migration). */
  deepTarotPasses?: import('./reading/deep-tarot-passes.js').DeepTarotPassLedger;
  /** Durable reviewer-access store; production passes the Firestore one. */
  reviewAccessRepository?: import('./review/review-access-repository.js').ReviewAccessRepository | null;
  /** Durable free-text day counter. Same Firestore as the gem ledger. */
  freeTextQuotaStore?: FirestoreLike;
  /** Coffee, palm, and dream daily allowances. Separate from free text. */
  ritualQuotaStore?: FirestoreLike;
  /** Test seam. Production fetches Google's SSV public keys. */
  ritualRewardVerifier?: AdMobSsvVerifier;
  /** Luna's one free text, then premium. Same Firestore, separate collection. */
  lunaAccessStore?: FirestoreLike;
  /** Bound speech of a delivered reply. Same Firestore, separate collection. */
  speechGrantStore?: FirestoreLike;
  /** Private speech clips. Same object store as staged readings. No public URL. */
  speechObjectStore?: ReadingStagedObjectStore;
  spendGuard?: import('./ai/spend-guard.js').SpendGuard | null;
  readingNotificationTokens?: ReadingNotificationTokens;
  accountDeletionRepository?: AccountDeletionRepository;
  /** v13 — deletion code store and Firebase Auth user deleter (web deletion). */
  accountDeletionCodes?: DeletionCodeStore;
  firebaseAuthUserDeleter?: FirebaseAuthUserDeleter;
  /** Local QA only — production uses DEFAULT_DELETION_WEB_ORIGINS. */
  accountDeletionWebOrigins?: string[];
  sharedWindowStore?: SharedWindowStore;
  responseReplayRepository?: ResponseReplayRepository;
  contentReportRepository?: ContentReportRepository;
  /** Enforced only when paid credits are required. Null keeps the paid route closed. */
  fortuneLedger?: import('./reading/reading-credit-ledger.js').FirestoreReadingCreditLedger | null;
  /** Local QA / tests may inject a fake store verifier. Production omits this. */
  fortunePackVerifier?: import('./billing/fortune-pack-store.js').FortunePackVerifier;
};

export async function buildServer(options: BuildOptions) {
  const { config } = options;
  const appCheck = options.appCheck ?? createAppCheckVerifier(config);
  const app = Fastify({
    logger: options.logger
      ? {
          level: 'info',
          redact: {
            paths: [
              'req.headers.authorization',
              'req.headers.Authorization',
              'req.headers.cookie',
              'req.headers["x-firebase-appcheck"]',
              'req.headers["X-Firebase-AppCheck"]',
              '*.accessToken',
              '*.refreshToken',
              '*.openaiApiKey',
              '*.purchaseToken',
              'req.body.purchaseToken',
              'req.body.code',
            ],
            censor: '[redacted]',
          },
        }
      : false,
    bodyLimit: config.maxBodyBytes,
    // Must cover Soulmate GPT Image latency (~120s app + buffer). Cloud Run
    // request timeout should be >= this value (deploy script uses 180s).
    requestTimeout:
      Math.max(config.openaiTimeoutMs, config.openaiImageTimeoutMs) + 15_000,
    genReqId: createRequestId,
  });

  app.decorateRequest('requestId', '');
  app.decorateRequest('identityKey', '');
  app.decorateRequest('authSubject', '');

  app.addHook('onRequest', async (request, reply) => {
    request.requestId = String(request.id);
    reply.header('x-request-id', request.requestId);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'no-store');
  });

  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
  });

  app.setErrorHandler((error, request, reply) => {
    // Cloud Tasks treats any 2xx as success and will delete the task.
    // Client/parse failures must be 4xx; unknown failures must be 5xx.
    if (error instanceof ProxyError) {
      const status = error.httpStatus >= 400 ? error.httpStatus : 500;
      return reply.code(status).send(errorEnvelope(error.code));
    }
    const code = (error as { code?: string }).code;
    const status = (error as { statusCode?: number }).statusCode;
    if (code === 'FST_ERR_CTP_BODY_TOO_LARGE' || status === 413) {
      return reply.code(413).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    if (
      code === 'FST_ERR_CTP_INVALID_MEDIA_TYPE' ||
      code === 'FST_ERR_CTP_EMPTY_JSON_BODY' ||
      code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      status === 400 ||
      status === 415
    ) {
      return reply.code(status === 415 ? 415 : 400).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    logSafe(request.log, 'error', 'unhandled_error', {
      requestId: request.requestId || String(request.id),
      status: 500,
      errorCode: ErrorCode.internalError,
    });
    return reply.code(500).send(errorEnvelope(ErrorCode.internalError));
  });

  await registerHealth(app, config, appCheck);
  await registerBillingRoutes(
    app,
    config,
    options.billing ?? {},
    options.entitlementRepository,
    options.sharedWindowStore,
    options.billingAccountTags,
  );
  if (options.aiConsentRecords) {
    bindAiConsentRecords(options.aiConsentRecords);
    await registerAiConsentRoute(app, config, options.aiConsentRecords);
  }
  await registerAccountDeletionRoute(app, config, {
    repository: options.accountDeletionRepository,
    appCheck,
  });
  await registerAccountDeletionCodeRoutes(app, config, {
    repository: options.accountDeletionRepository,
    codes: options.accountDeletionCodes,
    authUsers: options.firebaseAuthUserDeleter,
    webOrigins: options.accountDeletionWebOrigins,
    appCheck,
    sharedWindowStore: options.sharedWindowStore,
  });
  await registerDeepTarotPassRoutes(app, config, {
    passes: options.deepTarotPasses,
    appCheck,
    clock: options.readingClock,
    sharedWindowStore: options.sharedWindowStore,
  });
  await registerReviewAccessRoutes(app, config, {
    appCheck,
    repository: options.reviewAccessRepository,
    clock: options.readingClock,
    sharedWindowStore: options.sharedWindowStore,
  });
  const readingClock = options.readingClock ?? systemClock();
  const readingWaitPolicy = options.readingWaitPolicy ?? provisionalWaitPolicy();
  const readingOperationRepository =
    options.readingOperationRepository ?? createReadingOperationRepository(config);
  // Shared by the staging route and the AI proxy's retrieval-for-processing
  // path so both see the same durable state (matters most for tests using
  // in-memory fakes).
  const stagedImages =
    options.readingStagedImages ??
    new ReadingStagedImageService(
      options.readingStagedImageRepository ?? createReadingStagedImageRepository(config),
      options.readingStagedObjectStore ?? createReadingStagedObjectStore(config),
      new ReadingOperationService(readingOperationRepository, readingClock, readingWaitPolicy),
      readingClock,
      config,
    );
  const service = new AiProxyService(config, options.fetchImpl, stagedImages, options.spendGuard);
  await registerAiRoutes(app, config, service, {
    appCheck,
    sharedWindowStore: options.sharedWindowStore,
    responseReplayRepository: options.responseReplayRepository,
    gemLedger: options.gemLedger,
    gemStore: options.gemStore,
    clock: readingClock,
    soulmateEntitlement: options.soulmateEntitlement,
    deepTarotPasses: options.deepTarotPasses,
    freeTextQuotaStore: options.freeTextQuotaStore,
    ritualQuotaStore: options.ritualQuotaStore,
    lunaAccessStore: options.lunaAccessStore,
    speechGrantStore: options.speechGrantStore,
    speechObjectStore: options.speechObjectStore,
  });
  await registerReadingOperationRoutes(app, config, {
    appCheck,
    repository: readingOperationRepository,
    clock: readingClock,
    policy: readingWaitPolicy,
    // Was missing entirely: without this, `POST /v1/reading-operations`
    // never calls `flow.remember()`, so the `readingOperationActive`
    // pointer this same flow's own `/v1/reading-flow/active` route reads
    // back (registerReadingFlowRoutes below, which DOES receive `flow`)
    // is never written — every operation is created successfully but is
    // permanently invisible to recovery. Confirmed live: a real device
    // app-restart mid-`waiting` never found its own just-created,
    // just-staged operation because of this, in every environment,
    // regardless of the client-side resume fix.
    flow: options.readingFlow,
    commerceStore: options.gemStore ?? null,
  });
  await registerReadingCommerceRoutes(app, config, {
    appCheck,
    store: options.gemStore,
    clock: readingClock,
    verifier: options.readingCommerceVerifier ?? createReadingConsumableVerifier(config),
    lookupOperation: async (ownerUserId, operationId) => {
      const record = await readingOperationRepository.getById(operationId);
      if (!record || record.ownerUserId !== ownerUserId) return null;
      return record;
    },
  });
  // Free coffee and palm routes stay open. The paid route uses the ledger
  // only when paid credits are required and Firestore is configured.
  const reviewCredits =
    options.fortuneLedger && options.reviewAccessRepository && options.soulmateEntitlement
      ? new ReviewFortuneCredits(
          options.fortuneLedger,
          options.reviewAccessRepository,
          options.soulmateEntitlement,
          config,
          options.readingClock,
        )
      : null;
  await registerFortunePackAccessRoute(app, config, {
    ledger: options.fortuneLedger ?? null,
    reviewCredits,
  });
  await registerFortunePackRoutes(app, config, {
    ledger: options.fortuneLedger ?? null,
    verifier: options.fortunePackVerifier,
  });
  await registerFortunePackRecoveryRoute(app, config, {
    ledger: options.fortuneLedger ?? null,
    operations: readingOperationRepository,
    results: options.readingResults,
    stages: options.readingProviderStages,
  });
  await registerFortunePackNotificationRoutes(app, config, {
    ledger: options.fortuneLedger ?? null,
    verifier: options.fortunePackVerifier,
    sharedWindowStore: options.sharedWindowStore,
    onPremiumPurchase: async (purchaseToken, productId) => {
      const repository = createEntitlementRepository(config);
      const providers = createBillingProviders(config);
      await recoverUncommittedPremiumPurchase({
        purchaseToken,
        productId: productId ?? null,
        peekOwner: (key) => repository.peekOwner(key),
        tags: options.billingAccountTags ?? null,
        verify: async (product, token) => {
          if (!providers.google) return { status: 'unverified', reason: 'provider_not_configured' };
          return providers.google.verify({
            platform: 'android',
            productId: product,
            purchaseToken: token,
          });
        },
        claim: (key, identity, meta) => repository.claim(key, identity, meta),
        claimWithPlayAck: repository.claimWithPlayAck?.bind(repository),
        sweep: async () => {
          await runPremiumAckSweep({
            outbox: createPremiumAckOutbox(config),
            nowMs: Date.now(),
            reverify: (job) => verifyPurchase({
              platform: 'android',
              productId: job.productId,
              purchaseToken: job.purchaseToken,
            }, providers),
            acknowledge: providers.google?.acknowledge?.bind(providers.google),
          });
        },
        nowMs: Date.now(),
      });
    },
  });
  await registerPaidReadingOperationRoute(app, config, {
    appCheck,
    repository: readingOperationRepository,
    clock: readingClock,
    policy: readingWaitPolicy,
    flow: options.readingFlow,
    paidReadingLedger: options.fortuneLedger ?? null,
    reviewCredits,
  });
  await registerRitualQuotaRoute(app, config, {
    store: options.ritualQuotaStore,
    clock: readingClock,
  });
  await registerRitualRewardRoutes(app, config, {
    store: options.ritualQuotaStore,
    clock: readingClock,
    appCheck,
    verifier: options.ritualRewardVerifier,
  });
  await registerGemAccelerationRoutes(app, config, {
    appCheck,
    ledger: options.gemLedger,
    billingStore: options.gemStore,
    clock: readingClock,
    scheduler: options.readingTaskScheduler,
    operationRepository: readingOperationRepository,
    stagedImageRepository: options.readingStagedImageRepository,
    deepTarotPasses: options.deepTarotPasses,
  });
  await registerRewardedAdRoutes(app, config, { appCheck, ledger: options.gemLedger, clock: readingClock, ...options.rewardedAds });
  await registerReadingFlowRoutes(app, config, {
    appCheck,
    flow: options.readingFlow,
    clock: readingClock,
    stagedImages,
  });
  await registerReadingOperationInputRoutes(app, config, {
    appCheck,
    inputRepository: options.readingOperationInputRepository,
    operationRepository: readingOperationRepository,
    clock: readingClock,
    policy: readingWaitPolicy,
    scheduler: options.readingTaskScheduler,
  });
  await registerReadingStagedImageRoutes(app, config, {
    appCheck,
    stagedImages,
    clock: readingClock,
    policy: readingWaitPolicy,
    scheduler: options.readingTaskScheduler,
  });
  await registerReadingWorkerRoutes(app, config, {
    appCheck,
    processor: options.readingProcessor,
    results: options.readingResults,
    soulmatePortraits: options.readingSoulmatePortraits,
  });
  await registerReadingNotificationRoutes(app, config, {
    appCheck,
    tokens: options.readingNotificationTokens,
  });
  await registerContentReportRoutes(app, config, {
    appCheck,
    repository: options.contentReportRepository,
    readingOperations: readingOperationRepository,
    sharedWindowStore: options.sharedWindowStore,
  });
  return app;
}
