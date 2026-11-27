import { createSign, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ADMOB_SSV_PROBE, GoogleAdMobSsvVerifier, type AdMobSsvVerifier } from '../src/ads/admob-ssv.js';
import type { ServerClock } from '../src/reading/clock.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  appCheckHeader,
  authHeader,
  signHs256,
  StaticAppCheckVerifier,
  testApp,
  testConfig,
} from './helpers.js';

const secret = 'rewarded-ad-test-secret-that-is-over-32-characters';
const jwt = 'unit-test-jwt-secret';
const verifier: AdMobSsvVerifier = {
  verify: async ({ signedContent }) => !signedContent.includes('tampered'),
};

class Clock implements ServerClock {
  now(): Date { return new Date('2026-11-18T09:00:00Z'); }
}

function headers() {
  return { ...authHeader(signHs256(jwt, { sub: 'user-a' })), ...appCheckHeader() };
}

const SAMPLE_UNIT = 'ca-app-pub-3940256099942544/5224354917';

function ssv(customData: string, transactionId: string, prefix = 'ok', adUnit?: string): string {
  const unit = adUnit ? `&ad_unit=${encodeURIComponent(adUnit)}` : '';
  const query = `ad_network=${prefix}&reward_amount=1${unit}&transaction_id=${transactionId}&custom_data=${encodeURIComponent(customData)}&signature=valid&key_id=1`;
  return `/v1/ritual-quota/rewarded/ssv?${query}`;
}

function appWith(rewardVerifier: AdMobSsvVerifier) {
  return testApp(testConfig({
    AI_JWT_SECRET: jwt,
    ORACLY_REWARDED_AD_CLAIM_SECRET: secret,
    ORACLY_FREE_READING_REWARD_ADS: '6',
  }), undefined, {
    appCheck: new StaticAppCheckVerifier('test-app-check'),
    ritualQuotaStore: new MemoryDocumentStore(),
    readingClock: new Clock(),
    ritualRewardVerifier: rewardVerifier,
  });
}

describe('AdMob SSV URL probe', () => {
  it('accepts a signed probe and leaves coffee and palm progress at zero', async () => {
    const app = await appWith(verifier);
    const probe = await app.inject({ method: 'GET', url: ssv(ADMOB_SSV_PROBE, 'probe-tx') });
    const again = await app.inject({ method: 'GET', url: ssv(ADMOB_SSV_PROBE, 'probe-tx') });
    const forged = await app.inject({ method: 'GET', url: ssv(ADMOB_SSV_PROBE, 'probe-bad', 'tampered') });
    const quota = await app.inject({ method: 'GET', url: '/v1/ritual-quota', headers: headers() });
    expect(probe.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(forged.statusCode).toBe(400);
    expect(quota.json().rewards.coffee).toMatchObject({ confirmed: true, completed: 0 });
    expect(quota.json().rewards.palm).toMatchObject({ confirmed: true, completed: 0 });
    await app.close();
  });

  it('does not let a signed probe consume the transaction used by a normal reward', async () => {
    const app = await appWith(verifier);
    expect((await app.inject({ method: 'GET', url: ssv(ADMOB_SSV_PROBE, 'shared-tx') })).statusCode).toBe(200);
    const issued = await app.inject({
      method: 'POST',
      url: '/v1/ritual-quota/rewarded/attempt',
      headers: headers(),
      payload: { kind: 'coffee' },
    });
    expect(issued.statusCode).toBe(200);
    const customData = issued.json().customData as string;
    expect((await app.inject({ method: 'GET', url: ssv(customData, 'shared-tx', 'ok', SAMPLE_UNIT) })).statusCode).toBe(200);
    const quota = await app.inject({ method: 'GET', url: '/v1/ritual-quota', headers: headers() });
    expect(quota.json().rewards.coffee.completed).toBe(1);
    expect((await app.inject({ method: 'GET', url: ssv(ADMOB_SSV_PROBE, 'shared-tx') })).statusCode).toBe(200);
    expect((await app.inject({
      method: 'GET',
      url: '/v1/ritual-quota',
      headers: headers(),
    })).json().rewards.coffee.completed).toBe(1);
    await app.close();
  });

  it('rewards only the exact verified query and ignores encoded or duplicate parameters', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const pem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const sign = (content: string) => createSign('SHA256').update(content).sign(privateKey).toString('base64url');
    const fetchImpl: typeof fetch = async () => new Response(JSON.stringify({ keys: [{ keyId: 1, pem }] }), { status: 200 });
    const app = await appWith(new GoogleAdMobSsvVerifier(fetchImpl));
    const call = (query: string, signature: string) => app.inject({
      method: 'GET', url: `/v1/ritual-quota/rewarded/ssv?${query}&signature=${signature}&key_id=1`,
    });
    const decoded = 'ad_network=1&reward_item=Mücevher&transaction_id=sample-1&custom_data=oracly-ssv-probe';
    const encoded = decoded.replace('Mücevher', encodeURIComponent('Mücevher'));
    const benign = `ad_network=1&custom_data=${ADMOB_SSV_PROBE}&transaction_id=t1`;
    const issued = await app.inject({
      method: 'POST', url: '/v1/ritual-quota/rewarded/attempt',
      headers: headers(), payload: { kind: 'coffee' },
    });
    const claim = issued.json().customData as string;
    const hidden = `ad_network=1&custom_data=${encodeURIComponent(`${ADMOB_SSV_PROBE}&transaction_id=other`)}&transaction_id=t1&custom_data=${encodeURIComponent(claim)}`;
    const duplicated = `ad_network=1&custom_data=${claim}&custom_data=${ADMOB_SSV_PROBE}&transaction_id=t2`;
    expect((await call(encoded, sign(decoded))).statusCode).toBe(200);
    expect((await call(encoded.replace('sample-1', 'sample-2'), sign(decoded))).statusCode).toBe(400);
    expect((await call(hidden, sign(benign))).statusCode).toBe(400);
    expect((await call(duplicated, sign(duplicated))).statusCode).toBe(400);
    const quota = await app.inject({
      method: 'GET', url: '/v1/ritual-quota', headers: headers(),
    });
    expect(quota.json().rewards.coffee.completed).toBe(0);
    expect(quota.json().rewards.palm.completed).toBe(0);
    await app.close();
  });
});
