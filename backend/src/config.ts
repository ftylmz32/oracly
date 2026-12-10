import {
  loadGooglePlayCredentials,
  resolveAppleRootCertificates,
} from './billing/load-credentials.js';
import {
  parseAppleReviewOrigin,
  parseAppleReviewUidAllowlist,
} from './auth/apple-review-allowlist.js';
import {
  iosReleaseWorkerProblem,
  STABLE_SERVICE_ORIGIN,
} from './reading/ios-release-worker.js';
import {
  IOS_REVIEW_DATABASE_ID,
  IOS_REVIEW_RUNTIME_ACCOUNT,
  IOS_REVIEW_SERVICE,
  IOS_REVIEW_STAGING_BUCKET,
  IOS_REVIEW_TASK_QUEUE,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  parseQaNotificationAllowlist,
  PLAY_QA_RUNTIME_ACCOUNT,
  PLAY_QA_STAGING_BUCKET,
  PLAY_QA_TASK_QUEUE,
  PRODUCTION_DETERMINISTIC_HOST,
  readingBillingQaActive,
} from './reading/reading-billing-qa.js';
import type { IosFortuneRule } from './reading/fortune-cohort.js';

export type AppEnv = 'development' | 'staging' | 'production';

export const REASONING_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = (typeof REASONING_EFFORTS)[number];

export type AuthMode =
  | 'bypass'
  | 'hs256'
  | 'jwks'
  | 'opaque'
  | 'fail_closed';

export type AppConfig = {
  host: string;
  port: number;
  appEnv: AppEnv;
  openaiApiKey: string | null;
  openaiModel: string;
  openaiAllowedModels: string[];
  /**
   * OR chat-only model override. Null when unset/blank/not allowlisted, so
   * the existing OPENAI_MODEL/client-hint resolution remains unchanged.
   */
  openaiOrModel: string | null;
  openaiTimeoutMs: number;
  /** Image generation timeout — GPT Image can take ~2 minutes. */
  openaiImageTimeoutMs: number;
  openaiVision: boolean;
  openaiBaseUrl: string;
  /** GPT Image model (Images API). Not a chat model. */
  openaiImageModel: string;
  openaiImageSize: string;
  /** low | medium | high — keep test quality separate from production. */
  openaiImageQuality: 'low' | 'medium' | 'high';
  /**
   * Coffee/Palm Stage-1 vision model. Fail-closed when unset or not allowlisted.
   * Does not change OR/Tarot/Dream default OPENAI_MODEL.
   */
  openaiReadingVisionModel: string | null;
  /** Coffee/Palm Stage-2 / repair writer model. */
  openaiReadingWriterModel: string | null;
  /** Lowest reasoning effort accepted by gpt-5.6 family for reading stages. */
  openaiReadingReasoningEffort: 'none' | 'low' | 'medium';
  /**
   * Narrative Tarot V2 writer only (`tarot_reading` + `mode=narrative_v2`).
   * Null when unset/blank/not allowlisted — falls back to `openaiModel`.
   * Does not affect OR / Dream / legacy Tarot / Coffee / Palm.
   */
  openaiTarotNarrativeModel: string | null;
  /** Narrative V2 reasoning effort when the resolved model supports it. Default none. */
  openaiTarotNarrativeReasoningEffort: 'none' | 'low' | 'medium';
  /**
   * Yıldızname natal narrative writer only (`yildizname_reading`).
   * Null when unset/blank/not allowlisted — falls back to `openaiModel`.
   * Does not affect Tarot / OR / Dream / Coffee / Palm.
   */
  openaiYildiznameNarrativeModel: string | null;
  /** Yıldızname reasoning effort when the resolved model supports it. Default none. */
  openaiYildiznameNarrativeReasoningEffort: 'none' | 'low' | 'medium';
  /**
   * Dream writer only (`dream_analysis`), server-owned. Kept exactly as
   * configured — never allowlist-filtered or substituted — so a typo stays
   * observable; locked envs require the frozen writer (`dream-writer-model.ts`).
   */
  openaiDreamModel: string | null;
  /** Dream reasoning effort; null when unset or not a known level. */
  openaiDreamReasoningEffort: ReasoningEffort | null;
  authRequired: boolean;
  devAuthBypass: boolean;
  authMode: AuthMode;
  jwtSecret: string | null;
  jwksUrl: string | null;
  jwtIssuer: string | null;
  jwtAudience: string | null;
  rateLimitMax: number;
  rateLimitWindowMs: number;
  expensiveRateMax: number;
  maxConcurrent: number;
  /** Max waiting/processing reading operations owned by one identity. */
  readingActiveMaxPerIdentity: number;
  /** New distinct reading creates permitted per owner/window. */
  readingCreateRateMax: number;
  readingCreateRateWindowMs: number;
  /** Process-wide AI requests per minute (all subjects). Single instance only. */
  globalAiRpm: number;
  /** Process-wide concurrent AI requests (all subjects). Single instance only. */
  globalAiConcurrency: number;
  firebaseProjectId: string | null;
  firebaseProjectNumber: string | null;
  /**
   * Optional App Check app-id allowlist (Firebase app IDs).
   * When non-empty in locked envs, tokens whose `sub` is not listed fail closed.
   */
  firebaseAppCheckAppIds: string[];
  /** When true, AI routes require a verified X-Firebase-AppCheck token. */
  appCheckRequired: boolean;
  /** Development-only: skip App Check verification when not locked. */
  appCheckBypass: boolean;
  minImageBytes: number;
  maxImageBytes: number;
  maxBodyBytes: number;
  /** Google Play package name (not from client body). */
  playPackageName: string;
  /** Parsed Play service-account credentials, or null when unset. */
  googlePlayCredentials: import('google-auth-library').JWTInput | null;
  /**
   * Explicit opt-in: use Application Default Credentials (e.g. the Cloud
   * Run runtime service account) for Google Play verification instead of a
   * parsed service-account JSON. Only takes effect when no explicit
   * credentials are configured. Defaults false — never inferred from
   * APP_ENV/locked state.
   */
  googlePlayUseAdc: boolean;
  appleBundleId: string | null;
  appleAppAppleId: number | null;
  appleIssuerId: string | null;
  appleKeyId: string | null;
  applePrivateKey: string | null;
  appleRootCertificates: Buffer[];
  applePreferEnvironment: 'Production' | 'Sandbox';
  /** Billing verify IP rate limit (in-memory). */
  billingRateLimitMax: number;
  billingRateLimitWindowMs: number;
  /**
   * SHA-256 hex digest of the Play/App Store closed-test reviewer access
   * code. The raw code itself is never stored server-side or shipped in the
   * app. Null (unset) means the review-access route stays fail-closed.
   */
  reviewAccessCodeHash: string | null;
  reviewAccessRateLimitMax: number;
  reviewAccessRateLimitWindowMs: number;
  /** Read-only status checks per identity per window (separate bucket). */
  reviewAccessStatusRateLimitMax: number;
  /**
   * Hard kill switch for reviewer access (REVIEW_ACCESS_ENABLED). Default
   * OFF: no grant is issued and no stored grant opens Premium unless an
   * operator explicitly enables it for a review window.
   */
  reviewAccessEnabled: boolean;
  /**
   * All configured reviewer code hashes (legacy hash included). Each code is
   * REUSABLE: any number of independent accounts may activate it, and it
   * stays valid until an operator removes its hash (security incident only).
   * Removing a hash also ends every grant that was activated with it.
   */
  reviewAccessCodeHashes: string[];
  /**
   * Per-account grant window; clamped to 1–30 days (REVIEW_ACCESS_TTL_DAYS,
   * default 30). It SLIDES: every activation and every status check renews
   * it, and an expired account is renewed by entering the same code again.
   */
  reviewAccessTtlMs: number;
  /**
   * Personal fortune readings a reviewer account may start per Turkey day
   * without a purchase (REVIEW_ACCESS_FORTUNE_DAILY_MAX, default 20, 1–100).
   * Cost guard only; one review credit is issued when the account has none.
   */
  reviewAccessFortuneDailyMax: number;
  /** Wrong codes per identity before lockout (default 5). */
  reviewAccessMaxFailures: number;
  /** Lockout after too many wrong codes (REVIEW_ACCESS_LOCKOUT_HOURS, default 24). */
  reviewAccessLockoutMs: number;
  /** Wrong codes across ALL identities per hour before activation pauses. */
  reviewAccessGlobalMaxFailuresPerHour: number;
  /**
   * True in production/staging (always), or when explicitly opted into for
   * local Firestore integration testing. When true, purchase-token binding
   * must use durable Firestore storage — never the in-process fallback —
   * and fails closed if Firestore is unreachable/unconfigured.
   */
  entitlementDurableRequired: boolean;
  /** Firestore database id — '(default)' unless a named database is used. */
  firestoreDatabaseId: string;
  /**
   * BATCH 5I — private GCS bucket for durable Coffee/Palm image staging.
   * Null (unset) means the staging route and staged-image retrieval both
   * fail closed — never falls back to the default Firebase bucket, a local
   * temp file, or in-memory storage.
   */
  readingStagingBucket: string | null;
  /** Cloud Tasks queue used for durable Coffee/Palm completion. */
  readingTaskQueue: string | null;
  readingTaskLocation: string;
  readingTaskTargetUrl: string | null;
  /** Canonical Cloud Run service URL used as the Google OIDC audience. */
  readingTaskAudience: string | null;
  /**
   * Revision-pinned worker URL for Coffee V3. Never the stable traffic URL.
   * Absent means a V3 task is not enqueued.
   */
  readingTaskPinnedTargetUrl: string | null;
  readingTaskPinnedAudience: string | null;
  /**
   * True only on the 0% `ios` tag revision. Every durable task then uses
   * that tag. The traffic revision leaves this false.
   */
  iosReleaseWorker: boolean;
  /** Provisional UTC-day AI ceiling in micros (1e-6 USD). Null disables the guard. */
  aiDailySpendCapMicros: number | null;
  /** When true, every AI reservation is refused before the provider. */
  aiSpendKillSwitch: boolean;
  /**
   * Deep Tarot access (DEEP_TAROT_ACCESS_MODE): legacy_gems (default — the
   * pre-2026-11-10 Gem price, unchanged for current users), migration_pause
   * (Gem → pass snapshot window), premium_or_pass (final). Unknown values
   * fall back to legacy_gems, never to an open gate.
   */
  deepTarotAccessMode: 'legacy_gems' | 'migration_pause' | 'premium_or_pass';
  readingTaskServiceAccount: string | null;
  /**
   * Candidate-only diagnostic: stop the durable worker after staged GCS
   * retrieval succeeds, before any provider call. Default false. Must never
   * be left enabled on a traffic-serving revision.
   */
  readingWorkerStopAfterStaged: boolean;
  /**
   * Development-only override for the Coffee/Palm reading-operation wait
   * duration (milliseconds), in place of the real `PROVISIONAL_WAIT_MS`
   * values in `reading/wait-policy.ts`. Hard-locked to `null` outside
   * `development` — same never-honored-when-locked rule as
   * `devAuthBypass`/`appCheckBypass` above. Not a commercial value: it
   * exists only so a local dev backend can be live end-to-end tested
   * without a real multi-hour wait; `wait-policy.ts`'s own defaults (what
   * ships to real users) are untouched by this.
   */
  readingWaitOverrideMs: number | null;
  /** HMAC secret validating a rewarded-ad SSV callback's signature. Null
   * (unset) means the rewarded-ad claim route fails closed. */
  rewardedAdClaimSecret: string | null;
  /**
   * Verified rewarded ads required before a free coffee or palm reading.
   * 0 keeps the live v13 allowance (no ad gate). 6 is the approved six-step
   * contract. Any other value stays 0 so a typo cannot invent a new quota.
   */
  freeReadingRewardAds: 0 | 6;
  /** Extra ritual rewarded unit ids. The gem unit is never accepted here. */
  ritualRewardUnitIds: string[];
  /**
   * LIS2 — gates ONLY the creation of NEW three-view V3 Coffee operations.
   * Off unless ORACLY_COFFEE_V3_ENABLED is explicitly true, in every
   * environment. Never consulted for processing, acceleration, result fetch
   * or cleanup of an already-created V3 operation (rollback = stop creating).
   */
  coffeeV3CreationEnabled: boolean;
  /**
   * Which engine writes a Coffee V3 reading: 'direct' (default — the vision
   * model reads the photos and writes the fortune freely) or 'narrative'
   * (the V3N plan / writer / gate chain, kept intact). Only the exact value
   * ORACLY_COFFEE_V3_ENGINE=narrative selects V3N.
   */
  coffeeV3Engine: 'direct' | 'narrative';
  /**
   * Which engine writes a palm reading: 'direct' (default — the vision model
   * reads the palm photo and writes the reading freely within palm's own
   * accuracy limits) or 'structured' (the observer → writer → gates chain,
   * kept intact). Only ORACLY_PALM_ENGINE=structured selects the latter.
   */
  palmEngine: 'direct' | 'structured';
  /**
   * Dark. New Coffee V3 and Palm creates spend a server-owned reading
   * credit and become eligible immediately. Off unless
   * ORACLY_READING_COMMERCE_ENABLED is exactly true. Store purchase
   * admission is a separate, still-closed gate.
   */
  readingCommerceEnabled: boolean;
  /**
   * Dark, and also requires reading commerce. One coffee credit per
   * identity, under a daily abuse cap. Off unless
   * ORACLY_READING_TRIAL_ENABLED is exactly true. Account age is not
   * known here, so this does not by itself prove the account is new.
   */
  readingTrialEnabled: boolean;
  /**
   * D-211 — dark. Coffee operations spend through the central spend
   * orchestrator (reserve at create, decision gate before the paid provider
   * call, settlement together with ready / failed). Off unless
   * ORACLY_COFFEE_SPEND_ORCHESTRATOR is exactly 'true', and ALWAYS off in a
   * locked environment (production / staging) or on Cloud Run while the code
   * constant `COFFEE_SPEND_PRODUCTION_ENABLED` is false. Off = the existing
   * coffee flow, unchanged.
   */
  coffeeSpendOrchestratorEnabled: boolean;
  /**
   * D-222 TX-0 — ceiling (micros, 1e-6 USD) of the AI budget ADMISSION hold a
   * spend-paid coffee create reserves before the user's spend source
   * (reading/coffee-budget-admission.ts). Read from
   * ORACLY_COFFEE_BUDGET_ADMISSION_CEILING_USD; NO default value is decided
   * here: unset / invalid → null → every spend-paid coffee admission is
   * refused (fail-closed). Not consulted by any other flow.
   */
  coffeeBudgetAdmissionCeilingMicros: number | null;
  /**
   * PO FIX 21 — rewarded-ad energy settings, read ONLY on the Play QA service
   * bound to the QA database (null everywhere else: production stays closed).
   * Every value is mandatory and has no default; anything missing keeps
   * energy from ads disabled (energy/ssv `resolveEnergyAdPolicy` / gates).
   */
  energyAds: EnergyAdsConfig | null;
  /**
   * Billing-only Play QA. True only when the flag, the QA database, and
   * the QA Cloud Run service all match. Production keeps the spend gate.
   */
  readingBillingQa: boolean;
  /** True only on the Play QA Cloud Run service (`K_SERVICE`), independent of the billing flag. */
  playQaService: boolean;
  /** IOS-REL-02A — true only on the isolated Apple Review Sandbox Cloud Run service (`oracly-api-ios-review`). */
  iosReviewService: boolean;
  /** IOS-REL-02B — server-side Firebase UID allowlist (hashed to identityKeys) for Apple Sandbox review. Default empty (fail-closed). */
  appleReviewAllowedIdentityKeys: ReadonlySet<string>;
  /** IOS-REL-03 — server-controlled HTTPS origin of the isolated Apple Review service (strict allowlist). */
  appleReviewOrigin: string | null;
  /** QA push allowlist (verified identity keys). Empty: QA sends no push at all. */
  qaNotificationAllowlist: ReadonlySet<string>;
  /**
   * Personal coffee/palm credits. Off unless ORACLY_PAID_READING_CREDITS
   * is exactly true. A locked environment does not force this on.
   * This flag does not set a price and does not close the free routes.
   */
  paidReadingCreditsRequired: boolean;
  paidFortuneDailyBudgetUsdMicros: number | null;
  paidFortuneCallReserveUsdMicros: number | null;
  fortuneCohortCutoffAtMs: number | null;
  fortuneIosAccess: IosFortuneRule | 'invalid';
  fortunePackIds: {
    singleAndroid: string | null;
    singleIos: string | null;
    tripleAndroid: string | null;
    tripleIos: string | null;
    tenAndroid: string | null;
    tenIos: string | null;
  };
  fortunePacksListed: boolean;
  playRtdnAudience: string | null;
  playRtdnPushServiceAccount: string | null;
};


const DEFAULT_ALLOWED = ['gpt-4o', 'gpt-4o-mini'];

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const appEnv = parseEnv(env.APP_ENV ?? env.NODE_ENV);
  const locked = appEnv === 'production' || appEnv === 'staging';
  const allowed = parseList(env.OPENAI_ALLOWED_MODELS, DEFAULT_ALLOWED);
  const requestedModel = (env.OPENAI_MODEL ?? 'gpt-4o').trim() || 'gpt-4o';
  const openaiModel = allowed.includes(requestedModel)
    ? requestedModel
    : 'gpt-4o';
  const orModelRaw = nonEmpty(env.OPENAI_OR_MODEL);
  const openaiOrModel =
    orModelRaw && allowed.includes(orModelRaw) ? orModelRaw : null;
  const timeoutSec = clampInt(env.OPENAI_TIMEOUT_SECONDS, 45, 1, 90);
  // GPT Image generation can approach ~120s; clamp 30–180.
  const imageTimeoutSec = clampInt(
    env.OPENAI_IMAGE_TIMEOUT_SECONDS,
    120,
    30,
    180,
  );
  const imageQualityRaw = (env.OPENAI_IMAGE_QUALITY ?? 'high')
    .trim()
    .toLowerCase();
  const openaiImageQuality =
    imageQualityRaw === 'low' || imageQualityRaw === 'medium'
      ? imageQualityRaw
      : 'high';
  const openaiImageModel =
    (env.OPENAI_IMAGE_MODEL ?? 'gpt-image-2').trim() || 'gpt-image-2';
  const openaiImageSize =
    (env.OPENAI_IMAGE_SIZE ?? '1024x1536').trim() || '1024x1536';
  const readingVision =
    nonEmpty(env.OPENAI_READING_VISION_MODEL) ??
    nonEmpty(env.ORACLY_READING_VISION_MODEL);
  const readingWriter =
    nonEmpty(env.OPENAI_READING_WRITER_MODEL) ??
    nonEmpty(env.ORACLY_READING_WRITER_MODEL);
  const reasoningRaw = (
    env.OPENAI_READING_REASONING_EFFORT ?? 'low'
  )
    .trim()
    .toLowerCase();
  const openaiReadingReasoningEffort =
    reasoningRaw === 'none' || reasoningRaw === 'medium'
      ? reasoningRaw
      : 'low';
  const narrativeModelRaw = nonEmpty(env.OPENAI_TAROT_NARRATIVE_MODEL);
  const openaiTarotNarrativeModel =
    narrativeModelRaw && allowed.includes(narrativeModelRaw)
      ? narrativeModelRaw
      : null;
  const narrativeReasoningRaw = (
    env.OPENAI_TAROT_NARRATIVE_REASONING_EFFORT ?? 'none'
  )
    .trim()
    .toLowerCase();
  const openaiTarotNarrativeReasoningEffort =
    narrativeReasoningRaw === 'low' || narrativeReasoningRaw === 'medium'
      ? narrativeReasoningRaw
      : 'none';
  const yildiznameModelRaw = nonEmpty(env.OPENAI_YILDIZNAME_NARRATIVE_MODEL);
  const openaiYildiznameNarrativeModel =
    yildiznameModelRaw && allowed.includes(yildiznameModelRaw)
      ? yildiznameModelRaw
      : null;
  const yildiznameReasoningRaw = (
    env.OPENAI_YILDIZNAME_NARRATIVE_REASONING_EFFORT ?? 'none'
  )
    .trim()
    .toLowerCase();
  const openaiYildiznameNarrativeReasoningEffort =
    yildiznameReasoningRaw === 'low' || yildiznameReasoningRaw === 'medium'
      ? yildiznameReasoningRaw
      : 'none';
  const dreamReasoningRaw = nonEmpty(env.OPENAI_DREAM_REASONING_EFFORT)?.toLowerCase();
  const openaiDreamReasoningEffort =
    REASONING_EFFORTS.find((level) => level === dreamReasoningRaw) ?? null;
  const bypassRequested = parseBool(env.AI_DEV_AUTH_BYPASS, false);
  const authRequiredSetting = parseBool(env.AI_AUTH_REQUIRED, true);
  const jwtSecret = nonEmpty(env.AI_JWT_SECRET);
  const firebaseProjectId = nonEmpty(env.FIREBASE_PROJECT_ID);
  const firebaseJwks =
    'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';
  const jwksUrl =
    parseJwksUrl(env.AI_JWKS_URL, locked) ??
    (firebaseProjectId ? firebaseJwks : null);
  const jwtIssuer =
    nonEmpty(env.AI_JWT_ISSUER) ??
    (firebaseProjectId
      ? `https://securetoken.google.com/${firebaseProjectId}`
      : null);
  const jwtAudience = nonEmpty(env.AI_JWT_AUDIENCE) ?? firebaseProjectId;
  const authRequired = locked ? true : authRequiredSetting && !bypassRequested;
  const devAuthBypass = locked ? false : bypassRequested;
  const defaultHost = locked ? '0.0.0.0' : '127.0.0.1';
  const appCheckBypassRequested = parseBool(
    env.AI_APP_CHECK_BYPASS ?? env.ORACLY_APP_CHECK_BYPASS,
    false,
  );
  // Never honor App Check bypass in production/staging.
  const appCheckBypass = locked ? false : appCheckBypassRequested;
  // Production/staging always require App Check (no silent disable).
  // Development: off unless AI_APP_CHECK_REQUIRED / ORACLY_APP_CHECK_REQUIRED=true.
  const appCheckRequired = locked
    ? true
    : appCheckBypass
      ? false
      : parseBool(
          env.AI_APP_CHECK_REQUIRED ?? env.ORACLY_APP_CHECK_REQUIRED,
          false,
        );
  const firestoreDatabaseId = nonEmpty(env.FIRESTORE_DATABASE_ID) ?? '(default)';
  const databaseProblem = firestoreDatabaseProblem({
    serviceName: nonEmpty(env.K_SERVICE),
    rawDatabaseId: env.FIRESTORE_DATABASE_ID,
  });
  if (databaseProblem) throw new Error(`firestore_database:${databaseProblem}`);
  const readingBillingQa = readingBillingQaActive({
    requested: parseBool(env.ORACLY_READING_BILLING_QA, false),
    firestoreDatabaseId,
    serviceName: nonEmpty(env.K_SERVICE),
  });

  const productionEnergyAllowed = productionEnergyAuthorized({
    serviceName: nonEmpty(env.K_SERVICE),
    firestoreDatabaseId,
    appEnv,
    rawFlag: env.ORACLY_ENERGY_PRODUCTION_ENABLED,
  });
  const playQaEnergyAllowed =
    nonEmpty(env.K_SERVICE) === PLAY_QA_SERVICE && firestoreDatabaseId === PLAY_QA_DATABASE_ID;
  const iosReviewEnergyAllowed =
    nonEmpty(env.K_SERVICE) === IOS_REVIEW_SERVICE && firestoreDatabaseId === IOS_REVIEW_DATABASE_ID;
  const productionServiceContext =
    nonEmpty(env.K_SERVICE) === 'oracly-api'
    && appEnv === 'production'
    && (firestoreDatabaseId === null || firestoreDatabaseId === '(default)');
  const parsedEnergyAds = playQaEnergyAllowed || productionServiceContext
    ? parseEnergyAdsConfig(env)
    : null;
  const config: AppConfig = {
    host: (env.HOST ?? defaultHost).trim() || defaultHost,
    port: clampInt(env.PORT, 8787, 1, 65535),
    appEnv,
    openaiApiKey: nonEmpty(env.OPENAI_API_KEY),
    openaiModel,
    openaiAllowedModels: allowed.includes('gpt-4o') ? allowed : ['gpt-4o', ...allowed],
    openaiOrModel,
    openaiTimeoutMs: timeoutSec * 1000,
    openaiImageTimeoutMs: imageTimeoutSec * 1000,
    openaiVision: parseBool(env.OPENAI_VISION, true),
    openaiBaseUrl: (
      env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1'
    ).replace(/\/$/, ''),
    openaiImageModel,
    openaiImageSize,
    openaiImageQuality,
    openaiReadingVisionModel: readingVision,
    openaiReadingWriterModel: readingWriter,
    openaiReadingReasoningEffort,
    openaiTarotNarrativeModel,
    openaiTarotNarrativeReasoningEffort,
    openaiYildiznameNarrativeModel,
    openaiYildiznameNarrativeReasoningEffort,
    openaiDreamModel: nonEmpty(env.OPENAI_DREAM_MODEL),
    openaiDreamReasoningEffort,
    authRequired,
    devAuthBypass,
    authMode: resolveAuthMode({
      locked,
      bypass: devAuthBypass,
      authRequired,
      jwtSecret,
      jwksUrl,
    }),
    jwtSecret,
    jwksUrl,
    jwtIssuer,
    jwtAudience,
    rateLimitMax: clampInt(env.AI_RATE_LIMIT_MAX, 20, 1, 1000),
    rateLimitWindowMs: clampInt(env.AI_RATE_LIMIT_WINDOW_MS, 900_000, 1000, 86_400_000),
    expensiveRateMax: clampInt(env.AI_EXPENSIVE_RATE_MAX, 10, 1, 100),
    maxConcurrent: clampInt(env.AI_MAX_CONCURRENT, 2, 1, 20),
    readingActiveMaxPerIdentity: clampInt(env.READING_ACTIVE_OPERATION_MAX, 6, 1, 50),
    readingCreateRateMax: clampInt(
      env.READING_CREATE_RATE_MAX ?? env.AI_EXPENSIVE_RATE_MAX,
      10,
      1,
      100,
    ),
    readingCreateRateWindowMs: clampInt(
      env.READING_CREATE_RATE_WINDOW_MS ?? env.AI_RATE_LIMIT_WINDOW_MS,
      900_000,
      1000,
      86_400_000,
    ),
    globalAiRpm: clampInt(
      env.AI_GLOBAL_RPM ?? env.ORACLY_GLOBAL_AI_RPM,
      60,
      1,
      10_000,
    ),
    globalAiConcurrency: clampInt(
      env.AI_GLOBAL_CONCURRENCY ?? env.ORACLY_GLOBAL_AI_CONCURRENCY,
      8,
      1,
      200,
    ),
    firebaseProjectId,
    firebaseProjectNumber: nonEmpty(env.FIREBASE_PROJECT_NUMBER),
    firebaseAppCheckAppIds: parseList(
      env.FIREBASE_APP_CHECK_APP_IDS ?? env.FIREBASE_APP_IDS,
      [],
    ).filter((id) => id.length > 0),
    appCheckRequired,
    appCheckBypass,
    minImageBytes: clampInt(env.AI_MIN_IMAGE_BYTES, 8 * 1024, 1024, 1024 * 1024),
    maxImageBytes: clampInt(
      env.AI_MAX_IMAGE_BYTES,
      12 * 1024 * 1024,
      8 * 1024,
      20 * 1024 * 1024,
    ),
    maxBodyBytes: clampInt(
      env.AI_MAX_BODY_BYTES,
      14 * 1024 * 1024,
      64 * 1024,
      24 * 1024 * 1024,
    ),
    playPackageName: (env.GOOGLE_PLAY_PACKAGE_NAME ?? 'app.oracly').trim() || 'app.oracly',
    googlePlayCredentials: loadGooglePlayCredentials(
      nonEmpty(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON),
      nonEmpty(env.GOOGLE_APPLICATION_CREDENTIALS),
    ),
    googlePlayUseAdc: parseBool(env.GOOGLE_PLAY_USE_ADC, false),
    appleBundleId: nonEmpty(env.APPLE_BUNDLE_ID),
    appleAppAppleId: parseOptionalInt(env.APPLE_APP_APPLE_ID),
    appleIssuerId: nonEmpty(env.APPLE_IAP_ISSUER_ID),
    appleKeyId: nonEmpty(env.APPLE_IAP_KEY_ID),
    applePrivateKey: nonEmpty(env.APPLE_IAP_PRIVATE_KEY),
    appleRootCertificates: resolveAppleRootCertificates(
      nonEmpty(env.APPLE_ROOT_CA_PATHS),
      nonEmpty(env.APPLE_ROOT_CA_DIR),
    ),
    applePreferEnvironment:
      (env.APPLE_IAP_ENVIRONMENT ?? '').trim().toLowerCase() === 'sandbox'
        ? 'Sandbox'
        : 'Production',
    billingRateLimitMax: clampInt(env.BILLING_RATE_LIMIT_MAX, 30, 1, 1000),
    billingRateLimitWindowMs: clampInt(
      env.BILLING_RATE_LIMIT_WINDOW_MS,
      900_000,
      1000,
      86_400_000,
    ),
    reviewAccessCodeHash: normalizeHash(env.REVIEW_ACCESS_CODE_HASH),
    reviewAccessEnabled: parseBool(env.REVIEW_ACCESS_ENABLED, false),
    reviewAccessStatusRateLimitMax: clampInt(
      env.REVIEW_ACCESS_STATUS_RATE_LIMIT_MAX,
      60,
      1,
      600,
    ),
    reviewAccessCodeHashes: parseReviewCodeHashes(
      env.REVIEW_ACCESS_CODE_HASHES,
      env.REVIEW_ACCESS_CODE_HASH,
    ),
    reviewAccessTtlMs: clampInt(env.REVIEW_ACCESS_TTL_DAYS, 30, 1, 30) * 86_400_000,
    reviewAccessFortuneDailyMax: clampInt(env.REVIEW_ACCESS_FORTUNE_DAILY_MAX, 20, 1, 100),
    reviewAccessMaxFailures: clampInt(env.REVIEW_ACCESS_MAX_FAILURES, 5, 1, 20),
    reviewAccessLockoutMs:
      clampInt(env.REVIEW_ACCESS_LOCKOUT_HOURS, 24, 1, 168) * 3_600_000,
    reviewAccessGlobalMaxFailuresPerHour: clampInt(
      env.REVIEW_ACCESS_GLOBAL_MAX_FAILURES_PER_HOUR,
      30,
      5,
      1000,
    ),
    reviewAccessRateLimitMax: clampInt(
      env.REVIEW_ACCESS_RATE_LIMIT_MAX,
      8,
      1,
      100,
    ),
    reviewAccessRateLimitWindowMs: clampInt(
      env.REVIEW_ACCESS_RATE_LIMIT_WINDOW_MS,
      900_000,
      1000,
      86_400_000,
    ),
    // Always durable when locked — no env var can weaken this, matching
    // App Check's own bypass-never-honored-when-locked rule.
    entitlementDurableRequired:
      locked || parseBool(env.ORACLY_ENTITLEMENT_DURABLE, false),
    firestoreDatabaseId,
    readingStagingBucket: nonEmpty(env.READING_STAGING_BUCKET),
    readingTaskQueue: nonEmpty(env.READING_TASK_QUEUE),
    readingTaskLocation:
      nonEmpty(env.READING_TASK_LOCATION) ?? 'europe-west1',
    readingTaskTargetUrl: nonEmpty(env.READING_TASK_TARGET_URL),
    readingTaskAudience: nonEmpty(env.READING_TASK_AUDIENCE),
    readingTaskPinnedTargetUrl: nonEmpty(env.READING_TASK_PINNED_TARGET_URL),
    readingTaskPinnedAudience: nonEmpty(env.READING_TASK_PINNED_AUDIENCE),
    iosReleaseWorker: parseBool(env.ORACLY_IOS_RELEASE_WORKER, false),
    aiDailySpendCapMicros:
      parseUsdMicros(env.AI_DAILY_SPEND_CAP_USD) ?? (locked ? 5_000_000 : null),
    aiSpendKillSwitch: parseBool(env.AI_SPEND_KILL_SWITCH, false),
    deepTarotAccessMode: parseDeepTarotAccessMode(env.DEEP_TAROT_ACCESS_MODE),
    readingTaskServiceAccount:
      nonEmpty(env.READING_TASK_SERVICE_ACCOUNT),
    readingWorkerStopAfterStaged: parseBool(
      env.READING_WORKER_STOP_AFTER_STAGED,
      false,
    ),
    readingWaitOverrideMs: locked
      ? null
      : positiveIntOrNull(env.ORACLY_DEV_READING_WAIT_MS),
    rewardedAdClaimSecret: nonEmpty(env.ORACLY_REWARDED_AD_CLAIM_SECRET),
    freeReadingRewardAds: env.ORACLY_FREE_READING_REWARD_ADS?.trim() === '6' ? 6 : 0,
    ritualRewardUnitIds: (env.ORACLY_RITUAL_REWARDED_UNITS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.startsWith('ca-app-pub-') && !id.includes('7167622036')),
    coffeeV3CreationEnabled: parseBool(env.ORACLY_COFFEE_V3_ENABLED, false),
    coffeeV3Engine: env.ORACLY_COFFEE_V3_ENGINE?.trim() === 'narrative' ? 'narrative' : 'direct',
    palmEngine: env.ORACLY_PALM_ENGINE?.trim() === 'structured' ? 'structured' : 'direct',
    readingCommerceEnabled: parseBool(env.ORACLY_READING_COMMERCE_ENABLED, false),
    readingTrialEnabled: parseBool(env.ORACLY_READING_TRIAL_ENABLED, false),
    coffeeSpendOrchestratorEnabled: coffeeSpendOrchestratorEnabled({
      raw: env.ORACLY_COFFEE_SPEND_ORCHESTRATOR,
      locked,
      cloudRun: nonEmpty(env.K_SERVICE) !== null,
      playQa: playQaEnergyAllowed || iosReviewEnergyAllowed,
      productionAuthorized: productionEnergyAllowed,
    }),
    coffeeBudgetAdmissionCeilingMicros: parseUsdMicros(env.ORACLY_COFFEE_BUDGET_ADMISSION_CEILING_USD),
    energyAds: parsedEnergyAds
      ? Object.freeze({
          ...parsedEnergyAds,
          newAdAttemptsEnabled: playQaEnergyAllowed
            || (productionEnergyAllowed && env.ORACLY_ENERGY_ADS_PRODUCTION_ENABLED?.trim() === 'true'),
        })
      : null,
    readingBillingQa,
    playQaService: nonEmpty(env.K_SERVICE) === PLAY_QA_SERVICE,
    iosReviewService: nonEmpty(env.K_SERVICE) === IOS_REVIEW_SERVICE,
    appleReviewAllowedIdentityKeys: parseAppleReviewUidAllowlist(env.APPLE_REVIEW_ALLOWED_UIDS),
    appleReviewOrigin: parseAppleReviewOrigin(env.APPLE_REVIEW_ORIGIN),
    qaNotificationAllowlist: parseQaNotificationAllowlist(env.ORACLY_QA_READING_TEST_USERS),
    paidReadingCreditsRequired: parseBool(env.ORACLY_PAID_READING_CREDITS, false),
    paidFortuneDailyBudgetUsdMicros: parseUsdMicros(env.ORACLY_PAID_FORTUNE_DAILY_BUDGET_USD),
    paidFortuneCallReserveUsdMicros: parseUsdMicros(env.ORACLY_PAID_FORTUNE_CALL_RESERVE_USD),
    fortuneCohortCutoffAtMs: parseUtcCutoff(env.ORACLY_FORTUNE_COHORT_CUTOFF_AT),
    fortuneIosAccess: parseIosFortuneAccess(env.ORACLY_FORTUNE_IOS_ACCESS),
    fortunePackIds: {
      singleAndroid: nonEmpty(env.ORACLY_FORTUNE_PACK_SINGLE_ANDROID),
      singleIos: nonEmpty(env.ORACLY_FORTUNE_PACK_SINGLE_IOS),
      tripleAndroid: nonEmpty(env.ORACLY_FORTUNE_PACK_THREE_ANDROID),
      tripleIos: nonEmpty(env.ORACLY_FORTUNE_PACK_THREE_IOS),
      tenAndroid: nonEmpty(env.ORACLY_FORTUNE_PACK_TEN_ANDROID),
      tenIos: nonEmpty(env.ORACLY_FORTUNE_PACK_TEN_IOS),
    },
    fortunePacksListed: parseBool(env.ORACLY_FORTUNE_PACKS_LISTED, false),
    playRtdnAudience: nonEmpty(env.ORACLY_PLAY_RTDN_AUDIENCE),
    playRtdnPushServiceAccount: nonEmpty(env.ORACLY_PLAY_RTDN_PUSH_SERVICE_ACCOUNT),
  };
  const iosProblem = iosReleaseWorkerProblem({
    enabled: config.iosReleaseWorker,
    targetUrl: config.readingTaskTargetUrl,
    audience: config.readingTaskAudience,
    pinnedTargetUrl: config.readingTaskPinnedTargetUrl,
    pinnedAudience: config.readingTaskPinnedAudience,
    queue: config.readingTaskQueue,
    serviceAccount: config.readingTaskServiceAccount,
  });
  if (iosProblem) throw new Error(`ios_release_worker:${iosProblem}`);
  const isolationProblem = playQaIsolationProblem({
    serviceName: nonEmpty(env.K_SERVICE),
    stagingBucket: config.readingStagingBucket,
    taskQueue: config.readingTaskQueue,
    taskUrls: [
      config.readingTaskTargetUrl,
      config.readingTaskAudience,
      config.readingTaskPinnedTargetUrl,
      config.readingTaskPinnedAudience,
      config.playRtdnAudience,
    ],
    taskServiceAccount: config.readingTaskServiceAccount,
    // The setting itself is refused: an unreadable path or a malformed key
    // still names a credential that a library could pick up.
    playCredentials: config.googlePlayCredentials != null
      || nonEmpty(env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) != null
      || nonEmpty(env.GOOGLE_APPLICATION_CREDENTIALS) != null,
    playUseAdc: config.googlePlayUseAdc,
    applePrivateKey: config.applePrivateKey != null,
    applePreferEnvironment: config.applePreferEnvironment,
    billingQa: config.readingBillingQa,
  });
  if (isolationProblem) throw new Error(`play_qa_isolation:${isolationProblem}`);
  // G10E-ENV — on Cloud Run the environment must be explicitly locked. Runs
  // after the Play QA checks so their refusals keep their order. Never
  // upgrades the environment; the message never carries the value.
  const cloudRunProblem = cloudRunAppEnvProblem({
    serviceName: nonEmpty(env.K_SERVICE),
    rawAppEnv: env.APP_ENV,
    rawNodeEnv: env.NODE_ENV,
  });
  if (cloudRunProblem) throw new Error(`app_env:${cloudRunProblem}`);
  if (nonEmpty(env.K_SERVICE) !== null && !locked) throw new Error('app_env:cloud_run_unlocked');
  // W-09 / WP2–WP3 (D-197): the returned config is frozen so its security
  // fields (project, database, env, durability, QA service) cannot change
  // after the Firestore startup gate checked them. Shallow: no field is
  // reassigned anywhere in src (verified), copies (`{ ...config }`) stay free.
  return Object.freeze(config);
}

/** Environment names that lock the service (same trim + case rule as parseEnv). */
const LOCKED_APP_ENV_NAMES = new Set(['production', 'prod', 'staging', 'stage']);
/** Known unlocked names: refused on Cloud Run as `cloud_run_unlocked`. */
const UNLOCKED_APP_ENV_NAMES = new Set(['development', 'dev', 'test', 'local']);

export type CloudRunAppEnvProblem =
  | 'cloud_run_app_env_empty'
  | 'cloud_run_app_env_unrecognized'
  | 'cloud_run_unlocked'
  | 'cloud_run_env_missing';

/**
 * G10E-ENV (RISK-DURABLE-ENV-GATED). Cloud Run sets K_SERVICE on every
 * service; a non-empty K_SERVICE means "running on Cloud Run". There the
 * environment must resolve to production or staging from an explicit value:
 *  - APP_ENV set: it must be production/prod/staging/stage (empty, blank,
 *    unlocked or unknown values are refused);
 *  - APP_ENV absent: NODE_ENV decides exactly as `APP_ENV ?? NODE_ENV` does,
 *    and must be one of the same names; absent or blank → refused.
 * Outside Cloud Run (no K_SERVICE) nothing changes. Never upgrades a value.
 * The result is a fixed code, never the configured value.
 */
export function cloudRunAppEnvProblem(input: {
  serviceName: string | null;
  rawAppEnv: string | undefined;
  rawNodeEnv: string | undefined;
}): CloudRunAppEnvProblem | null {
  if (input.serviceName === null) return null;
  if (input.rawAppEnv !== undefined) {
    const name = input.rawAppEnv.trim().toLowerCase();
    if (name === '') return 'cloud_run_app_env_empty';
    if (LOCKED_APP_ENV_NAMES.has(name)) return null;
    return UNLOCKED_APP_ENV_NAMES.has(name) ? 'cloud_run_unlocked' : 'cloud_run_app_env_unrecognized';
  }
  const fallback = (input.rawNodeEnv ?? '').trim().toLowerCase();
  if (fallback === '') return 'cloud_run_env_missing';
  return LOCKED_APP_ENV_NAMES.has(fallback) ? null : 'cloud_run_unlocked';
}


export type EnergyAdsConfig = Readonly<{
  newAdAttemptsEnabled?: boolean;
  claimSecret: string | null;
  adUnitIds: readonly string[];
  globalDailyCap: number | null;
  startWindowMs: number | null;
  callbackAcceptWindowMs: number | null;
  accountRateMax: number | null;
  rateWindowMs: number | null;
}>;

function parseEnergyAdsConfig(env: NodeJS.ProcessEnv): EnergyAdsConfig {
  return Object.freeze({
    claimSecret: nonEmpty(env.ORACLY_ENERGY_AD_CLAIM_SECRET),
    adUnitIds: Object.freeze(parseList(env.ORACLY_ENERGY_AD_UNIT_IDS, [])),
    globalDailyCap: positiveIntOrNull(env.ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP),
    startWindowMs: positiveIntOrNull(env.ORACLY_ENERGY_AD_START_WINDOW_MS),
    callbackAcceptWindowMs: positiveIntOrNull(env.ORACLY_ENERGY_AD_CALLBACK_WINDOW_MS),
    accountRateMax: positiveIntOrNull(env.ORACLY_ENERGY_AD_RATE_MAX),
    rateWindowMs: positiveIntOrNull(env.ORACLY_ENERGY_AD_RATE_WINDOW_MS),
  });
}

/** A positive integer (milliseconds), or null when unset/invalid. Never
 * honored in production/staging — see `readingWaitOverrideMs` above. */
function positiveIntOrNull(value: string | undefined): number | null {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Lowercased 64-hex-char SHA-256 digest, or null when unset/malformed. */
function parseDeepTarotAccessMode(
  value: string | undefined,
): 'legacy_gems' | 'migration_pause' | 'premium_or_pass' {
  const v = (value ?? '').trim().toLowerCase();
  if (v === 'premium_or_pass' || v === 'migration_pause') return v;
  return 'legacy_gems';
}

function parseReviewCodeHashes(
  list: string | undefined,
  legacy: string | undefined,
): string[] {
  const out = new Set<string>();
  for (const raw of (list ?? '').split(',')) {
    const hash = normalizeHash(raw);
    if (hash) out.add(hash);
  }
  const single = normalizeHash(legacy);
  if (single) out.add(single);
  return [...out];
}

function normalizeHash(value: string | undefined): string | null {
  const trimmed = nonEmpty(value)?.toLowerCase() ?? null;
  if (!trimmed) return null;
  return /^[0-9a-f]{64}$/.test(trimmed) ? trimmed : null;
}

export function resolveModel(config: AppConfig, hint: unknown): string {
  if (typeof hint === 'string') {
    const trimmed = hint.trim();
    if (config.openaiAllowedModels.includes(trimmed)) return trimmed;
  }
  return config.openaiModel;
}

function parseEnv(value: string | undefined): AppEnv {
  const v = (value ?? '').toLowerCase().trim();
  if (v === 'production' || v === 'prod') return 'production';
  if (v === 'staging' || v === 'stage') return 'staging';
  return 'development';
}

function parseUsdMicros(value: string | undefined): number | null {
  if (value == null || value.trim() === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 1_000_000) return null;
  return Math.round(parsed * 1_000_000);
}

function parseUtcCutoff(value: string | undefined): number | null {
  const text = value?.trim() ?? '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(text)) return null;
  const ms = Date.parse(text);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

function parseIosFortuneAccess(value: string | undefined): IosFortuneRule | 'invalid' {
  const text = value?.trim() ?? '';
  if (!text || text === 'cohort_by_account_age') return 'cohort_by_account_age';
  if (text === 'free_until_ios_paid_client') return 'free_until_ios_paid_client';
  return 'invalid';
}

/**
 * D-211 production lock of the coffee spend orchestrator (code constant, not
 * an environment value; same principle as the WP6 CLI lock). While false, a
 * locked environment (production / staging) or a Cloud Run service never
 * enables the flag, whatever the environment says. Changing it is a separate,
 * PO-approved code change. PO FIX 20: the one exception is the Play QA service
 * on its own QA database (`playQa`), never the production service.
 */
export const COFFEE_SPEND_PRODUCTION_ENABLED = false;

/**
 * REL-02B-1 — Fail-closed production energy authorization.
 * Requires exact production service identity (`oracly-api`), production
 * `(default)` Firestore database, `appEnv === 'production'`, and explicit
 * `ORACLY_ENERGY_PRODUCTION_ENABLED === 'true'`. Any other combination is
 * refused so a stray env flag can never open energy in the wrong environment.
 */
export function productionEnergyAuthorized(input: {
  serviceName: string | null;
  firestoreDatabaseId: string | null;
  appEnv: AppEnv;
  rawFlag: string | undefined;
}): boolean {
  if (input.rawFlag?.trim() !== 'true') return false;
  if (input.serviceName !== 'oracly-api') return false;
  if (input.appEnv !== 'production') return false;
  return input.firestoreDatabaseId === null || input.firestoreDatabaseId === '(default)';
}

/** Exactly 'true' opens the flag; the production lock always wins outside Play QA or explicit production authorization. */
export function coffeeSpendOrchestratorEnabled(input: {
  raw: string | undefined;
  locked: boolean;
  cloudRun: boolean;
  playQa?: boolean;
  productionAuthorized?: boolean;
}): boolean {
  if (input.raw?.trim() !== 'true') return false;
  if (input.playQa === true) return true;
  if (input.productionAuthorized === true) return true;
  if ((input.locked || input.cloudRun) && !COFFEE_SPEND_PRODUCTION_ENABLED) return false;
  return true;
}

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value == null || value.trim() === '') return fallback;
  const v = value.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(v)) return true;
  if (['0', 'false', 'no', 'off'].includes(v)) return false;
  return fallback;
}

function parseList(value: string | undefined, fallback: string[]): string[] {
  if (!value?.trim()) return [...fallback];
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? items : [...fallback];
}

function clampInt(
  value: string | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * The Play QA service must name its own database. Without this check a lost
 * FIRESTORE_DATABASE_ID would fall back to the production `(default)`
 * database. Other services keep today's behavior. The result never carries
 * the configured value.
 */
export function firestoreDatabaseProblem(input: {
  serviceName: string | null;
  rawDatabaseId: string | undefined;
}): 'missing' | 'qa_mismatch' | null {
  if (input.serviceName !== PLAY_QA_SERVICE && input.serviceName !== IOS_REVIEW_SERVICE) return null;
  const databaseId = nonEmpty(input.rawDatabaseId);
  if (databaseId === null) return 'missing';
  const expected = input.serviceName === PLAY_QA_SERVICE ? PLAY_QA_DATABASE_ID : IOS_REVIEW_DATABASE_ID;
  return databaseId === expected ? null : 'qa_mismatch';
}

/** Both Cloud Run hosts of the production service (stable and deterministic). */
const PRODUCTION_API_HOSTS = [new URL(STABLE_SERVICE_ORIGIN).hostname, PRODUCTION_DETERMINISTIC_HOST];

function productionApiHost(url: string | null): boolean {
  if (!url) return false;
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
    return PRODUCTION_API_HOSTS.some((p) => host === p || host.endsWith(`---${p}`));
  } catch {
    // Not a URL (no scheme, stray text): refuse if it still names a host.
    const text = url.toLowerCase();
    return PRODUCTION_API_HOSTS.some((p) => text.includes(p));
  }
}

/**
 * The Play QA service must not reach production storage, tasks or stores.
 * A set bucket, queue or task account must be QA's own; a task, audience or
 * RTDN URL may not name a production API host (stable, deterministic or
 * tagged; a custom domain is not known here); a Play JSON key or an Apple private key could settle a
 * real purchase, and ADC is the license-test path only with billing QA.
 * Unset values keep today's behavior (the feature stays off). Other services
 * are untouched. The result never carries the configured value.
 */
export function playQaIsolationProblem(input: {
  serviceName: string | null;
  stagingBucket: string | null;
  taskQueue: string | null;
  taskUrls: ReadonlyArray<string | null>;
  taskServiceAccount: string | null;
  playCredentials: boolean;
  playUseAdc: boolean;
  applePrivateKey: boolean;
  applePreferEnvironment?: 'Production' | 'Sandbox';
  billingQa: boolean;
}): 'storage' | 'task_queue' | 'task_target' | 'task_account' | 'store_credentials' | null {
  if (input.serviceName !== PLAY_QA_SERVICE && input.serviceName !== IOS_REVIEW_SERVICE) return null;
  const isIosReview = input.serviceName === IOS_REVIEW_SERVICE;
  const expectedBucket = isIosReview ? IOS_REVIEW_STAGING_BUCKET : PLAY_QA_STAGING_BUCKET;
  const expectedQueue = isIosReview ? IOS_REVIEW_TASK_QUEUE : PLAY_QA_TASK_QUEUE;
  const expectedAccount = isIosReview ? IOS_REVIEW_RUNTIME_ACCOUNT : PLAY_QA_RUNTIME_ACCOUNT;
  if (input.stagingBucket != null && input.stagingBucket !== expectedBucket) return 'storage';
  if (input.taskQueue != null && input.taskQueue !== expectedQueue) return 'task_queue';
  if (input.taskUrls.some(productionApiHost)) return 'task_target';
  if (input.taskServiceAccount != null
    && input.taskServiceAccount.toLowerCase() !== expectedAccount) return 'task_account';
  if (input.playCredentials || input.applePrivateKey) return 'store_credentials';
  if (isIosReview && input.applePreferEnvironment !== 'Sandbox') return 'store_credentials';
  if (input.playUseAdc && !input.billingQa) return 'store_credentials';
  return null;
}

function nonEmpty(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function resolveAuthMode(input: {
  locked: boolean;
  bypass: boolean;
  authRequired: boolean;
  jwtSecret: string | null;
  jwksUrl: string | null;
}): AuthMode {
  if (!input.locked && input.bypass) return 'bypass';
  if (input.jwksUrl) return 'jwks';
  if (input.jwtSecret) return 'hs256';
  if (input.locked) return 'fail_closed';
  if (!input.authRequired) return 'bypass';
  return 'opaque';
}

function parseJwksUrl(value: string | undefined, locked: boolean): string | null {
  const raw = nonEmpty(value);
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (locked && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function parseOptionalInt(value: string | undefined): number | null {
  if (value == null || value.trim() === '') return null;
  const n = Number.parseInt(value.trim(), 10);
  return Number.isFinite(n) ? n : null;
}
