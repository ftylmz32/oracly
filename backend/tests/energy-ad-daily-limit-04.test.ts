/**
 * ENERGY-AD-LIMIT-04 (PO 2026-12-12) — rewarded-ad energy: at most FOUR server-credited ads per
 * account per server (UTC) day, 5 energy each (20 per day). LOCAL ONLY.
 *
 * Same harness as PO FIX 21: fresh module graph through the REAL startup gate (Play QA service),
 * bare Fastify with the real auth middleware (HS256 stands in for Firebase JWKS), static App Check,
 * MemoryDocumentStore and the PRODUCTION SSV boundary with a stubbed Google key download serving a
 * locally generated EC key. Only `Date` is faked (server day boundary). Unit ids, secrets and caps
 * are SYNTHETIC. Not emulator, AdMob, device or production evidence.
 */
import { createSign, generateKeyPairSync } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { LIVE_PROJECT_ID, PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE } from '../src/firestore-target-policy.js';

const UNIT = 'synthetic-energy-unit-limit04';
const JWT_SECRET = new TextEncoder().encode('limit04-synthetic-jwt-secret-0123456789');
const APP_CHECK = 'limit04-app-check';
const GATE_KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
const ENERGY_ENV = {
  ORACLY_ENERGY_AD_UNIT_IDS: UNIT, ORACLY_ENERGY_AD_CLAIM_SECRET: 'limit04-synthetic-energy-claim-secret-0123456789',
  ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP: '100', ORACLY_ENERGY_AD_START_WINDOW_MS: '600000',
  ORACLY_ENERGY_AD_CALLBACK_WINDOW_MS: '3600000', ORACLY_ENERGY_AD_RATE_MAX: '50', ORACLY_ENERGY_AD_RATE_WINDOW_MS: '60000',
};
/** Server day 1, late evening UTC; DAY2 is after the UTC midnight. */
const DAY1 = Date.parse('2026-12-12T22:00:00.000Z');
const DAY2 = Date.parse('2026-12-13T00:30:00.000Z');

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = publicKey.export({ type: 'spki', format: 'pem' }).toString();
const sign = (content: string) => createSign('SHA256').update(content).sign(privateKey).toString('base64url');

type Process = { app: FastifyInstance; store: MemoryDocumentStore };

async function startProcess(extra: Record<string, string> = ENERGY_ENV): Promise<Process> {
  vi.resetModules();
  const gateEnv: Record<string, string> = {
    APP_ENV: 'production', NODE_ENV: 'production', K_SERVICE: PLAY_QA_SERVICE, FIREBASE_PROJECT_ID: LIVE_PROJECT_ID,
    FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID,
  };
  for (const key of GATE_KEYS) vi.stubEnv(key, gateEnv[key] as string);
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig({ OPENAI_API_KEY: '', OPENAI_VISION: 'false', ...gateEnv, ...extra } as NodeJS.ProcessEnv);
  const gate = await import('../src/firestore-target-startup-gate.js');
  gate.assertFirestoreStartupTarget({
    snapshot: gate.readFirestoreEnvSnapshot(process.env), config, recheck: gate.readFirestoreEnvSnapshot(process.env),
  });
  vi.unstubAllEnvs();
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ keys: [{ keyId: 1, pem: PEM }] }), { status: 200 }));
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
  return { app, store };
}

async function headers(sub: string) {
  const jwt = await new SignJWT({ firebase: { sign_in_provider: 'google.com' } })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setExpirationTime('10m')
    .setIssuer(`https://securetoken.google.com/${LIVE_PROJECT_ID}`).setAudience(LIVE_PROJECT_ID)
    .sign(JWT_SECRET);
  return { authorization: `Bearer ${jwt}`, 'x-firebase-appcheck': APP_CHECK };
}

const balance = async (p: Process, sub: string) =>
  (await p.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: await headers(sub) })).json().data;

const issue = async (p: Process, sub: string) =>
  p.app.inject({ method: 'POST', url: '/v1/energy/ad-attempts', headers: await headers(sub), payload: { adUnitId: UNIT } });

/** Issue + start (the app's part); returns the attempt id and the SSV custom_data. */
async function watchAd(p: Process, sub: string): Promise<{ attemptId: string; customData: string }> {
  const issued = await issue(p, sub);
  expect(issued.statusCode, issued.body).toBe(200);
  const attempt = issued.json().data;
  const started = await p.app.inject({ method: 'POST', url: `/v1/energy/ad-attempts/${attempt.attemptId}/start`, headers: await headers(sub) });
  expect(started.statusCode, started.body).toBe(200);
  return { attemptId: attempt.attemptId as string, customData: attempt.customData as string };
}

/** Google-signed SSV callback (signed content = the query before `&signature=`). */
function callback(p: Process, customData: string, transactionId: string) {
  const content = `ad_network=5450213213286189855&ad_unit=${UNIT}&custom_data=${customData}`
    + `&reward_amount=999&reward_item=energy&timestamp=1&transaction_id=${transactionId}`;
  return p.app.inject({ method: 'GET', url: `/v1/energy/ad-ssv?${content}&signature=${sign(content)}&key_id=1` });
}

const adLots = (p: Process) => [...p.store.docs.entries()].filter(([k]) => k.startsWith('energyLots/')).map(([, v]) => v);
const personalCounters = (p: Process) =>
  [...p.store.docs.entries()].filter(([k]) => k.startsWith('energyAdDaily/')).map(([, v]) => v as { day: string; count: number });

describe('ENERGY-AD-LIMIT-04 — four rewarded ads per account per server day', () => {
  it('approved values: 5 energy per ad, 4 ads per account per day', async () => {
    const { APPROVED_ENERGY_AD_REWARD, APPROVED_ENERGY_AD_PER_ACCOUNT_DAY } = await import('../src/ads/energy-ad-reward.js');
    expect(APPROVED_ENERGY_AD_REWARD).toBe(5);
    expect(APPROVED_ENERGY_AD_PER_ACCOUNT_DAY).toBe(4);
    expect(APPROVED_ENERGY_AD_REWARD * APPROVED_ENERGY_AD_PER_ACCOUNT_DAY).toBe(20);
  });

  it('four verified ads credit 20 energy; the fifth is refused by the server and the balance does not change', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DAY1);
    const p = await startProcess();
    for (let i = 1; i <= 4; i += 1) {
      const { customData } = await watchAd(p, 'limit04-a');
      expect((await callback(p, customData, `limit04-tx-${i}`)).statusCode).toBe(200);
      expect(await balance(p, 'limit04-a')).toMatchObject({ available: 5 * i, reserved: 0 });
      expect((await balance(p, 'limit04-a')).adRewardStatus).toBe(i < 4 ? 'available' : 'daily_limit');
    }
    const fifth = await issue(p, 'limit04-a');
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error.code).toBe('energy_ad_daily_limit');
    expect(await balance(p, 'limit04-a')).toMatchObject({ available: 20, reserved: 0, adRewardAvailable: false });
    expect(adLots(p)).toHaveLength(4);
    for (const lot of adLots(p)) expect(lot).toMatchObject({ source: 'ad_reward', amount: 5 });
    expect(personalCounters(p)).toEqual([expect.objectContaining({ day: '2026-12-12', count: 4 })]);
  });

  it('the per-day ceiling also bounds open attempts: four open slots, a fifth issue is refused', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DAY1);
    const p = await startProcess();
    const open = [];
    for (let i = 0; i < 4; i += 1) open.push(await watchAd(p, 'limit04-b'));
    const fifth = await issue(p, 'limit04-b');
    expect(fifth.statusCode).toBe(409);
    expect(fifth.json().error.code).toBe('energy_ad_pending_verification');
    for (const [i, attempt] of open.entries()) {
      expect((await callback(p, attempt.customData, `limit04-open-${i}`)).statusCode).toBe(200);
    }
    expect(await balance(p, 'limit04-b')).toMatchObject({ available: 20, reserved: 0 });
    const after = await issue(p, 'limit04-b');
    expect(after.statusCode).toBe(429);
    expect(after.json().error.code).toBe('energy_ad_daily_limit');
    expect(await balance(p, 'limit04-b')).toMatchObject({ available: 20 });
  });

  it('the same SSV transaction id never credits twice (same attempt or another attempt of the account)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DAY1);
    const p = await startProcess();
    const first = await watchAd(p, 'limit04-c');
    expect((await callback(p, first.customData, 'limit04-tx-same')).statusCode).toBe(200);
    // AdMob retry of the same event: idempotent success, nothing written.
    expect((await callback(p, first.customData, 'limit04-tx-same')).statusCode).toBe(200);
    expect(await balance(p, 'limit04-c')).toMatchObject({ available: 5 });
    // The same event replayed against a second attempt of the same account: refused.
    const second = await watchAd(p, 'limit04-c');
    expect((await callback(p, second.customData, 'limit04-tx-same')).statusCode).toBe(400);
    expect(await balance(p, 'limit04-c')).toMatchObject({ available: 5 });
    expect(adLots(p)).toHaveLength(1);
    expect(personalCounters(p)).toEqual([expect.objectContaining({ count: 1 })]);
    // The refused replay did not consume the second attempt: a fresh event still credits it.
    expect((await callback(p, second.customData, 'limit04-tx-other')).statusCode).toBe(200);
    expect(await balance(p, 'limit04-c')).toMatchObject({ available: 10 });
  });

  it('the server day resets at UTC midnight: the next day opens four new rights', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DAY1);
    const p = await startProcess();
    for (let i = 1; i <= 4; i += 1) {
      expect((await callback(p, (await watchAd(p, 'limit04-d')).customData, `limit04-d1-${i}`)).statusCode).toBe(200);
    }
    expect((await issue(p, 'limit04-d')).statusCode).toBe(429);
    vi.setSystemTime(DAY2);
    expect(await balance(p, 'limit04-d')).toMatchObject({ available: 20, adRewardAvailable: true });
    for (let i = 1; i <= 4; i += 1) {
      expect((await callback(p, (await watchAd(p, 'limit04-d')).customData, `limit04-d2-${i}`)).statusCode).toBe(200);
    }
    const fifth = await issue(p, 'limit04-d');
    expect(fifth.statusCode).toBe(429);
    expect(fifth.json().error.code).toBe('energy_ad_daily_limit');
    expect(await balance(p, 'limit04-d')).toMatchObject({ available: 40 });
    const days = personalCounters(p).map((c) => [c.day, c.count]).sort();
    expect(days).toEqual([['2026-12-12', 4], ['2026-12-13', 4]]);
  });

  it('global ceiling below the per-account ceiling (3 < 4) keeps energy ads closed (fail closed)', async () => {
    const { resolveEnergyAdPolicy } = await import('../src/energy/ssv/energy-ad-caps.js');
    const { APPROVED_ENERGY_AD_PER_ACCOUNT_DAY } = await import('../src/ads/energy-ad-reward.js');
    expect(resolveEnergyAdPolicy({
      claimSecret: ENERGY_ENV.ORACLY_ENERGY_AD_CLAIM_SECRET, adUnitIds: [UNIT],
      catalog: { resolve: () => 5 } as never, catalogVersion: 'synthetic', ledgerTarget: 'qa',
      perUserDailyCap: APPROVED_ENERGY_AD_PER_ACCOUNT_DAY, globalDailyCap: 3, startWindowMs: 600000, callbackAcceptWindowMs: 3600000,
    })).toEqual({ enabled: false, reason: 'caps_unconfigured' });
    const p = await startProcess({ ...ENERGY_ENV, ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP: '3' });
    expect(await balance(p, 'limit04-e')).toMatchObject({ available: 0, adRewardAvailable: false });
    expect((await issue(p, 'limit04-e')).statusCode).toBe(503);
    expect((await callback(p, 'x', 'limit04-closed')).statusCode).toBe(503);
    expect([...p.store.docs.keys()].filter((k) => k.startsWith('energyAd'))).toEqual([]);
  });

  it('global ceiling equal to 4 opens energy ads; once filled, other accounts are refused for that day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(DAY1);
    const p = await startProcess({ ...ENERGY_ENV, ORACLY_ENERGY_AD_GLOBAL_DAILY_CAP: '4' });
    for (let i = 1; i <= 4; i += 1) {
      expect((await callback(p, (await watchAd(p, 'limit04-f')).customData, `limit04-f-${i}`)).statusCode).toBe(200);
    }
    expect(await balance(p, 'limit04-f')).toMatchObject({ available: 20 });
    const other = await issue(p, 'limit04-g');
    expect(other.statusCode).toBe(429);
    expect(other.json().error.code).toBe('energy_ad_daily_limit');
    expect(await balance(p, 'limit04-g')).toMatchObject({ available: 0, adRewardAvailable: false });
  });
});
