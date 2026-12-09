/**
 * REL-03 — Production energy wallet, Play purchase delivery/recovery, SSV probe,
 * ad-activation gating, existing-rights preservation, and isolation acceptance tests.
 * LOCAL SYNTHETIC ONLY — no live network, no OpenAI, no real Play/AdMob calls.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createSign, generateKeyPairSync } from 'node:crypto';
import { SignJWT } from 'jose';
import { loadConfig } from '../src/config.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { JwksAuthenticationService } from '../src/auth/jwt-jwks.js';
import { Hs256AuthenticationService } from '../src/auth/jwt-hs256.js';
import { ADMOB_SSV_PROBE } from '../src/ads/admob-ssv.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import { LIVE_PROJECT_ID, PLAY_QA_DATABASE_ID, PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import { assertFirestoreStartupTarget, readFirestoreEnvSnapshot } from '../src/firestore-target-startup-gate.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { registerEnergyWalletRoutes } from '../src/routes/energy-wallet.js';
import { createEnergyStoreNotices, createEnergyWallet } from '../src/routes/energy-wallet-wiring.js';
import {
  ENERGY_PENDING_CONSUME_PATH,
  HELD_RECONCILE_PATH,
  registerQaSchedulerWorkerRoutes,
} from '../src/routes/qa-scheduler-workers.js';
import { buildServer } from '../src/server.js';

const ANDROID_UNIT = 'ca-app-pub-8094570449180229/6322159208';
const JWT_SECRET_STR = 'rel03-synthetic-jwt-secret-0123456789abcdef';
const JWT_SECRET = new TextEncoder().encode(JWT_SECRET_STR);
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PUBLIC_PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const signSsv = (content: string) => createSign('SHA256').update(content).sign(privateKey).toString('base64url');

async function bearerFor(sub: string): Promise<string> {
  return new SignJWT({ firebase: { sign_in_provider: 'google.com' } })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(sub)
    .setIssuer(`https://securetoken.google.com/${LIVE_PROJECT_ID}`)
    .setAudience(LIVE_PROJECT_ID)
    .setIssuedAt()
    .setExpirationTime('10m')
    .sign(JWT_SECRET);
}

const PROD_BASE_ENV: Record<string, string> = {
  APP_ENV: 'production',
  NODE_ENV: 'production',
  K_SERVICE: PRODUCTION_SERVICE,
  FIREBASE_PROJECT_ID: LIVE_PROJECT_ID,
  AUTH_MODE: 'jwt',
  AUTH_JWT_SECRET: JWT_SECRET_STR,
  GOOGLE_PLAY_PACKAGE_NAME: 'com.oracly.app',
  GOOGLE_PLAY_USE_ADC: 'true',
  OPENAI_API_KEY: '',
  OPENAI_VISION: 'false',
  ORACLY_ENERGY_AD_UNIT_IDS: ANDROID_UNIT,
  ORACLY_ENERGY_AD_CLAIM_SECRET: 'rel03-synthetic-prod-energy-claim-secret-0123456789',
  ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP: '100',
  ORACLY_ENERGY_AD_START_WINDOW_MS: '600000',
  ORACLY_ENERGY_AD_CALLBACK_WINDOW_MS: '1800000',
  ORACLY_ENERGY_AD_RATE_MAX: '10',
  ORACLY_ENERGY_AD_RATE_WINDOW_MS: '3600000',
};

function withEnv<T>(overrides: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const prev = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(overrides)) {
    prev.set(k, process.env[k]);
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return fn().finally(() => {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

describe('REL-03 production wallet wiring acceptance', () => {
  it('wires production balance, Play packs/recovery, SSV probe (200 / 0 credit), closed ad-attempts (503), and both schedulers', async () => {
    const store = new MemoryDocumentStore();
    const owner = identityKeyFromSubject('rel03-prod-user');
    const sourceRef = 'synthetic\0rel03-existing-balance';
    const lotId = lotIdFor('purchase', sourceRef);
    await store.runTransaction(async (tx) => {
      tx.set(store.collection('energyLots').doc(lotId), {
        schemaVersion: 2, lotId, identityKey: owner, ownerRemoved: false, source: 'purchase',
        sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: 45, remaining: 45, reserved: 0,
        committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
      });
      tx.set(store.collection('energyBalances').doc(balanceId(owner)), {
        schemaVersion: 1, identityKey: owner, available: 45, reserved: 0,
        openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
        version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
      });
    });

    const origFetch = globalThis.fetch;
    const origJwksFromUrl = JwksAuthenticationService.fromUrl;
    JwksAuthenticationService.fromUrl = ((_url: string, opts: Parameters<typeof JwksAuthenticationService.fromUrl>[1]) =>
      new Hs256AuthenticationService(JWT_SECRET, opts) as never) as typeof JwksAuthenticationService.fromUrl;
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ keys: [{ keyId: 3335741209, pem: PUBLIC_PEM }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    try {
      await withEnv(
        {
          APP_ENV: 'production',
          NODE_ENV: 'production',
          K_SERVICE: PRODUCTION_SERVICE,
          FIREBASE_PROJECT_ID: LIVE_PROJECT_ID,
          FIRESTORE_DATABASE_ID: undefined,
          FIRESTORE_EMULATOR_HOST: undefined,
          ORACLY_ENERGY_PRODUCTION_ENABLED: 'false',
          ORACLY_ENERGY_ADS_PRODUCTION_ENABLED: 'false',
        },
        async () => {
          const config = loadConfig({
            ...PROD_BASE_ENV,
            ORACLY_ENERGY_PRODUCTION_ENABLED: 'false',
            ORACLY_ENERGY_ADS_PRODUCTION_ENABLED: 'false',
          } as NodeJS.ProcessEnv);
          assert.equal(config.coffeeSpendOrchestratorEnabled, false);

          assertFirestoreStartupTarget({
            snapshot: readFirestoreEnvSnapshot(process.env),
            config,
            recheck: readFirestoreEnvSnapshot(process.env),
          });

          const clock = { now: () => new Date('2026-12-09T21:15:00Z'), nowMs: () => Date.parse('2026-12-09T21:15:00Z') };
          const wallet = createEnergyWallet(config, {
            firestore: store as never,
            clock: clock as never,
            rateLimiter: null,
          });
          assert.ok(wallet.ledger !== null, 'production ledger must be wired');
          assert.ok(wallet.packs !== null, 'production Play/Apple packs service must be wired');
          assert.ok(wallet.ssv !== null, 'production SSV boundary must be wired');
          assert.equal(wallet.rewards.enabled, true);

          const app = await buildServer({
            config,
            appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) } as never,
            aiConsentRecords: { get: async () => null, save: async () => {} } as never,
            registerReviewAccess: async () => {},
            registerEnergyWallet: async (routeApp, routeConfig, deps) => {
              await registerEnergyWalletRoutes(routeApp, routeConfig, {
                firestore: store as never,
                appCheck: deps.appCheck,
                clock: clock as never,
                sharedWindowStore: { consume: async () => true } as never,
              });
              const emptyQuery = {
                where: () => emptyQuery,
                orderBy: () => emptyQuery,
                startAfter: () => emptyQuery,
                limit: () => emptyQuery,
                get: async () => ({ docs: [] }),
              };
              await registerQaSchedulerWorkerRoutes(
                routeApp,
                routeConfig,
                {
                  firestore: { collection: () => emptyQuery } as never,
                  packs: wallet.packs,
                  heldWorker: {
                    runBatch: async () => ({ scanned: 0, items: [], nextCursor: null }),
                  },
                },
                async (req) => req.headers.authorization === 'Bearer valid-oidc',
              );
            },
          });

          const jwt = await bearerFor('rel03-prod-user');
          const authHeaders = { authorization: `Bearer ${jwt}` };

          // 1. Production balance read
          const balRes = await app.inject({ method: 'GET', url: '/v1/energy/balance', headers: authHeaders });
          assert.equal(balRes.statusCode, 200);
          const balJson = balRes.json() as { success: boolean; data: { available: number; reserved: number } };
          assert.equal(balJson.success, true);
          assert.equal(balJson.data.available, 45);
          assert.equal(balJson.data.reserved, 0);

          // 2. Play purchase delivery & recovery routes are wired (invalid request -> 400, NOT 503 noConfiguration)
          const buyRes = await app.inject({ method: 'POST', url: '/v1/energy/purchases', headers: authHeaders, payload: {} });
          assert.equal(buyRes.statusCode, 400);
          const recRes = await app.inject({ method: 'POST', url: '/v1/energy/purchases/recover', headers: authHeaders, payload: {} });
          assert.equal(recRes.statusCode, 400);

          // 3. Ad activation OFF -> new ad-attempt refused with 503
          const attRes = await app.inject({
            method: 'POST',
            url: '/v1/energy/ad-attempts',
            headers: authHeaders,
            payload: { adUnitId: ANDROID_UNIT },
          });
          assert.equal(attRes.statusCode, 503);

          // 4. Valid SSV probe -> HTTP 200 with ZERO energy credited
          const probeQuery = `ad_network=5450213213286189855&ad_unit=6322159208&custom_data=${ADMOB_SSV_PROBE}&reward_amount=5&reward_item=Energy&timestamp=1796850891736&transaction_id=123456789`;
          const sig = signSsv(probeQuery);
          const probeRes = await app.inject({
            method: 'GET',
            url: `/v1/energy/ad-ssv?${probeQuery}&signature=${encodeURIComponent(sig)}&key_id=3335741209`,
          });
          assert.equal(probeRes.statusCode, 200);
          assert.equal(probeRes.body, 'ok');
          const afterBal = await app.inject({ method: 'GET', url: '/v1/energy/balance', headers: authHeaders });
          assert.equal((afterBal.json() as { data: { available: number } }).data.available, 45);

          // 5. Both Scheduler routes preserved: 401 unauth, 200 auth
          assert.equal((await app.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH, payload: {} })).statusCode, 401);
          assert.equal((await app.inject({ method: 'POST', url: HELD_RECONCILE_PATH, payload: {} })).statusCode, 401);
          assert.equal(
            (await app.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH, headers: { authorization: 'Bearer valid-oidc' }, payload: {} })).statusCode,
            200,
          );
          assert.equal(
            (await app.inject({ method: 'POST', url: HELD_RECONCILE_PATH, headers: { authorization: 'Bearer valid-oidc' }, payload: {} })).statusCode,
            200,
          );

          // 6. Wrong service & wrong DB fail closed
          process.env.K_SERVICE = 'oracly-api-wrong';
          const wrongServiceWallet = createEnergyWallet(config, { firestore: store as never, clock: clock as never, rateLimiter: null });
          assert.equal(wrongServiceWallet.ledger, null);
          assert.equal(wrongServiceWallet.packs, null);
          assert.equal(wrongServiceWallet.ssv, null);
          assert.equal(wrongServiceWallet.rewards.enabled, false);
          const wrongNotice = createEnergyStoreNotices(config, { firestore: store as never, clock: clock as never });
          assert.equal(
            await wrongNotice({
              platform: 'android',
              intent: 'observe',
              productId: 'oracly_energy_pack_20',
              purchaseToken: 'tok',
              noticeId: 'n1',
            }),
            null,
          );

          process.env.K_SERVICE = PRODUCTION_SERVICE;
          const wrongDbConfig = { ...config, firestoreDatabaseId: PLAY_QA_DATABASE_ID };
          const wrongDbWallet = createEnergyWallet(wrongDbConfig as never, { firestore: store as never, clock: clock as never, rateLimiter: null });
          assert.equal(wrongDbWallet.ledger, null);
          assert.equal(wrongDbWallet.packs, null);
          assert.equal(wrongDbWallet.ssv, null);

          await app.close();
        },
      );
    } finally {
      globalThis.fetch = origFetch;
      JwksAuthenticationService.fromUrl = origJwksFromUrl;
    }
  });
});
