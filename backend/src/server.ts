import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import './types.js';
import { AiProxyService } from './ai/service.js';
import type { AppCheckVerifier } from './auth/app-check.js';
import { createAppCheckVerifier } from './auth/app-check.js';
import { isAppleReviewIdentityAllowed } from './auth/apple-review-allowlist.js';
import { createAuthenticationService } from './auth/create-auth.js';
import { requireAuth } from './middleware/auth.js';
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
import { premiumTerminalReflect, registerBillingRoutes } from './routes/billing.js';
import { reflectPremiumStatus } from './billing/premium-status-reflect.js';
import { registerReadingCommerceRoutes } from './routes/reading-commerce.js';
import { registerFortunePackAccessRoute } from './routes/fortune-pack-access.js';
import { registerFortunePackRoutes } from './routes/fortune-pack-billing.js';
import { registerFortunePackRecoveryRoute } from './routes/fortune-pack-recovery.js';
import {
  registerFortunePackNotificationRoutes,
  type FortuneNotificationRouteOptions,
} from './routes/fortune-pack-notifications.js';
import { registerPaidReadingOperationRoute } from './routes/paid-reading-operations.js';
import { registerRitualQuotaRoute } from './routes/ritual-quota.js';
import { registerRitualRewardRoutes } from './routes/ritual-reward-ssv.js';
import type { AdMobSsvVerifier } from './ads/admob-ssv.js';
import type { ConsumableVerifier } from './reading/reading-commerce-verify.js';
import { createReadingConsumableVerifier } from './reading/reading-consumable-verifier.js';
import { registerDeepTarotPassRoutes } from './routes/deep-tarot-passes.js';
import type { BillingProviders } from './billing/types.js';
import { createBillingProviders, verifyPurchase } from './billing/verify.js';
import { createPremiumAckOutbox, runPremiumAckSweep } from './billing/premium-play-ack.js';
import { createPremiumAckTaskScheduler } from './billing/premium-ack-wake.js';
import {
  PremiumRecoveryRetryableError,
  recoverUncommittedPremiumPurchase,
} from './billing/premium-purchase-recovery.js';
import {
  AI_CONSENT_STORE_UNAVAILABLE,
  AI_CONSENT_WORKER_GATE_MISSING,
  AiConsentStartupError,
  bindAiConsentToServer,
} from './privacy/third-party-consent.js';
import { isDurableAiConsentStore } from './privacy/ai-consent-record.js';
import { isLockedAppEnv } from './ai/narrative-tarot-model.js';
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
import { systemClock, toEpochMs, type ServerClock } from './reading/clock.js';
import { provisionalWaitPolicy, type WaitPolicy } from './reading/wait-policy.js';
import type { GemLedger } from './reading/gem-ledger.js';
import type { FirestoreLike } from './billing/entitlement-repository.js';
import { FirestoreReadingCreditLedger } from './reading/reading-credit-ledger.js';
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
import { createOwnerReconcileSweep } from './billing/fortune-reconcile-sweep.js';
import type { FastifyInstance } from 'fastify';

/** D-222 B2 — startup configuration error: the review route registrar is missing. */
export const SERVER_REVIEW_ROUTES_MISSING = 'server:review_routes_missing';
/** IOS-REL-05B — startup configuration error: iOS review service without grant-exempt paths. */
export const SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING = 'server:ios_review_exempt_paths_missing';
/** IOS-REL-05B — startup configuration error: a grant-exempt path is not an exact `/v1/` path. */
export const SERVER_IOS_REVIEW_EXEMPT_PATHS_INVALID = 'server:ios_review_exempt_paths_invalid';

/**
 * IOS-REL-05B — validates and snapshots the grant-exempt paths (fail closed, startup only).
 * Returns a private copy, so a later change of the caller's set cannot widen the exemption.
 * Returns null when the option is absent and no iOS review gate is installed.
 */
function resolveIosReviewGrantExemptPaths(
  config: AppConfig,
  paths: ReadonlySet<string> | undefined,
): { ok: true; paths: ReadonlySet<string> | null } | { ok: false; code: string } {
  if (paths !== undefined && paths !== null) {
    if (typeof (paths as { has?: unknown }).has !== 'function' || typeof paths[Symbol.iterator] !== 'function') {
      return { ok: false, code: SERVER_IOS_REVIEW_EXEMPT_PATHS_INVALID };
    }
    const snapshot = new Set<string>();
    for (const p of paths) {
      if (typeof p !== 'string' || !p.startsWith('/v1/') || p.includes('?') || p.includes('#')) {
        return { ok: false, code: SERVER_IOS_REVIEW_EXEMPT_PATHS_INVALID };
      }
      snapshot.add(p);
    }
    if (config.iosReviewService && snapshot.size === 0) {
      return { ok: false, code: SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING };
    }
    return { ok: true, paths: snapshot };
  }
  if (config.iosReviewService) return { ok: false, code: SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING };
  return { ok: true, paths: null };
}

/**
 * D-222 B2 — registers the reviewer-access routes. The composition root (index.ts)
 * binds the real registration and its durable store; buildServer only calls it, at
 * the same point in the route order as before, with the server's own dependencies.
 */
export type ReviewAccessRouteRegistrar = (
  app: FastifyInstance,
  config: AppConfig,
  deps: {
    appCheck: AppCheckVerifier;
    clock?: ServerClock;
    sharedWindowStore?: SharedWindowStore;
  },
) => Promise<void>;

/** PO FIX 21 — same registrar shape; bound to `routes/energy-wallet.ts` by the composition root. */
export type EnergyWalletRouteRegistrar = ReviewAccessRouteRegistrar;

/** D-222 B2 — review credit source, typed by the routes that consume it (no review import here). */
export type ReviewCreditsOption = NonNullable<Parameters<typeof registerFortunePackAccessRoute>[2]>['reviewCredits'];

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
  /** Production-wired reading operation service (carries coffeeSpend reserve port when enabled). */
  readingOperations?: ReadingOperationService;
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
  /**
   * D-222 B2 — REQUIRED reviewer-access route registrar (composition root binds the
   * real one). Missing / not a function → buildServer throws `server:review_routes_missing`.
   */
  registerReviewAccess: ReviewAccessRouteRegistrar;
  /** PO FIX 21 — optional energy wallet registrar (composition root; Play QA only). */
  registerEnergyWallet?: EnergyWalletRouteRegistrar;
  /** PO FIX 22 — energy pack store notices (composition root; Play QA only). */
  energyStoreNotices?: FortuneNotificationRouteOptions['energyNotice'];
  /** D-222 B2 — review credits built by the composition root; omitted → null (no review credit). */
  reviewCredits?: ReviewCreditsOption;
  /** IOS-REL-02A — fail-closed review-grant verifier for `oracly-api-ios-review` (no review import here). */
  iosReviewAccessActive?: (identityKey: string, nowMs: number) => Promise<boolean>;
  /**
   * IOS-REL-05B — exact request paths (no query) that the `iosReviewService` gate lets an
   * authenticated, UID-allowlisted caller reach WITHOUT an active grant. Bound only by the
   * composition root (the grant routes' own constant); plain set type, no review import here.
   * Required and non-empty when `config.iosReviewService` is true, else buildServer throws
   * `server:ios_review_exempt_paths_missing`. Every element must start with `/v1/` and hold no
   * `?` / `#`, else buildServer throws `server:ios_review_exempt_paths_invalid`.
   */
  iosReviewGrantExemptPaths?: ReadonlySet<string>;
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
  /**
   * D-186 — durable store for the Apple appAccountToken, independent of the
   * fortune pack flag. Same readingCreditAccountTags document (and UUID) as
   * fortune packs. Omitted → no token source; iOS Premium fails closed.
   */
  appleAccountTokenStore?: FirestoreLike;
  /** Local QA / tests may inject a fake store verifier. Production omits this. */
  fortunePackVerifier?: import('./billing/fortune-pack-store.js').FortunePackVerifier;
  /**
   * G10F-2 — tests only: replaces the scheduler of the 5 min Premium ack
   * sweep timer. A scheduler here decides whether ticks ever run, so the
   * guarantee is that the production bootstrap (index.ts) never passes it
   * (asserted in premium-ack-timer-gate.test.ts); there the Node timer is used.
   */
  premiumAckTimer?: import('./routes/billing.js').PremiumAckTimerScheduler;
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

  // G10F-CONSENT-HARDENING (F1/F2) — a locked environment (production /
  // staging, independent of NODE_ENV) never starts without a durable consent
  // store, and its worker never runs without the consent gate. Startup
  // configuration error only: one fixed code, no value, no user data.
  const consentLocked = isLockedAppEnv(config);
  if (consentLocked) {
    const startupProblem = !isDurableAiConsentStore(options.aiConsentRecords)
      ? AI_CONSENT_STORE_UNAVAILABLE
      : options.readingProcessor &&
          !(typeof options.readingProcessor.hasConsentGate === 'function' &&
            options.readingProcessor.hasConsentGate())
        ? AI_CONSENT_WORKER_GATE_MISSING
        : null;
    if (startupProblem) {
      logSafe(app.log, 'error', startupProblem, {
        requestId: 'startup',
        operation: 'ai_consent_startup',
        severity: 'ERROR',
        errorCode: startupProblem,
      });
      throw new AiConsentStartupError(startupProblem);
    }
  }
  // D-222 B2 — the review route registrar is mandatory (every environment). Checked
  // after the existing startup gates above and before any route or binding: no
  // server starts without it. One fixed code, no value.
  if (typeof options.registerReviewAccess !== 'function') {
    logSafe(app.log, 'error', SERVER_REVIEW_ROUTES_MISSING, {
      requestId: 'startup',
      operation: 'server_startup',
      severity: 'ERROR',
      errorCode: SERVER_REVIEW_ROUTES_MISSING,
    });
    throw new Error(SERVER_REVIEW_ROUTES_MISSING);
  }
  // IOS-REL-05B — fail-closed choice: THROW at startup (same style as the check above).
  // `config.iosReviewService` with a missing / empty exempt-path set, or any set element that
  // is not an exact `/v1/` path (no `?`, no `#`), stops the server before any route or binding.
  // A silent "nothing exempt" fallback is NOT used: it would hide a wiring error behind 403s.
  const exemptResolution = resolveIosReviewGrantExemptPaths(config, options.iosReviewGrantExemptPaths);
  if (!exemptResolution.ok) {
    logSafe(app.log, 'error', exemptResolution.code, {
      requestId: 'startup',
      operation: 'server_startup',
      severity: 'ERROR',
      errorCode: exemptResolution.code,
    });
    throw new Error(exemptResolution.code);
  }
  const iosReviewGrantExemptPaths: ReadonlySet<string> = exemptResolution.paths ?? new Set<string>();
  // Per-instance binding (no module global): set once, before any route.
  bindAiConsentToServer(app, {
    records: options.aiConsentRecords ?? null,
    locked: consentLocked,
  });

  app.decorateRequest('requestId', '');
  app.decorateRequest('identityKey', '');
  app.decorateRequest('authSubject', '');
  app.decorateRequest('signInProvider', '');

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

  if (config.iosReviewService) {
    const reviewGateAuth = requireAuth(createAuthenticationService(config));
    const reviewGateClock = options.readingClock ?? systemClock();
    app.addHook('preHandler', async (request, reply) => {
      const path = request.url.split('?', 1)[0] ?? '';
      if (
        path === '/health'
        || path.startsWith('/internal/')
        || path.startsWith('/v1/internal/')
        // IOS-REL-06A — App Store Server Notifications V2 (route: routes/fortune-pack-notifications.ts).
        // Exact match only; the route authenticates by Apple JWS, not Firebase. Google RTDN is not exempt.
        || path === '/v1/billing/fortune-packs/notifications/apple'
      ) {
        return;
      }
      // Fail-closed: Apple Review environment requires a non-empty server UID allowlist.
      if (config.appleReviewAllowedIdentityKeys.size === 0) {
        return reply.code(403).send(errorEnvelope(ErrorCode.forbidden));
      }
      await reviewGateAuth(request, reply);
      if (reply.sent) return;
      const identityKey = request.identityKey?.trim() ?? '';
      if (!identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      // Verified Firebase UID must be in server-side APPLE_REVIEW_ALLOWED_UIDS (never client-controlled).
      if (!isAppleReviewIdentityAllowed(identityKey, config.appleReviewAllowedIdentityKeys)) {
        return reply.code(403).send(errorEnvelope(ErrorCode.forbidden));
      }
      // Allowlisted Apple reviewer may activate or inspect their Review Access grant.
      // IOS-REL-05B — exact-path match against the startup-validated snapshot bound by the
      // composition root. Reached only AFTER auth and the UID allowlist above; it skips only
      // the grant step below. Route-level auth / App Check / rate limits still run.
      if (iosReviewGrantExemptPaths.has(path)) {
        return;
      }
      // All other /v1/* routes require BOTH allowlisted UID AND active Review Access grant.
      if (!config.reviewAccessEnabled || typeof options.iosReviewAccessActive !== 'function') {
        return reply.code(403).send(errorEnvelope(ErrorCode.forbidden));
      }
      const active = await options.iosReviewAccessActive(
        identityKey,
        toEpochMs(reviewGateClock.now()),
      ).catch(() => false);
      if (!active) {
        return reply.code(403).send(errorEnvelope(ErrorCode.forbidden));
      }
    });
  }

  await registerHealth(app, config, appCheck);
  // G10B — Premium refund/cancel/revoke reflection: one repository and one
  // provider set for the notice route. Fresh Play read, existing binding only.
  const reflectRepository = options.entitlementRepository ?? createEntitlementRepository(config);
  // G10C-DURABILITY — ONE Premium ack outbox for the verify/sweep/recover
  // routes and the Play RTDN path, on the repository's (shared) store. Fails
  // closed with one ERROR when durable storage cannot be set up.
  const premiumAckOutbox = createPremiumAckOutbox(config, { repository: reflectRepository, log: app.log });
  // D-186 — one server-held Apple account UUID per owner, available whether or
  // not paid fortune credits are on. No store → undefined (fail closed).
  const appleTokenLedger = options.fortuneLedger
    ?? (options.appleAccountTokenStore
      ? new FirestoreReadingCreditLedger(options.appleAccountTokenStore, options.readingClock ?? systemClock())
      : null);
  await registerBillingRoutes(
    app,
    config,
    options.billing ?? {},
    options.entitlementRepository,
    options.sharedWindowStore,
    options.billingAccountTags,
    {
      ackOutbox: premiumAckOutbox,
      ackTimer: options.premiumAckTimer,
      appleAccountTokenFor: appleTokenLedger
        ? (identityKey: string) => appleTokenLedger.ensureAppleAccountToken(identityKey)
        : undefined,
    },
  );
  if (options.aiConsentRecords) {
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
  await options.registerReviewAccess(app, config, {
    appCheck,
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
    service: options.readingOperations,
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
  // D-222 B2 — built by the composition root (index.ts) under the same three conditions.
  const reviewCredits = options.reviewCredits ?? null;
  // E-07 — owner-scoped paid reconciliation, rate limited per owner.
  const ownerReconcile = options.fortuneLedger
    ? createOwnerReconcileSweep(options.fortuneLedger, {
      shared: options.sharedWindowStore,
      log: (fields) => app.log.error(fields),
    })
    : null;
  await registerFortunePackAccessRoute(app, config, {
    ledger: options.fortuneLedger ?? null,
    reviewCredits,
    reconcile: ownerReconcile,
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
    reconcile: ownerReconcile,
  });
  const reflectProviders = createBillingProviders(config, options.billing ?? {});
  // G10C — one task scheduler for the notice-triggered ack sweep.
  const premiumAckTasks = createPremiumAckTaskScheduler(config, app.log);
  await registerFortunePackNotificationRoutes(app, config, {
    ledger: options.fortuneLedger ?? null,
    verifier: options.fortunePackVerifier,
    sharedWindowStore: options.sharedWindowStore,
    energyNotice: options.energyStoreNotices,
    reflectPremium: (purchaseToken) => reflectPremiumStatus({
      purchaseToken,
      repository: reflectRepository,
      verify: (productId, token) => verifyPurchase({
        platform: 'android',
        productId,
        purchaseToken: token,
      }, reflectProviders),
    }),
    onPremiumPurchase: async (purchaseToken, productId) => {
      // G10C-DURABILITY — no per-notice repository, client or outbox: the
      // app's shared repository and outbox (same Firestore object).
      const repository = reflectRepository;
      const providers = createBillingProviders(config);
      const recovered = await recoverUncommittedPremiumPurchase({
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
            outbox: premiumAckOutbox,
            nowMs: Date.now(),
            reverify: (job) => verifyPurchase({
              platform: 'android',
              productId: job.productId,
              purchaseToken: job.purchaseToken,
            }, providers),
            acknowledge: providers.google?.acknowledge?.bind(providers.google),
            onTerminal: premiumTerminalReflect(repository, app.log),
            schedule: premiumAckTasks,
          });
        },
        nowMs: Date.now(),
      });
      // D-204 — a transient storage / barrier failure must not close the
      // notice: the handler answers the G10B 503 and Pub/Sub redelivers.
      if (recovered === 'retryable') throw new PremiumRecoveryRetryableError();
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
    scheduler: options.fortuneLedger ? options.readingTaskScheduler : undefined,
    reconcileAfterMs: options.fortuneLedger?.reconcileAfterMs,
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
  await options.registerEnergyWallet?.(app, config, {
    appCheck,
    clock: readingClock,
    sharedWindowStore: options.sharedWindowStore,
  });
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
    paidResultVisibility: options.fortuneLedger
      ? (operationId) => options.fortuneLedger!.resultVisibility(operationId)
      : undefined,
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
