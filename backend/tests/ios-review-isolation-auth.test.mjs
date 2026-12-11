/**
 * IOS-REL-02A & IOS-REL-02B — Permanent targeted acceptance tests for the
 * isolated Apple App Review Sandbox backend (`oracly-api-ios-review`) and
 * dual-factor authorization (server-side Firebase UID allowlist + active
 * Review Access grant).
 *
 * Run from `backend/`:
 *   npm run build && node --test tests/ios-review-isolation-auth.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { SignJWT } from 'jose';
import {
  isExactAppleReviewOrigin,
  parseAppleReviewOrigin,
  parseAppleReviewUidAllowlist,
  isAppleReviewIdentityAllowed,
} from '../dist/auth/apple-review-allowlist.js';
import { identityKeyFromSubject } from '../dist/auth/identity.js';
import {
  loadConfig,
  firestoreDatabaseProblem,
  playQaIsolationProblem,
} from '../dist/config.js';
import {
  resolveFirestoreTarget,
  IOS_REVIEW_SERVICE,
  IOS_REVIEW_DATABASE_ID,
  PLAY_QA_SERVICE,
  PLAY_QA_DATABASE_ID,
  PRODUCTION_SERVICE,
  PRODUCTION_DATABASE_ID,
} from '../dist/firestore-target-policy.js';
import {
  assertFirestoreStartupTarget,
  readFirestoreEnvSnapshot,
} from '../dist/firestore-target-startup-gate.js';
import { energyLedgerTarget } from '../dist/energy/verifiers/energy-ledger-target.js';
import { appleEnergyAllowedEnvironment } from '../dist/energy/verifiers/apple-energy-verifier.js';
import { createEnergyStorePacks } from '../dist/routes/energy-wallet-wiring.js';
import { buildServer } from '../dist/server.js';
import { wireAiConsent } from '../dist/privacy/ai-consent-wiring.js';
import { registerEnergyWalletRoutes } from '../dist/routes/energy-wallet.js';
import {
  HELD_RECONCILE_PATH,
  registerQaSchedulerWorkerRoutes,
} from '../dist/routes/qa-scheduler-workers.js';
import {
  IOS_REVIEW_GRANT_EXEMPT_PATHS,
  registerReviewAccessRoutes,
  reviewAccessPolicy,
} from '../dist/routes/review-access.js';
import {
  ReviewAccessRepository,
  reviewCodeHash,
} from '../dist/review/review-access-repository.js';
import { MemoryDocumentStore } from '../dist/reading/memory-document-store.js';
import {
  createQaHeldReconcileWorker,
  APPROVED_PILOT_ENERGY_COST_TABLE,
} from '../dist/reading/coffee-spend-port-resolver.js';
import { createCoffeeSpendProtectedAdapters } from '../dist/energy/orchestrator/adapters/index.js';
import {
  IOS_REVIEW_STAGING_BUCKET,
  IOS_REVIEW_TASK_QUEUE,
  IOS_REVIEW_RUNTIME_ACCOUNT,
  PLAY_QA_STAGING_BUCKET,
  PLAY_QA_TASK_QUEUE,
  PLAY_QA_RUNTIME_ACCOUNT,
} from '../dist/reading/reading-billing-qa.js';

const JWT_SECRET = 'ios-rel-02b-test-secret-at-least-32-bytes-long';
const REVIEW_CODE = 'ORACLY-IOS-REVIEW-2026-DUAL-AUTH';
const REVIEW_HASH = reviewCodeHash(REVIEW_CODE);
const ALLOWED_UID = 'appleReviewerUid2026001';
const OTHER_UID = 'normalFirebaseUser2026002';

async function signJwt(sub, config) {
  let builder = new SignJWT({ sub })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('10m');
  if (config.jwtIssuer) builder = builder.setIssuer(config.jwtIssuer);
  if (config.jwtAudience) builder = builder.setAudience(config.jwtAudience);
  return builder.sign(new TextEncoder().encode(JWT_SECRET));
}

function makeQueryableStore() {
  const store = new MemoryDocumentStore();
  const origCollection = store.collection.bind(store);
  store.collection = (name) => {
    const col = origCollection(name);
    col.where = () => ({
      orderBy() { return this; },
      limit() { return this; },
      startAfter() { return this; },
      async get() { return { docs: [] }; },
    });
    return col;
  };
  return store;
}

function configureIosReviewEnv(allowedUids) {
  process.env.APP_ENV = 'production';
  process.env.NODE_ENV = 'production';
  process.env.K_SERVICE = IOS_REVIEW_SERVICE;
  process.env.FIREBASE_PROJECT_ID = 'oracly-7f613';
  process.env.FIRESTORE_DATABASE_ID = IOS_REVIEW_DATABASE_ID;
  process.env.APPLE_IAP_ENVIRONMENT = 'sandbox';
  process.env.APPLE_BUNDLE_ID = 'app.oracly';
  process.env.APPLE_APP_APPLE_ID = '6812580786';
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.REVIEW_ACCESS_ENABLED = 'true';
  process.env.REVIEW_ACCESS_TTL_DAYS = '1';
  process.env.REVIEW_ACCESS_CODE_HASHES = REVIEW_HASH;
  process.env.ORACLY_COFFEE_SPEND_ORCHESTRATOR = 'true';
  process.env.READING_STAGING_BUCKET = IOS_REVIEW_STAGING_BUCKET;
  process.env.READING_TASK_QUEUE = IOS_REVIEW_TASK_QUEUE;
  process.env.READING_TASK_SERVICE_ACCOUNT = IOS_REVIEW_RUNTIME_ACCOUNT;
  process.env.AI_DAILY_SPEND_CAP_USD = '1';
  process.env.ORACLY_COFFEE_BUDGET_ADMISSION_CEILING_USD = '0.10';
  if (allowedUids === undefined) {
    delete process.env.APPLE_REVIEW_ALLOWED_UIDS;
  } else {
    process.env.APPLE_REVIEW_ALLOWED_UIDS = allowedUids;
  }
  delete process.env.FIRESTORE_EMULATOR_HOST;
  delete process.env.GOOGLE_CLOUD_UNIVERSE_DOMAIN;
}

test('IOS-REL-02B: parseAppleReviewUidAllowlist is default-closed and rejects malformed/oversized inputs', () => {
  assert.equal(parseAppleReviewUidAllowlist(undefined).size, 0);
  assert.equal(parseAppleReviewUidAllowlist('').size, 0);
  assert.equal(parseAppleReviewUidAllowlist('   ,  ').size, 0);
  assert.equal(parseAppleReviewUidAllowlist('short').size, 0);
  assert.equal(parseAppleReviewUidAllowlist(`${ALLOWED_UID},bad uid with spaces`).size, 0);
  const elevenUids = Array.from({ length: 11 }, (_, i) => `validUidNumber000${i}`).join(',');
  assert.equal(parseAppleReviewUidAllowlist(elevenUids).size, 0);

  const valid = parseAppleReviewUidAllowlist(` ${ALLOWED_UID} , secondValidUid2026 `);
  assert.equal(valid.size, 2);
  assert.equal(isAppleReviewIdentityAllowed(identityKeyFromSubject(ALLOWED_UID), valid), true);
  assert.equal(isAppleReviewIdentityAllowed(identityKeyFromSubject(OTHER_UID), valid), false);
  assert.equal(isAppleReviewIdentityAllowed(null, valid), false);
});

test('IOS-REL-02A: fail-closed service/database/environment isolation matrix', () => {
  assert.equal(resolveFirestoreTarget({
    context: 'qa', appEnv: 'production', nodeEnv: 'production',
    cloudRunService: IOS_REVIEW_SERVICE, cloudRunJob: null,
    projectId: 'oracly-7f613', databaseId: IOS_REVIEW_DATABASE_ID, emulatorHost: null,
  }).ok, true);
  assert.equal(resolveFirestoreTarget({
    context: 'production', appEnv: 'production', nodeEnv: 'production',
    cloudRunService: PRODUCTION_SERVICE, cloudRunJob: null,
    projectId: 'oracly-7f613', databaseId: PRODUCTION_DATABASE_ID, emulatorHost: null,
  }).ok, true);
  assert.equal(resolveFirestoreTarget({
    context: 'qa', appEnv: 'production', nodeEnv: 'production',
    cloudRunService: PLAY_QA_SERVICE, cloudRunJob: null,
    projectId: 'oracly-7f613', databaseId: PLAY_QA_DATABASE_ID, emulatorHost: null,
  }).ok, true);

  // Cross-pairings refused
  assert.equal(resolveFirestoreTarget({
    context: 'qa', appEnv: 'production', nodeEnv: 'production',
    cloudRunService: IOS_REVIEW_SERVICE, cloudRunJob: null,
    projectId: 'oracly-7f613', databaseId: PRODUCTION_DATABASE_ID, emulatorHost: null,
  }).ok, false);
  assert.equal(resolveFirestoreTarget({
    context: 'qa', appEnv: 'production', nodeEnv: 'production',
    cloudRunService: IOS_REVIEW_SERVICE, cloudRunJob: null,
    projectId: 'oracly-7f613', databaseId: PLAY_QA_DATABASE_ID, emulatorHost: null,
  }).ok, false);
  assert.equal(resolveFirestoreTarget({
    context: 'production', appEnv: 'production', nodeEnv: 'production',
    cloudRunService: PRODUCTION_SERVICE, cloudRunJob: null,
    projectId: 'oracly-7f613', databaseId: IOS_REVIEW_DATABASE_ID, emulatorHost: null,
  }).ok, false);

  assert.equal(firestoreDatabaseProblem({ serviceName: IOS_REVIEW_SERVICE, rawDatabaseId: undefined }), 'missing');
  assert.equal(firestoreDatabaseProblem({ serviceName: IOS_REVIEW_SERVICE, rawDatabaseId: PLAY_QA_DATABASE_ID }), 'qa_mismatch');
  assert.equal(firestoreDatabaseProblem({ serviceName: IOS_REVIEW_SERVICE, rawDatabaseId: IOS_REVIEW_DATABASE_ID }), null);

  assert.equal(playQaIsolationProblem({
    serviceName: IOS_REVIEW_SERVICE, stagingBucket: PLAY_QA_STAGING_BUCKET,
    taskQueue: IOS_REVIEW_TASK_QUEUE, taskUrls: [], taskServiceAccount: IOS_REVIEW_RUNTIME_ACCOUNT,
    playCredentials: false, playUseAdc: false, applePrivateKey: false, applePreferEnvironment: 'Sandbox', billingQa: false,
  }), 'storage');
  assert.equal(playQaIsolationProblem({
    serviceName: IOS_REVIEW_SERVICE, stagingBucket: IOS_REVIEW_STAGING_BUCKET,
    taskQueue: PLAY_QA_TASK_QUEUE, taskUrls: [], taskServiceAccount: IOS_REVIEW_RUNTIME_ACCOUNT,
    playCredentials: false, playUseAdc: false, applePrivateKey: false, applePreferEnvironment: 'Sandbox', billingQa: false,
  }), 'task_queue');
  assert.equal(playQaIsolationProblem({
    serviceName: IOS_REVIEW_SERVICE, stagingBucket: IOS_REVIEW_STAGING_BUCKET,
    taskQueue: IOS_REVIEW_TASK_QUEUE, taskUrls: [], taskServiceAccount: PLAY_QA_RUNTIME_ACCOUNT,
    playCredentials: false, playUseAdc: false, applePrivateKey: false, applePreferEnvironment: 'Sandbox', billingQa: false,
  }), 'task_account');
  assert.equal(playQaIsolationProblem({
    serviceName: IOS_REVIEW_SERVICE, stagingBucket: IOS_REVIEW_STAGING_BUCKET,
    taskQueue: IOS_REVIEW_TASK_QUEUE, taskUrls: [], taskServiceAccount: IOS_REVIEW_RUNTIME_ACCOUNT,
    playCredentials: false, playUseAdc: false, applePrivateKey: false, applePreferEnvironment: 'Production', billingQa: false,
  }), 'store_credentials');

  assert.equal(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' }), 'Sandbox');
  assert.equal(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Production', ledgerTarget: 'qa' }), null);
  assert.equal(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Production', ledgerTarget: 'production' }), 'Production');
  assert.equal(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Sandbox', ledgerTarget: 'production' }), null);
});

test('IOS-REL-02B: dual-factor authorization (UID allowlist + active Review Access grant, expiry, spoofing, internal routes)', async () => {
  configureIosReviewEnv(ALLOWED_UID);
  const s0 = readFirestoreEnvSnapshot(process.env);
  const config = loadConfig(process.env);
  const target = assertFirestoreStartupTarget({ snapshot: s0, config, recheck: readFirestoreEnvSnapshot(process.env) });
  assert.equal(target.context, 'qa');
  assert.equal(target.databaseId, IOS_REVIEW_DATABASE_ID);
  assert.equal(energyLedgerTarget(config), 'qa');

  let nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const clock = { now: () => new Date(nowMs) };
  const store = makeQueryableStore();
  const realWiredPacks = createEnergyStorePacks(config, store, clock);
  assert.ok(realWiredPacks.packs !== null);

  const reviewRepo = new ReviewAccessRepository(store, reviewAccessPolicy(config));
  const heldWorker = createQaHeldReconcileWorker(
    {
      costTable: APPROVED_PILOT_ENERGY_COST_TABLE,
      firstFreePolicy: 'oncePerAccountPilot',
      weeklyFreeKinds: new Set(['coffee']),
      protectedAdapters: createCoffeeSpendProtectedAdapters,
    },
    store,
    clock,
  );
  const aiConsentRecords = wireAiConsent(config, store, undefined);

  // Build server with offline HS256 auth while keeping real frozen `config` for energy wallet
  const httpConfig = Object.freeze({ ...config, authMode: 'hs256', jwksUrl: null, jwtSecret: JWT_SECRET });
  const app = await buildServer({
    config: httpConfig,
    logger: false,
    aiConsentRecords: aiConsentRecords ?? undefined,
    appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) },
    entitlementRepository: {
      getBinding: async () => null,
      claimPurchase: async () => ({ status: 'claimed' }),
      updateBindingStatus: async () => {},
    },
    readingClock: clock,
    registerReviewAccess: (routeApp, routeConfig, deps) =>
      registerReviewAccessRoutes(routeApp, routeConfig, {
        appCheck: deps.appCheck,
        repository: reviewRepo,
        clock: deps.clock,
        sharedWindowStore: deps.sharedWindowStore,
      }),
    iosReviewAccessActive: (identityKey, ms) => reviewRepo.isActive(identityKey, ms),
    iosReviewGrantExemptPaths: IOS_REVIEW_GRANT_EXEMPT_PATHS,
    registerEnergyWallet: async (routeApp, _routeConfig, deps) => {
      await registerEnergyWalletRoutes(routeApp, httpConfig, {
        firestore: store,
        appCheck: deps.appCheck,
        clock,
        sharedWindowStore: deps.sharedWindowStore,
      });
      await registerQaSchedulerWorkerRoutes(
        routeApp,
        config,
        { firestore: store, packs: realWiredPacks.packs, heldWorker },
        async (req) => req.headers['x-test-oidc'] === 'valid',
      );
    },
  });

  const allowedToken = await signJwt(ALLOWED_UID, httpConfig);
  const otherToken = await signJwt(OTHER_UID, httpConfig);

  // 1. Health open; unauthenticated -> 401
  assert.equal((await app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/v1/energy/balance' })).statusCode, 401);

  // 2. Wrong UID -> 403 on balance, purchase, AND even /v1/review-access/activate (plus client spoofing headers ignored)
  const spoofHeaders = {
    authorization: `Bearer ${otherToken}`,
    'x-apple-review': 'true',
    'x-review-uid': ALLOWED_UID,
    'x-forwarded-user': ALLOWED_UID,
  };
  assert.equal((await app.inject({ method: 'GET', url: '/v1/energy/balance', headers: spoofHeaders })).statusCode, 403);
  assert.equal((await app.inject({
    method: 'POST', url: '/v1/review-access/activate',
    headers: spoofHeaders,
    payload: { code: REVIEW_CODE },
  })).statusCode, 403);

  // 3. Allowlisted UID WITHOUT Review Access grant -> 403 on /v1/energy/balance
  assert.equal((await app.inject({
    method: 'GET', url: '/v1/energy/balance',
    headers: { authorization: `Bearer ${allowedToken}` },
  })).statusCode, 403);

  // 4. Allowlisted UID activates Review Access grant -> 200 granted: true
  const actRes = await app.inject({
    method: 'POST', url: '/v1/review-access/activate',
    headers: { authorization: `Bearer ${allowedToken}` },
    payload: { code: REVIEW_CODE },
  });
  assert.equal(actRes.statusCode, 200);
  assert.equal(actRes.json().granted, true);

  // 5. BOTH factors satisfied -> /v1/energy/balance passes review gate (200 or 503 if ledger not bound, never 401/403)
  const allowedBal = await app.inject({
    method: 'GET', url: '/v1/energy/balance',
    headers: { authorization: `Bearer ${allowedToken}` },
  });
  assert.ok(allowedBal.statusCode !== 401 && allowedBal.statusCode !== 403, `expected authorized access, got ${allowedBal.statusCode}`);

  // 6. Expired grant (advance clock past 1-day TTL) -> 403 Forbidden!
  nowMs += 2 * 86_400_000;
  assert.equal((await app.inject({
    method: 'GET', url: '/v1/energy/balance',
    headers: { authorization: `Bearer ${allowedToken}` },
  })).statusCode, 403);

  // 7. Internal Scheduler OIDC route preserved (not blocked by reviewer UID gate)
  assert.equal((await app.inject({ method: 'POST', url: HELD_RECONCILE_PATH, payload: {} })).statusCode, 401);
  assert.equal((await app.inject({
    method: 'POST', url: HELD_RECONCILE_PATH,
    headers: { 'x-test-oidc': 'valid' },
    payload: {},
  })).statusCode, 200);

  // 8. Apple ASSN V2 notification route preserved (reaches its own handler, never blocked by 403 UID gate)
  // IOS-REL-06A — the real route is /v1/billing/fortune-packs/notifications/apple (plural "packs").
  // An empty body must be answered by the route's own handler (401 rejected/invalid_notification),
  // not by the review gate (403 forbidden / 401 unauthorized error envelope) and not by a 404.
  const appleNoticeRes = await app.inject({
    method: 'POST', url: '/v1/billing/fortune-packs/notifications/apple',
    payload: {},
  });
  assert.notEqual(appleNoticeRes.statusCode, 403, 'Apple notification route must use its own JWS auth, not reviewer UID gate');
  assert.equal(appleNoticeRes.statusCode, 401, `expected the notification handler's own rejection, got ${appleNoticeRes.statusCode}`);
  assert.deepEqual(appleNoticeRes.json(), { status: 'rejected', reason: 'invalid_notification' });

  await app.close();
});

test('IOS-REL-02B: missing APPLE_REVIEW_ALLOWED_UIDS denies everyone (fail-closed) while Google Play Review Access on non-review service is unchanged', async () => {
  // Missing allowlist on oracly-api-ios-review -> 403 even with valid UID + active grant
  configureIosReviewEnv(undefined);
  const reviewCfg = loadConfig(process.env);
  assert.equal(reviewCfg.appleReviewAllowedIdentityKeys.size, 0);
  const store = makeQueryableStore();
  const clock = { now: () => new Date('2026-12-10T12:00:00.000Z') };
  const reviewRepo = new ReviewAccessRepository(store, reviewAccessPolicy(reviewCfg));
  const httpReviewCfg = Object.freeze({ ...reviewCfg, authMode: 'hs256', jwksUrl: null, jwtSecret: JWT_SECRET });
  const reviewApp = await buildServer({
    config: httpReviewCfg,
    logger: false,
    aiConsentRecords: wireAiConsent(reviewCfg, store, undefined) ?? undefined,
    appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) },
    entitlementRepository: {
      getBinding: async () => null,
      claimPurchase: async () => ({ status: 'claimed' }),
      updateBindingStatus: async () => {},
    },
    readingClock: clock,
    registerReviewAccess: (routeApp, routeConfig, deps) =>
      registerReviewAccessRoutes(routeApp, routeConfig, {
        appCheck: deps.appCheck,
        repository: reviewRepo,
        clock: deps.clock,
        sharedWindowStore: deps.sharedWindowStore,
      }),
    iosReviewAccessActive: async () => true,
    iosReviewGrantExemptPaths: IOS_REVIEW_GRANT_EXEMPT_PATHS,
  });
  const token = await signJwt(ALLOWED_UID, httpReviewCfg);
  assert.equal((await reviewApp.inject({
    method: 'POST', url: '/v1/review-access/activate',
    headers: { authorization: `Bearer ${token}` },
    payload: { code: REVIEW_CODE },
  })).statusCode, 403);
  await reviewApp.close();

  // Google Play Review Access on production `oracly-api` (iosReviewService=false) stays unchanged without APPLE_REVIEW_ALLOWED_UIDS
  const prodCfg = Object.freeze({
    ...httpReviewCfg,
    iosReviewService: false,
    playQaService: false,
    appleReviewAllowedIdentityKeys: new Set(),
  });
  const playApp = await buildServer({
    config: prodCfg,
    logger: false,
    aiConsentRecords: wireAiConsent(prodCfg, store, undefined) ?? undefined,
    appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) },
    entitlementRepository: {
      getBinding: async () => null,
      claimPurchase: async () => ({ status: 'claimed' }),
      updateBindingStatus: async () => {},
    },
    readingClock: clock,
    registerReviewAccess: (routeApp, routeConfig, deps) =>
      registerReviewAccessRoutes(routeApp, routeConfig, {
        appCheck: deps.appCheck,
        repository: reviewRepo,
        clock: deps.clock,
        sharedWindowStore: deps.sharedWindowStore,
      }),
  });
  const playReviewerToken = await signJwt('googlePlayReviewer999', prodCfg);
  const playAct = await playApp.inject({
    method: 'POST', url: '/v1/review-access/activate',
    headers: { authorization: `Bearer ${playReviewerToken}` },
    payload: { code: REVIEW_CODE },
  });
  assert.equal(playAct.statusCode, 200);
  assert.equal(playAct.json().granted, true);
  assert.equal(playAct.json().reviewSessionOrigin, undefined);
  await playApp.close();
});

test('IOS-REL-03: parseAppleReviewOrigin enforces strict HTTPS allowlist for oracly-api-ios-review only', () => {
  assert.equal(
    parseAppleReviewOrigin('https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app'),
    'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app',
  );
  assert.equal(
    parseAppleReviewOrigin('https://ORACLY-API-IOS-REVIEW-uya7zqzwra-ew.a.run.app/'),
    'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app',
  );
  assert.equal(parseAppleReviewOrigin('http://oracly-api-ios-review-uya7zqzwra-ew.a.run.app'), null);
  assert.equal(parseAppleReviewOrigin('https://oracly-api-uya7zqzwra-ew.a.run.app'), null);
  assert.equal(parseAppleReviewOrigin('https://ios---oracly-api-uya7zqzwra-ew.a.run.app'), null);
  assert.equal(parseAppleReviewOrigin('https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app'), null);
  assert.equal(parseAppleReviewOrigin('https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app/v1'), null);
  assert.equal(parseAppleReviewOrigin('https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app?x=1'), null);
  assert.equal(parseAppleReviewOrigin('https://evil.example.com'), null);
  assert.equal(parseAppleReviewOrigin(''), null);
  assert.equal(parseAppleReviewOrigin(undefined), null);
  // Exact configured origin match: unconfigured -> closed; different Cloud Run host -> rejected
  const configured = 'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app';
  assert.equal(isExactAppleReviewOrigin(configured, configured), true);
  assert.equal(isExactAppleReviewOrigin('https://oracly-api-ios-review-other12345-ew.a.run.app', configured), false);
  assert.equal(isExactAppleReviewOrigin(configured, null), false);
  assert.equal(isExactAppleReviewOrigin(configured, ''), false);
});

test('IOS-REL-03: production emits reviewSessionOrigin ONLY for allowlisted Apple UID and zero-loop bootstrap succeeds', async () => {
  const REVIEW_ORIGIN = 'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app';
  const nowMs = Date.parse('2026-12-10T12:00:00.000Z');
  const clock = { now: () => new Date(nowMs) };
  configureIosReviewEnv(ALLOWED_UID);
  const baseCfg = loadConfig({
    ...process.env,
    APPLE_REVIEW_ORIGIN: REVIEW_ORIGIN,
  });
  const prodCfg = Object.freeze({
    ...baseCfg,
    authMode: 'hs256',
    jwksUrl: null,
    jwtSecret: JWT_SECRET,
    iosReviewService: false,
    playQaService: false,
  });
  const isoCfg = Object.freeze({
    ...baseCfg,
    authMode: 'hs256',
    jwksUrl: null,
    jwtSecret: JWT_SECRET,
    iosReviewService: true,
    playQaService: false,
  });
  const prodStore = makeQueryableStore();
  const isoStore = makeQueryableStore();
  const prodReviewRepo = new ReviewAccessRepository(prodStore, reviewAccessPolicy(prodCfg));
  const isoReviewRepo = new ReviewAccessRepository(isoStore, reviewAccessPolicy(isoCfg));

  const makeApp = (cfg, repo, store) =>
    buildServer({
      config: cfg,
      logger: false,
      aiConsentRecords: wireAiConsent(cfg, store, undefined) ?? undefined,
      appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) },
      entitlementRepository: {
        getBinding: async () => null,
        claimPurchase: async () => ({ status: 'claimed' }),
        updateBindingStatus: async () => {},
      },
      readingClock: clock,
      iosReviewAccessActive: (identityKey, ms) => repo.isActive(identityKey, ms),
      iosReviewGrantExemptPaths: IOS_REVIEW_GRANT_EXEMPT_PATHS,
      registerReviewAccess: (routeApp, routeConfig, deps) =>
        registerReviewAccessRoutes(routeApp, routeConfig, {
          appCheck: deps.appCheck,
          repository: repo,
          clock: deps.clock,
          sharedWindowStore: deps.sharedWindowStore,
        }),
    });

  const prodApp = await makeApp(prodCfg, prodReviewRepo, prodStore);
  const isoApp = await makeApp(isoCfg, isoReviewRepo, isoStore);
  try {
    const allowedToken = await signJwt(ALLOWED_UID, prodCfg);
    const playToken = await signJwt('googlePlayReviewer999', prodCfg);

    // 1. Google Play reviewer on production -> granted, NO reviewSessionOrigin.
    const playAct = await prodApp.inject({
      method: 'POST', url: '/v1/review-access/activate',
      headers: { authorization: `Bearer ${playToken}` },
      payload: { code: REVIEW_CODE },
    });
    assert.equal(playAct.statusCode, 200);
    assert.equal(playAct.json().granted, true);
    assert.equal(playAct.json().reviewSessionOrigin, undefined);

    const playStatus = await prodApp.inject({
      method: 'GET', url: '/v1/review-access/status',
      headers: { authorization: `Bearer ${playToken}` },
    });
    assert.equal(playStatus.statusCode, 200);
    assert.equal(playStatus.json().active, true);
    assert.equal(playStatus.json().reviewSessionOrigin, undefined);

    // 2. Allowlisted Apple reviewer on production -> granted WITH reviewSessionOrigin.
    const appleProdAct = await prodApp.inject({
      method: 'POST', url: '/v1/review-access/activate',
      headers: { authorization: `Bearer ${allowedToken}` },
      payload: { code: REVIEW_CODE },
    });
    assert.equal(appleProdAct.statusCode, 200);
    assert.equal(appleProdAct.json().granted, true);
    assert.equal(appleProdAct.json().reviewSessionOrigin, REVIEW_ORIGIN);

    // 3. Zero-loop bootstrap: client mirrors activate(code) to isolated review service.
    const appleIsoAct = await isoApp.inject({
      method: 'POST', url: '/v1/review-access/activate',
      headers: { authorization: `Bearer ${allowedToken}` },
      payload: { code: REVIEW_CODE },
    });
    assert.equal(appleIsoAct.statusCode, 200);
    assert.equal(appleIsoAct.json().granted, true);
    // Isolated service itself never re-emits reviewSessionOrigin (no loop).
    assert.equal(appleIsoAct.json().reviewSessionOrigin, undefined);

    // 4. Subsequent protected call on isolated review service succeeds immediately.
    const isoConsent = await isoApp.inject({
      method: 'GET', url: '/v1/user/ai-consent',
      headers: { authorization: `Bearer ${allowedToken}` },
    });
    assert.notEqual(isoConsent.statusCode, 403);

    // 5. Status check on production re-emits reviewSessionOrigin for cold-start re-routing.
    const appleProdStatus = await prodApp.inject({
      method: 'GET', url: '/v1/review-access/status',
      headers: { authorization: `Bearer ${allowedToken}` },
    });
    assert.equal(appleProdStatus.statusCode, 200);
    assert.equal(appleProdStatus.json().active, true);
    assert.equal(appleProdStatus.json().reviewSessionOrigin, REVIEW_ORIGIN);
  } finally {
    await prodApp.close();
    await isoApp.close();
  }
});
