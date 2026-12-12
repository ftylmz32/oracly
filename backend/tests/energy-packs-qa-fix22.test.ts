/**
 * PO FIX 22 — Play QA energy store packs: purchase, consume, recovery, refund routing (LOCAL ONLY).
 *
 * Fresh module graphs registered through the REAL startup gate (env stubbed as the Play QA /
 * production Cloud Run service). Routes run on a bare Fastify instance with the real auth
 * middleware (HS256 stands in for Firebase JWKS), a static App Check verifier and a
 * MemoryDocumentStore. Play Developer API answers come from a stubbed `fetch`; the Google
 * access token from a mocked `GoogleAuth` (no ADC file or metadata server is read). The App
 * Store JWS chain is NOT exercised: `decodeSignedAppleTransaction` is mocked (the JWS checks
 * have their own tests). Tokens, transactions and subjects are SYNTHETIC. Not emulator, store,
 * device or production evidence.
 */
import { fileURLToPath } from 'node:url';
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { LIVE_PROJECT_ID, PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE, PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';

const fake = vi.hoisted(() => ({ authConstructions: 0, apple: new Map<string, Record<string, unknown>>() }));

vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class GoogleAuth {
    constructor() {
      fake.authConstructions += 1;
    }
    async getClient() {
      return { getAccessToken: async () => ({ token: 'fix22-synthetic-access-token' }) };
    }
  }
  return { ...actual, GoogleAuth };
});

vi.mock('../src/billing/apple-store.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    decodeSignedAppleTransaction: async (_config: unknown, jws: string) => {
      const payload = fake.apple.get(jws);
      return payload ? { ok: true, payload, environment: 'Sandbox' } : { ok: false, reason: 'signature_invalid' };
    },
  };
});

const PKG = 'app.oracly';
const SMALL = 'app.oracly.energy.small';
const MEDIUM = 'app.oracly.energy.medium';
const LARGE = 'app.oracly.energy.large';
const JWT_SECRET = new TextEncoder().encode('fix22-synthetic-jwt-secret-0123456789');
const APP_CHECK = 'fix22-app-check';
const GATE_KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
const STORE_ENV = {
  GOOGLE_PLAY_PACKAGE_NAME: PKG, GOOGLE_PLAY_USE_ADC: 'true', ORACLY_READING_BILLING_QA: 'true',
  APPLE_BUNDLE_ID: PKG, APPLE_IAP_ENVIRONMENT: 'sandbox',
  APPLE_ROOT_CA_DIR: fileURLToPath(new URL('../certs/apple/', import.meta.url)),
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fake.apple.clear();
});

type PlayState = { body: Record<string, unknown> | null; consume: number[] };
type Process = {
  app: FastifyInstance;
  store: MemoryDocumentStore;
  play: Map<string, PlayState>;
  calls: string[];
};

/** Fresh graph: loadConfig + the real startup gate, energy wallet + the existing notification routes. */
async function startProcess(service: string, extra: Record<string, string> = STORE_ENV): Promise<Process> {
  vi.resetModules();
  const gateEnv: Record<string, string> = {
    APP_ENV: 'production', NODE_ENV: 'production', K_SERVICE: service, FIREBASE_PROJECT_ID: LIVE_PROJECT_ID,
    ...(service === PLAY_QA_SERVICE ? { FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID } : {}),
  };
  for (const key of GATE_KEYS) vi.stubEnv(key, gateEnv[key] as string);
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig({ OPENAI_API_KEY: '', OPENAI_VISION: 'false', ...gateEnv, ...extra } as NodeJS.ProcessEnv);
  const gate = await import('../src/firestore-target-startup-gate.js');
  gate.assertFirestoreStartupTarget({
    snapshot: gate.readFirestoreEnvSnapshot(process.env), config, recheck: gate.readFirestoreEnvSnapshot(process.env),
  });
  vi.unstubAllEnvs();
  const store = new MemoryDocumentStore();
  const play = new Map<string, PlayState>();
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const m = /\/applications\/([^/]+)\/purchases\/products\/([^/]+)\/tokens\/([^/:]+)(:consume)?$/.exec(url);
    if (!m) return new Response('{}', { status: 599 });
    const token = decodeURIComponent(m[3]);
    const state = play.get(token);
    calls.push(`${m[4] ? 'consume' : 'get'}:${token}:${[...store.docs.keys()].some((k) => k.startsWith('energyLots/'))}`);
    if (!state?.body) return new Response(JSON.stringify({ error: { errors: [{ reason: 'purchaseTokenNotFound' }] } }), { status: 404 });
    if (init?.method === 'POST') {
      const status = state.consume.shift() ?? 200;
      if (status === 200) state.body = { ...state.body, consumptionState: 1 };
      return new Response(status === 200 ? '' : '{}', { status });
    }
    return new Response(JSON.stringify(state.body), { status: 200 });
  });
  const { JwksAuthenticationService } = await import('../src/auth/jwt-jwks.js');
  const { Hs256AuthenticationService } = await import('../src/auth/jwt-hs256.js');
  vi.spyOn(JwksAuthenticationService, 'fromUrl').mockImplementation(
    (_url, env) => new Hs256AuthenticationService(JWT_SECRET, env) as never,
  );
  const { registerEnergyWalletRoutes, createEnergyStoreNotices } = await import('../src/routes/energy-wallet.js');
  const { registerFortunePackNotificationRoutes } = await import('../src/routes/fortune-pack-notifications.js');
  const { systemClock } = await import('../src/reading/clock.js');
  const app = Fastify();
  app.decorateRequest('identityKey', '');
  app.decorateRequest('authSubject', '');
  app.decorateRequest('signInProvider', '');
  const clock = systemClock();
  await registerEnergyWalletRoutes(app, config, {
    firestore: store,
    clock,
    appCheck: { mode: 'verify', verify: async (t: unknown) => (t === APP_CHECK ? { ok: true } : { ok: false, reason: 'invalid' }) },
    sharedWindowStore: { consume: async () => true },
  });
  await registerFortunePackNotificationRoutes(app, config, {
    authorizePlayPush: async () => true,
    verifyAppleNotification: async (signed: string) => JSON.parse(signed),
    energyNotice: createEnergyStoreNotices(config, { firestore: store, clock }),
  });
  return { app, store, play, calls };
}

async function headers(sub: string) {
  const jwt = await new SignJWT({ firebase: { sign_in_provider: 'google.com' } })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setExpirationTime('10m')
    .setIssuer(`https://securetoken.google.com/${LIVE_PROJECT_ID}`).setAudience(LIVE_PROJECT_ID).sign(JWT_SECRET);
  return { authorization: `Bearer ${jwt}`, 'x-firebase-appcheck': APP_CHECK };
}

const binding = async (p: Process, sub: string) =>
  (await p.app.inject({ method: 'GET', url: '/v1/energy/purchase-binding', headers: await headers(sub) })).json().data;
const balance = async (p: Process, sub: string) =>
  (await p.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: await headers(sub) })).json().data.available;
const buy = async (p: Process, sub: string, payload: Record<string, unknown>, url = '/v1/energy/purchases') =>
  p.app.inject({ method: 'POST', url, headers: await headers(sub), payload });
const android = (productId: string, purchaseToken: string) => ({ platform: 'android', productId, purchaseToken });

/** License-tester Play purchase bound to `tag`. */
function playPurchase(p: Process, token: string, productId: string, tag: unknown, o: Record<string, unknown> = {}, consume: number[] = []) {
  p.play.set(token, {
    body: {
      packageName: PKG, productId, purchaseState: 0, consumptionState: 0, quantity: 1, orderId: `GPA.${token}`,
      obfuscatedExternalAccountId: tag, purchaseType: 0, ...o,
    },
    consume,
  });
}

function rtdn(p: Process, messageId: string, notice: Record<string, unknown>) {
  const data = Buffer.from(JSON.stringify({ packageName: PKG, eventTimeMillis: '1', ...notice })).toString('base64');
  return p.app.inject({ method: 'POST', url: '/v1/billing/fortune-packs/notifications/google', payload: { message: { messageId, data } } });
}

const docs = (p: Process, prefix: string) => [...p.store.docs.entries()].filter(([k]) => k.startsWith(prefix)).map(([, v]) => v);

describe('PO FIX 22 — Play QA energy store packs', () => {
  it('Android: approved amounts, credit once, Play consume only after the commit, client never consumes', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const { androidAccountTag } = await binding(p, 'fix22-a');
    expect(typeof androidAccountTag).toBe('string');
    for (const [productId, token] of [[SMALL, 'tok-s'], [MEDIUM, 'tok-m'], [LARGE, 'tok-l']] as const) {
      playPurchase(p, token, productId, androidAccountTag);
      const res = await buy(p, 'fix22-a', { ...android(productId, token), amount: 999999 });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().data).toMatchObject({ status: 'delivered', created: true, storeFinish: 'done', finishTransaction: false });
    }
    expect(await balance(p, 'fix22-a')).toBe(280);
    expect(p.calls.filter((c) => c.startsWith('consume:'))).toEqual(['consume:tok-s:true', 'consume:tok-m:true', 'consume:tok-l:true']);
    // the same purchase again (client retry): no second credit, no second consume
    const again = await buy(p, 'fix22-a', android(SMALL, 'tok-s'));
    expect(again.json().data).toMatchObject({ status: 'delivered', created: false, amount: 20 });
    expect(await balance(p, 'fix22-a')).toBe(280);
    expect(p.calls.filter((c) => c.startsWith('consume:'))).toHaveLength(3);
    expect(docs(p, 'energyLots/')).toHaveLength(3);
    expect(fake.authConstructions).toBeGreaterThan(0);
  });

  it('failed consume: energy is kept, the delivery stays pending, recovery and retry finish it without a second credit', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const { androidAccountTag } = await binding(p, 'fix22-a');
    playPurchase(p, 'tok-r', SMALL, androidAccountTag, {}, [503, 409]);
    expect((await buy(p, 'fix22-a', android(SMALL, 'tok-r'))).json().data).toMatchObject({ status: 'delivered', storeFinish: 'pending' });
    expect(await balance(p, 'fix22-a')).toBe(20);
    expect(docs(p, 'energyPackDeliveries/')[0]).toMatchObject({ storeFinish: 'pending', deliveryState: 'delivered_unfinished' });
    const stillPending = await buy(p, 'fix22-a', android(SMALL, 'tok-r'), '/v1/energy/purchases/recover');
    expect(stillPending.json().data).toEqual({ status: 'recovered', storeFinish: 'pending' });
    const recovered = await buy(p, 'fix22-a', android(SMALL, 'tok-r'), '/v1/energy/purchases/recover');
    expect(recovered.json().data).toEqual({ status: 'recovered', storeFinish: 'done' });
    expect(docs(p, 'energyPackDeliveries/')[0]).toMatchObject({ storeFinish: 'done', storeFinishAttempts: 3 });
    // second path: re-presenting the purchase retries the consume (no credit path change)
    playPurchase(p, 'tok-r2', MEDIUM, androidAccountTag, {}, [503]);
    expect((await buy(p, 'fix22-a', android(MEDIUM, 'tok-r2'))).json().data).toMatchObject({ storeFinish: 'pending' });
    expect((await buy(p, 'fix22-a', android(MEDIUM, 'tok-r2'))).json().data).toMatchObject({ created: false, storeFinish: 'done' });
    expect(await balance(p, 'fix22-a')).toBe(80);
  });

  it('ownership, pending and environment guards: nothing is credited, nothing is consumed', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const tagA = (await binding(p, 'fix22-a')).androidAccountTag;
    const reason = async (sub: string, productId: string, token: string) => (await buy(p, sub, android(productId, token))).json().data;
    playPurchase(p, 'tok-a', SMALL, tagA);
    const no = (r: string) => ({ status: 'rejected', reason: r, finishTransaction: false });
    expect(await reason('fix22-b', SMALL, 'tok-a')).toEqual(no('account_mismatch'));
    expect(await reason('fix22-a', SMALL, 'tok-a')).toMatchObject({ status: 'delivered' });
    expect(await reason('fix22-b', SMALL, 'tok-a')).toEqual(no('account_mismatch'));
    playPurchase(p, 'tok-untagged', SMALL, undefined);
    expect(await reason('fix22-a', SMALL, 'tok-untagged')).toEqual(no('account_unbound'));
    playPurchase(p, 'tok-pending', SMALL, tagA, { purchaseState: 2 });
    expect(await reason('fix22-a', SMALL, 'tok-pending')).toEqual({ status: 'pending', reason: 'product_pending', finishTransaction: false });
    playPurchase(p, 'tok-real-money', SMALL, tagA, { purchaseType: undefined });
    expect(await reason('fix22-a', SMALL, 'tok-real-money')).toEqual(no('purchase_type_not_allowed'));
    playPurchase(p, 'tok-premium', 'app.oracly.premium.monthly', tagA, { productId: 'app.oracly.premium.monthly' });
    expect(await reason('fix22-a', 'app.oracly.premium.monthly', 'tok-premium')).toEqual(no('product_unknown'));
    playPurchase(p, 'tok-wrong-product', LARGE, tagA);
    expect(await reason('fix22-a', SMALL, 'tok-wrong-product')).toEqual(no('product_mismatch'));
    expect(await balance(p, 'fix22-a')).toBe(20);
    expect(await balance(p, 'fix22-b')).toBe(0);
    expect(p.calls.filter((c) => c.startsWith('consume:'))).toEqual(['consume:tok-a:true']);
    expect((await buy(p, 'fix22-a', { platform: 'android', productId: SMALL })).statusCode).toBe(400);
    expect((await p.app.inject({ method: 'POST', url: '/v1/energy/purchases', payload: android(SMALL, 'tok-a') })).statusCode).toBe(401);
  });

  it('Play refund notices reach the energy purchase only; replays have no effect; fortune notices unchanged', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const tag = (await binding(p, 'fix22-a')).androidAccountTag;
    playPurchase(p, 'tok-v', MEDIUM, tag);
    playPurchase(p, 'tok-keep', SMALL, tag);
    await buy(p, 'fix22-a', android(MEDIUM, 'tok-v'));
    await buy(p, 'fix22-a', android(SMALL, 'tok-keep'));
    expect(await balance(p, 'fix22-a')).toBe(80);
    // a notice alone is no proof: Play still reports the purchase
    const early = await rtdn(p, 'm-0', { voidedPurchaseNotification: { purchaseToken: 'tok-v', productType: 2 } });
    expect(early.json()).toEqual({ status: 'ignored', reason: 'energy_store_not_refunded' });
    expect(await balance(p, 'fix22-a')).toBe(80);
    p.play.get('tok-v')!.body = { ...p.play.get('tok-v')!.body, purchaseState: 1 };
    const voided = await rtdn(p, 'm-1', { voidedPurchaseNotification: { purchaseToken: 'tok-v', productType: 2 } });
    expect(voided.json()).toEqual({ status: 'energy_revoked', reason: 'energy_refund_applied' });
    expect(await balance(p, 'fix22-a')).toBe(20);
    expect((await rtdn(p, 'm-1', { voidedPurchaseNotification: { purchaseToken: 'tok-v', productType: 2 } })).json())
      .toEqual({ status: 'ignored', reason: 'energy_notice_replayed' });
    const other = await rtdn(p, 'm-2', { oneTimeProductNotification: { purchaseToken: 'tok-v', sku: MEDIUM, notificationType: 2 } });
    expect(other.json()).toEqual({ status: 'energy_revoked', reason: 'energy_refund_replayed' });
    expect(await balance(p, 'fix22-a')).toBe(20);
    // not an energy purchase: the unchanged fortune-pack path answers (flag off)
    expect((await rtdn(p, 'm-3', { voidedPurchaseNotification: { purchaseToken: 'tok-unknown', productType: 2 } })).json())
      .toEqual({ status: 'ignored', reason: 'fortune_packs_disabled' });
    expect((await rtdn(p, 'm-4', { oneTimeProductNotification: { purchaseToken: 'tok-f', sku: 'fortune.x', notificationType: 2 } })).json())
      .toEqual({ status: 'ignored', reason: 'fortune_packs_disabled' });
    // Observe after a finished consume: recorded (no credit). Pending consume → 503 then finish.
    expect((await rtdn(p, 'm-5', { oneTimeProductNotification: { purchaseToken: 'tok-keep', sku: SMALL, notificationType: 1 } })).json())
      .toEqual({ status: 'recorded', reason: 'energy_store_finish_done' });
    playPurchase(p, 'tok-obs', SMALL, tag, {}, [503, 503]);
    expect((await buy(p, 'fix22-a', android(SMALL, 'tok-obs'))).json().data).toMatchObject({ storeFinish: 'pending' });
    expect(await balance(p, 'fix22-a')).toBe(40);
    expect((await rtdn(p, 'm-6', { oneTimeProductNotification: { purchaseToken: 'tok-obs', sku: SMALL, notificationType: 1 } })).statusCode)
      .toBe(503);
    expect((await rtdn(p, 'm-6b', { oneTimeProductNotification: { purchaseToken: 'tok-obs', sku: SMALL, notificationType: 1 } })).json())
      .toEqual({ status: 'recorded', reason: 'energy_store_finish_done' });
    expect(await balance(p, 'fix22-a')).toBe(40);
  });

  it('iOS: server appAccountToken binding, Sandbox only, client finishes after delivery; Apple refund routed', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const token = (await binding(p, 'fix22-a')).appleAppAccountToken as string;
    expect(token).toMatch(/^[0-9a-f-]{36}$/);
    const tx = (id: string, o: Record<string, unknown> = {}) => ({
      bundleId: PKG, productId: LARGE, transactionId: id, originalTransactionId: id, type: 'Consumable',
      inAppOwnershipType: 'PURCHASED', appAccountToken: token, environment: 'Sandbox', ...o,
    });
    fake.apple.set('jws-1', tx('2000001'));
    fake.apple.set('jws-other', tx('2000002', { appAccountToken: '00000000-0000-4000-8000-000000000000' }));
    const ios = (jws: string) => ({ platform: 'ios', productId: LARGE, signedTransaction: jws });
    expect((await buy(p, 'fix22-a', ios('jws-1'))).json().data)
      .toMatchObject({ status: 'delivered', amount: 200, storeFinish: 'not_required', finishTransaction: true });
    expect((await buy(p, 'fix22-a', ios('jws-1'))).json().data).toMatchObject({ created: false, finishTransaction: true });
    const no = (r: string) => ({ status: 'rejected', reason: r, finishTransaction: false });
    expect((await buy(p, 'fix22-a', ios('jws-other'))).json().data).toEqual(no('account_mismatch'));
    expect((await buy(p, 'fix22-b', ios('jws-1'))).json().data).toEqual(no('account_mismatch'));
    expect((await buy(p, 'fix22-a', ios('jws-forged'))).json().data).toEqual(no('signature_unverified'));
    expect(await balance(p, 'fix22-a')).toBe(200);
    const notice = (uuid: string, o: Record<string, unknown> = {}) => p.app.inject({
      method: 'POST', url: '/v1/billing/fortune-packs/notifications/apple',
      payload: { signedPayload: JSON.stringify({ ok: true, notice: {
        notificationUUID: uuid, notificationType: 'REFUND', bundleId: PKG, environment: 'Sandbox', productId: LARGE,
        transactionId: '2000001', originalTransactionId: '2000001', revocationDate: 1, appAccountToken: token, signedDate: 1, ...o,
      } }) },
    });
    expect((await notice('n-prod', { environment: 'Production' })).json()).toEqual({ status: 'ignored', reason: 'energy_environment_mismatch' });
    expect((await notice('n-norev', { revocationDate: null })).json()).toEqual({ status: 'ignored', reason: 'energy_not_revoked' });
    expect(await balance(p, 'fix22-a')).toBe(200);
    expect((await notice('n-1')).json()).toEqual({ status: 'energy_revoked', reason: 'energy_refund_applied' });
    expect(await balance(p, 'fix22-a')).toBe(0);
    expect((await notice('n-rev', { notificationType: 'REFUND_REVERSED', revocationDate: null })).json())
      .toEqual({ status: 'recorded', reason: 'energy_refund_reversed_recorded' });
    expect(await balance(p, 'fix22-a')).toBe(0);
  });

  it('fail closed: production config without the live runtime service (503 no_configuration, empty catalog), and QA without Play credentials', async () => {
    // Production config: the energy routes are registered because config.energyAds is set (energy-wallet.ts:81;
    // config.ts productionServiceContext fills it when loadConfig sees the production K_SERVICE). startProcess
    // unstubs the env before registration, so the runtime K_SERVICE re-check (walletLedgerTarget / prodAllowed)
    // does not match: no ledger, no pack service, no catalog.
    const prod = await startProcess(PRODUCTION_SERVICE, {});
    const prodBuy = await buy(prod, 'fix22-a', android(SMALL, 'tok-p'));
    expect(prodBuy.statusCode, prodBuy.body).toBe(503);
    expect(prodBuy.json()).toEqual({ success: false, error: { code: 'no_configuration' } });
    const prodBalance = await prod.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: await headers('fix22-a') });
    expect(prodBalance.statusCode, prodBalance.body).toBe(503);
    expect(prodBalance.json()).toEqual({ success: false, error: { code: 'no_configuration' } });
    for (const prefix of ['energyLots/', 'energyBalances/', 'energyPackDeliveries/']) expect(docs(prod, prefix), prefix).toEqual([]);
    const catalog = await import('../src/energy/energy-catalog.js');
    expect(catalog.productionEnergyCatalog()).toBe(catalog.EMPTY_ENERGY_CATALOG);
    expect([SMALL, MEDIUM, LARGE].map((id) => catalog.productionEnergyCatalog().resolve('play_purchase', id))).toEqual([null, null, null]);
    const { createEnergyStoreNotices } = await import('../src/routes/energy-wallet.js');
    const { loadConfig } = await import('../src/config.js');
    const handler = createEnergyStoreNotices(loadConfig({ OPENAI_API_KEY: '' } as NodeJS.ProcessEnv), {
      firestore: prod.store, clock: { now: () => new Date() } as never,
    });
    expect(await handler({ platform: 'android', noticeId: 'play:x', purchaseToken: 't', productId: SMALL, intent: 'revoke' })).toBeNull();
    expect(prod.calls).toEqual([]);
    const qa = await startProcess(PLAY_QA_SERVICE, { ...STORE_ENV, GOOGLE_PLAY_USE_ADC: 'false', ORACLY_READING_BILLING_QA: 'false' });
    const tag = (await binding(qa, 'fix22-a')).androidAccountTag;
    playPurchase(qa, 'tok-q', SMALL, tag);
    const qaBuy = await buy(qa, 'fix22-a', android(SMALL, 'tok-q'));
    expect(qaBuy.statusCode, qaBuy.body).toBe(503);
    expect(qaBuy.json()).toEqual({ success: false, error: { code: 'internal_error' } });
    expect(await balance(qa, 'fix22-a')).toBe(0);
    expect(qa.calls).toEqual([]);
    const cat = await import('../src/energy/energy-catalog.js');
    expect([SMALL, MEDIUM, LARGE].map((id) => cat.productionEnergyCatalog().resolve('play_purchase', id))).toEqual([20, 60, 200]);
    expect(cat.productionEnergyCatalog().resolve('apple_purchase', 'app.oracly.premium.monthly')).toBeNull();
  });
});
