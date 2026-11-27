import { describe, expect, it } from 'vitest';
import type { AdMobSsvVerifier } from '../src/ads/admob-ssv.js';
import { RitualRewardClaims } from '../src/ads/ritual-reward-claim.js';
import { RewardedIdentityClaims } from '../src/ads/rewarded-identity-claim.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { admitRitualQuota } from '../src/reading/ritual-daily-quota.js';
import { failRitualQuota } from '../src/reading/ritual-daily-quota-settle.js';
import type { ServerClock } from '../src/reading/clock.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { StaticAppCheckVerifier, appCheckHeader, authHeader, signHs256, testApp, testConfig } from './helpers.js';

const UNIT = 'ca-app-pub-3940256099942544/5224354917';
const IOS_UNIT = 'ca-app-pub-8094570449180229/5085964155';
const GEM_UNIT = 'ca-app-pub-8094570449180229/7167622036';
const secret = 'rewarded-ad-test-secret-that-is-over-32-characters';
const jwt = 'unit-test-jwt-secret';
const verifier: AdMobSsvVerifier = { verify: async ({ signedContent }) => !signedContent.includes('tampered') };

class Clock implements ServerClock {
  constructor(public ms: number) {}
  now() { return new Date(this.ms); }
}

async function setup(ads: '0' | '6' = '6') {
  const clock = new Clock(Date.parse('2026-11-26T10:00:00Z'));
  const store = new MemoryDocumentStore();
  const ledger = new GemLedger(store, clock, provisionalGemCostPolicy({ coffee: 10, palm: 10, soulmate: 10 }));
  const config = testConfig({
    AI_JWT_SECRET: jwt,
    ORACLY_REWARDED_AD_CLAIM_SECRET: secret,
    ORACLY_FREE_READING_REWARD_ADS: ads,
  });
  const app = await testApp(config, undefined, {
    appCheck: new StaticAppCheckVerifier('test-app-check'),
    gemLedger: ledger,
    readingClock: clock,
    ritualQuotaStore: store,
    ritualRewardVerifier: verifier,
  });
  return { app, store, ledger, clock, config };
}

function headers(sub: string) {
  return { ...authHeader(signHs256(jwt, { sub })), ...appCheckHeader() };
}

function ssv(custom: string, tx: string, adUnit = UNIT, marker = 'ok') {
  return `/v1/ritual-quota/rewarded/ssv?ad_network=x&ad_unit=${encodeURIComponent(adUnit)}&x=${marker}&transaction_id=${encodeURIComponent(tx)}&custom_data=${encodeURIComponent(custom)}&signature=valid&key_id=1`;
}

async function coffee(app: Awaited<ReturnType<typeof setup>>['app'], sub: string) {
  const response = await app.inject({ method: 'GET', url: '/v1/ritual-quota', headers: headers(sub) });
  return response.json().rewards.coffee as { completed: number; grantReady: boolean; confirmed: boolean };
}

describe('ritual rewarded SSV', () => {
  it('rejects an anonymous attempt and a forged completion', async () => {
    const { app } = await setup();
    const missing = await app.inject({ method: 'POST', url: '/v1/ritual-quota/rewarded/attempt', payload: { kind: 'coffee' } });
    expect(missing.statusCode).toBe(401);
    const forged = await app.inject({
      method: 'POST',
      url: '/v1/ritual-quota/rewarded/complete',
      headers: headers('user-a'),
      payload: { correlationId: 'client-made-id' },
    });
    expect(forged.statusCode).toBe(404);
    expect((await coffee(app, 'user-a')).completed).toBe(0);
    await app.close();
  });

  it('counts six signed views once, keeps five when the sixth is missing, and isolates accounts', async () => {
    const { app, ledger } = await setup();
    const opened = await app.inject({
      method: 'POST',
      url: '/v1/ritual-quota/rewarded/attempt',
      headers: headers('user-a'),
      payload: { kind: 'coffee' },
    });
    expect(opened.statusCode, opened.body).toBe(200);
    const body = opened.json();
    expect(body.confirmed).toBe(true);
    expect(body.customData).toEqual(expect.any(String));
    const bad = await app.inject({ method: 'GET', url: ssv(body.customData, 'tx-bad', UNIT, 'tampered') });
    expect(bad.statusCode).toBe(400);
    const gemUnit = await app.inject({ method: 'GET', url: ssv(body.customData, 'tx-gem', GEM_UNIT) });
    expect(gemUnit.statusCode).toBe(400);
    expect((await coffee(app, 'user-a')).completed).toBe(0);
    let custom = body.customData as string;
    for (let step = 1; step <= 5; step += 1) {
      const view = await app.inject({ method: 'GET', url: ssv(custom, `tx-${step}`) });
      expect(view.statusCode, view.body).toBe(200);
      const next = await app.inject({
        method: 'POST',
        url: '/v1/ritual-quota/rewarded/attempt',
        headers: headers('user-a'),
        payload: { kind: 'coffee' },
      });
      custom = next.json().customData as string;
      expect((await coffee(app, 'user-a')).completed).toBe(step);
    }
    const replay = await app.inject({ method: 'GET', url: ssv(custom, 'tx-5') });
    expect(replay.statusCode).toBe(200);
    expect((await coffee(app, 'user-a')).completed).toBe(5);
    const other = new RitualRewardClaims(secret);
    const foreign = other.issue({
      owner: identityKeyFromSubject('user-b'),
      kind: 'coffee',
      attempt: body.attemptId,
    }, Date.parse('2026-11-26T10:00:00Z')).customData;
    expect((await app.inject({ method: 'GET', url: ssv(foreign, 'tx-foreign') })).statusCode).toBe(400);
    expect((await coffee(app, 'user-b')).completed).toBe(0);
    const [first, second] = await Promise.all([
      app.inject({ method: 'GET', url: ssv(custom, 'tx-6a') }),
      app.inject({ method: 'GET', url: ssv(custom, 'tx-6b') }),
    ]);
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    const done = await coffee(app, 'user-a');
    expect(done.completed).toBe(6);
    expect(done.grantReady).toBe(true);
    expect(await ledger.balanceOf(identityKeyFromSubject('user-a'))).toBe(0);
    await app.close();
  });

  async function verifiedCoffee(app: Awaited<ReturnType<typeof setup>>['app'], views: number, tag: string) {
    const opened = await app.inject({
      method: 'POST',
      url: '/v1/ritual-quota/rewarded/attempt',
      headers: headers('user-a'),
      payload: { kind: 'coffee' },
    });
    let custom = opened.json().customData as string;
    for (let step = 1; step <= views; step += 1) {
      expect((await app.inject({ method: 'GET', url: ssv(custom, `${tag}-${step}`) })).statusCode).toBe(200);
      if (step === views) break;
      const next = await app.inject({
        method: 'POST',
        url: '/v1/ritual-quota/rewarded/attempt',
        headers: headers('user-a'),
        payload: { kind: 'coffee' },
      });
      custom = next.json().customData as string;
    }
  }

  it('returns rewarded_ad_required until six verified ads exist', async () => {
    const { app, store, clock, config } = await setup();
    await verifiedCoffee(app, 5, 'gate');
    const identity = identityKeyFromSubject('user-a');
    const five = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-early',
    });
    expect(five.action).toBe('reply');
    expect(JSON.stringify(five)).toContain('rewarded_ad_required');
    expect(JSON.stringify(five)).not.toContain('coffee_daily_quota');
    const again = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-early2',
    });
    expect(JSON.stringify(again)).toContain('rewarded_ad_required');
    expect((await coffee(app, 'user-a')).completed).toBe(5);
    await app.close();
  });

  it('spends one coffee grant once and returns it when the reading fails', async () => {
    const { app, store, clock, config } = await setup();
    await verifiedCoffee(app, 6, 'spend');
    const identity = identityKeyFromSubject('user-a');
    const first = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-0001',
    });
    expect(first.action).toBe('hold');
    const replay = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-0001',
    });
    expect(replay.action).not.toBe('hold');
    expect(JSON.stringify(replay)).toContain('rate_limited');
    expect((await coffee(app, 'user-a')).completed).toBe(6);
    if (first.action !== 'hold') throw new Error('expected hold');
    await failRitualQuota(store, identity, first.hold);
    const retried = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-0003',
    });
    expect(retried.action).toBe('hold');
    expect((await coffee(app, 'user-a')).completed).toBe(6);
    if (retried.action !== 'hold') throw new Error('expected returned hold');
    await failRitualQuota(store, identity, retried.hold);
    const palm = await admitRitualQuota({
      config, store, clock, operation: 'palm_analysis', identity, idempotencyKey: 'palm-op-00001',
    });
    expect(palm.action).toBe('reply');
    expect(JSON.stringify(palm)).toContain('rewarded_ad_required');
    await app.close();
  });

  it('answers a second coffee with the daily quota while the first hold stands', async () => {
    const { app, store, clock, config } = await setup();
    await verifiedCoffee(app, 6, 'quota');
    const identity = identityKeyFromSubject('user-a');
    const first = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-0001',
    });
    expect(first.action).toBe('hold');
    const second = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-0002',
    });
    expect(second.action).toBe('reply');
    expect(JSON.stringify(second)).toContain('coffee_daily_quota');
    expect(JSON.stringify(second)).not.toContain('rewarded_ad_required');
    await app.close();
  });

  it('lets only one of two concurrent coffee admits hold the grant', async () => {
    const { app, store, clock, config } = await setup();
    await verifiedCoffee(app, 6, 'race');
    const identity = identityKeyFromSubject('user-a');
    const [left, right] = await Promise.all([
      admitRitualQuota({
        config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-left1',
      }),
      admitRitualQuota({
        config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-right1',
      }),
    ]);
    const holds = [left, right].filter((item) => item.action === 'hold');
    expect(holds).toHaveLength(1);
    const refused = [left, right].find((item) => item.action !== 'hold');
    expect(JSON.stringify(refused)).toContain('coffee_daily_quota');
    expect((await coffee(app, 'user-a')).completed).toBe(6);
    await app.close();
  });

  it('leaves the live allowance unchanged while the six-step gate is off', async () => {
    const { app, store, clock, config } = await setup('0');
    const identity = identityKeyFromSubject('user-a');
    const held = await admitRitualQuota({
      config, store, clock, operation: 'coffee_analysis', identity, idempotencyKey: 'coffee-op-0001',
    });
    expect(held.action).toBe('hold');
    expect((await coffee(app, 'user-a')).completed).toBe(0);
    await app.close();
  });

  it('counts the iOS fortune unit once and ignores the same transaction', async () => {
    const { app } = await setup();
    const opened = await app.inject({
      method: 'POST',
      url: '/v1/ritual-quota/rewarded/attempt',
      headers: headers('user-a'),
      payload: { kind: 'coffee' },
    });
    const custom = opened.json().customData as string;
    const first = await app.inject({ method: 'GET', url: ssv(custom, 'tx-ios', IOS_UNIT) });
    expect(first.statusCode).toBe(200);
    expect((await coffee(app, 'user-a')).completed).toBe(1);
    const replay = await app.inject({ method: 'GET', url: ssv(custom, 'tx-ios', IOS_UNIT) });
    expect(replay.statusCode).toBe(200);
    expect((await coffee(app, 'user-a')).completed).toBe(1);
    await app.close();
  });

  it('rejects an expired ritual claim and a gem claim on the fortune route', async () => {
    const { app, clock } = await setup();
    const opened = await app.inject({
      method: 'POST',
      url: '/v1/ritual-quota/rewarded/attempt',
      headers: headers('user-a'),
      payload: { kind: 'coffee' },
    });
    const custom = opened.json().customData as string;
    clock.ms += 11 * 60_000;
    expect((await app.inject({ method: 'GET', url: ssv(custom, 'tx-late') })).statusCode).toBe(400);
    const gem = new RewardedIdentityClaims(secret).issue(identityKeyFromSubject('user-a'), clock.ms).customData;
    expect((await app.inject({ method: 'GET', url: ssv(gem, 'tx-gem-claim') })).statusCode).toBe(400);
    expect((await coffee(app, 'user-a')).completed).toBe(0);
    await app.close();
  });
});
