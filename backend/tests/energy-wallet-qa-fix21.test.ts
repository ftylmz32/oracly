/**
 * PO FIX 21 — Play QA energy wallet: balance + rewarded-ad energy (LOCAL ONLY).
 *
 * Fresh module graphs registered through the REAL startup gate (process env stubbed as the
 * Play QA / production Cloud Run service). Routes run on a bare Fastify instance with the
 * real auth middleware (HS256 stands in for Firebase JWKS), a static App Check verifier, a
 * MemoryDocumentStore and the PRODUCTION SSV boundary: Google's key download is a stubbed
 * `fetch` serving a locally generated EC key. Unit ids, secrets and caps are SYNTHETIC.
 * Not emulator, AdMob, device or production evidence.
 */
import { createSign, generateKeyPairSync } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { LIVE_PROJECT_ID, PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE, PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';

const UNIT = 'synthetic-energy-unit-fix21';
const RITUAL_UNIT = 'ca-app-pub-3940256099942544/5224354917';
const GEM_UNIT = 'ca-app-pub-8094570449180229/7167622036';
const JWT_SECRET = new TextEncoder().encode('fix21-synthetic-jwt-secret-0123456789');
const APP_CHECK = 'fix21-app-check';
const GATE_KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
const ENERGY_ENV = {
  ORACLY_ENERGY_AD_UNIT_IDS: UNIT, ORACLY_ENERGY_AD_CLAIM_SECRET: 'fix21-synthetic-energy-claim-secret-0123456789',
  ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP: '10', ORACLY_ENERGY_AD_START_WINDOW_MS: '600000',
  ORACLY_ENERGY_AD_CALLBACK_WINDOW_MS: '3600000', ORACLY_ENERGY_AD_RATE_MAX: '20', ORACLY_ENERGY_AD_RATE_WINDOW_MS: '60000',
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const sign = (content: string) => createSign('SHA256').update(content).sign(privateKey).toString('base64url');

type Process = { app: FastifyInstance; store: MemoryDocumentStore; keyFetches: () => number; config: { playQaService: boolean } };

/** Fresh graph: loadConfig + the real startup gate for `service`, then the routes. */
async function startProcess(service: string, extra: Record<string, string> = ENERGY_ENV): Promise<Process> {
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
  let fetches = 0;
  vi.stubGlobal('fetch', async () => {
    fetches += 1;
    return new Response(JSON.stringify({ keys: [{ keyId: 1, pem: PEM }] }), { status: 200 });
  });
  const { JwksAuthenticationService } = await import('../src/auth/jwt-jwks.js');
  const { Hs256AuthenticationService } = await import('../src/auth/jwt-hs256.js');
  vi.spyOn(JwksAuthenticationService, 'fromUrl').mockImplementation(
    (_url, env) => new Hs256AuthenticationService(JWT_SECRET, env) as never,
  );
  const { registerEnergyWalletRoutes } = await import('../src/routes/energy-wallet.js');
  const app = Fastify();
  app.decorateRequest('identityKey', '');
  app.decorateRequest('authSubject', '');
  app.decorateRequest('signInProvider', '');
  const store = new MemoryDocumentStore();
  const windows = new Map<string, number>();
  await registerEnergyWalletRoutes(app, config, {
    firestore: store,
    appCheck: { mode: 'verify', verify: async (t: unknown) => (t === APP_CHECK ? { ok: true } : { ok: false, reason: 'invalid' }) },
    sharedWindowStore: {
      consume: async (scope: string, key: string, max: number) => {
        const n = (windows.get(`${scope}\0${key}`) ?? 0) + 1;
        windows.set(`${scope}\0${key}`, n);
        return n <= max;
      },
    },
  });
  return { app, store, keyFetches: () => fetches, config };
}

async function token(sub: string, provider: string | null = 'google.com'): Promise<string> {
  const jwt = new SignJWT(provider ? { firebase: { sign_in_provider: provider } } : {})
    .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setExpirationTime('10m')
    .setIssuer(`https://securetoken.google.com/${LIVE_PROJECT_ID}`).setAudience(LIVE_PROJECT_ID);
  return jwt.sign(JWT_SECRET);
}

const headers = async (sub: string, o: { provider?: string | null; appCheck?: string | null } = {}) => ({
  authorization: `Bearer ${await token(sub, o.provider === undefined ? 'google.com' : o.provider)}`,
  ...(o.appCheck === null ? {} : { 'x-firebase-appcheck': o.appCheck ?? APP_CHECK }),
});

const balance = async (p: Process, sub: string) =>
  (await p.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: await headers(sub) })).json().data;

/** Issue + start an attempt (the app's part); returns the SSV custom_data. */
async function watchAd(p: Process, sub: string): Promise<string> {
  const issued = await p.app.inject({ method: 'POST', url: '/v1/energy/ad-attempts', headers: await headers(sub), payload: { adUnitId: UNIT } });
  expect(issued.statusCode, issued.body).toBe(200);
  const attempt = issued.json().data;
  const started = await p.app.inject({ method: 'POST', url: `/v1/energy/ad-attempts/${attempt.attemptId}/start`, headers: await headers(sub) });
  expect(started.statusCode, started.body).toBe(200);
  return attempt.customData as string;
}

/** Google-signed SSV callback (signed content = the query before `&signature=`). */
function callback(p: Process, customData: string, transactionId: string, o: { unit?: string; forge?: boolean } = {}) {
  const content = `ad_network=5450213213286189855&ad_unit=${o.unit ?? UNIT}&custom_data=${customData}`
    + `&reward_amount=999&reward_item=energy&timestamp=1&transaction_id=${transactionId}`;
  const signature = sign(o.forge ? `${content}x` : content);
  return p.app.inject({ method: 'GET', url: `/v1/energy/ad-ssv?${content}&signature=${signature}&key_id=1` });
}

describe('PO FIX 21 — Play QA energy wallet', () => {
  it('balance: authenticated + App Check; a new account starts at zero', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    expect(await balance(p, 'fix21-a')).toEqual({ available: 0, reserved: 0, adRewardAvailable: true });
    expect((await p.app.inject({ method: 'GET', url: '/v1/energy/balance' })).statusCode).toBe(401);
    const noAppCheck = await p.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: await headers('fix21-a', { appCheck: null }) });
    expect(noAppCheck.statusCode).toBe(401);
  });

  it('a verified ad grants 5 energy once; the client claim alone grants nothing; never expires', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const customData = await watchAd(p, 'fix21-a');
    expect(await balance(p, 'fix21-a')).toMatchObject({ available: 0 });
    expect((await callback(p, customData, 'fix21-tx-forged', { forge: true })).statusCode).toBe(400);
    expect((await callback(p, customData, 'fix21-tx-ritual', { unit: RITUAL_UNIT })).statusCode).toBe(400);
    expect(await balance(p, 'fix21-a')).toMatchObject({ available: 0 });
    expect((await callback(p, customData, 'fix21-tx-1')).statusCode).toBe(200);
    expect(p.keyFetches()).toBeGreaterThan(0);
    expect(await balance(p, 'fix21-a')).toMatchObject({ available: 5, reserved: 0 });
    // the same ad event again (AdMob retry): idempotent, no second credit
    expect((await callback(p, customData, 'fix21-tx-1')).statusCode).toBe(200);
    expect(await balance(p, 'fix21-a')).toMatchObject({ available: 5 });
    const lots = [...p.store.docs.entries()].filter(([k]) => k.startsWith('energyLots/')).map(([, v]) => v);
    expect(lots).toHaveLength(1);
    expect(lots[0]).toMatchObject({ source: 'ad_reward', amount: 5, expiresAtMs: null });
  });

  it('four ad rewards per account per day (ENERGY-AD-LIMIT-04); the same transaction cannot fund another account', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    for (let i = 1; i <= 4; i += 1) {
      expect((await callback(p, await watchAd(p, 'fix21-a'), `fix21-tx-a${i}`)).statusCode).toBe(200);
    }
    expect(await balance(p, 'fix21-a')).toMatchObject({ available: 20 });
    const fifth = await p.app.inject({ method: 'POST', url: '/v1/energy/ad-attempts', headers: await headers('fix21-a'), payload: { adUnitId: UNIT } });
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error.code).toBe('energy_ad_daily_limit');
    const forB = await watchAd(p, 'fix21-b');
    expect((await callback(p, forB, 'fix21-tx-a1')).statusCode).toBe(400);
    expect(await balance(p, 'fix21-b')).toMatchObject({ available: 0 });
    expect((await callback(p, forB, 'fix21-tx-b')).statusCode).toBe(200);
    expect(await balance(p, 'fix21-b')).toMatchObject({ available: 5 });
    expect(await balance(p, 'fix21-a')).toMatchObject({ available: 20 });
  });

  it('anonymous, missing App Check, unknown unit and the probe are refused / write nothing', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const issue = async (h: Record<string, string>, adUnitId = UNIT) =>
      p.app.inject({ method: 'POST', url: '/v1/energy/ad-attempts', headers: h, payload: { adUnitId } });
    expect((await issue(await headers('fix21-a', { provider: 'anonymous' }))).statusCode).toBe(403);
    expect((await issue(await headers('fix21-a', { provider: null }))).statusCode).toBe(403);
    expect((await issue(await headers('fix21-a', { appCheck: null }))).statusCode).toBe(401);
    expect((await issue(await headers('fix21-a'), RITUAL_UNIT)).statusCode).toBe(400);
    expect((await callback(p, 'oracly-ssv-probe', 'fix21-probe')).statusCode).toBe(200);
    expect([...p.store.docs.keys()].filter((k) => k.startsWith('energy'))).toEqual([]);
  });

  it('closed: production service, missing settings, and an energy unit shared with gems', async () => {
    const prod = await startProcess(PRODUCTION_SERVICE);
    expect(prod.config.playQaService).toBe(false);
    expect((await prod.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: await headers('fix21-a') })).statusCode).toBe(404);
    const catalog = await import('../src/energy/energy-catalog.js');
    expect(catalog.productionEnergyCatalog()).toBe(catalog.EMPTY_ENERGY_CATALOG);
    const { ORACLY_ENERGY_AD_CLAIM_SECRET: _secret, ...noSecret } = ENERGY_ENV;
    for (const extra of [{}, noSecret, { ...ENERGY_ENV, ORACLY_ENERGY_AD_UNIT_IDS: GEM_UNIT }]) {
      const p = await startProcess(PLAY_QA_SERVICE, extra);
      expect(await balance(p, 'fix21-a')).toEqual({ available: 0, reserved: 0, adRewardAvailable: false });
      const issued = await p.app.inject({ method: 'POST', url: '/v1/energy/ad-attempts', headers: await headers('fix21-a'), payload: { adUnitId: UNIT } });
      expect(issued.statusCode).toBe(503);
      expect((await callback(p, 'x', 'fix21-closed')).statusCode).toBe(503);
    }
  });

  it('QA catalog: approved amount for the configured unit only; production SSV boundary needs the real registration', async () => {
    const p = await startProcess(PLAY_QA_SERVICE);
    const catalog = await import('../src/energy/energy-catalog.js');
    const { APPROVED_ENERGY_AD_REWARD, APPROVED_ENERGY_AD_PER_ACCOUNT_DAY } = await import('../src/ads/energy-ad-reward.js');
    expect([APPROVED_ENERGY_AD_REWARD, APPROVED_ENERGY_AD_PER_ACCOUNT_DAY]).toEqual([5, 4]);
    expect(catalog.productionEnergyCatalog().resolve('ad_ssv', UNIT)).toBe(5);
    expect(catalog.productionEnergyCatalog().resolve('ad_ssv', RITUAL_UNIT)).toBeNull();
    const ssv = await import('../src/energy/verifiers/ssv-energy-verifier.js');
    const forged = ssv.createProductionSsvEnergyVerifier(p.config as never, {
      claims: { verify: () => ({ ok: true }) }, attempts: { read: async () => null },
    });
    expect((await forged.verify({ rawUrl: '/v1/energy/ad-ssv?a=1&signature=x&key_id=1' })).decision)
      .toEqual({ unavailable: true, reason: 'ssv_claim_issuer_unavailable' });
  });
});
