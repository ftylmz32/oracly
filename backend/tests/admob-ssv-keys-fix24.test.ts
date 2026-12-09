/**
 * PO FIX 24 / FIX 26 — AdMob SSV key outage must not look like an invalid signature.
 * LOCAL ONLY: stubbed fetch / verifier, no network.
 */
import { describe, expect, it } from 'vitest';
import {
  ADMOB_SSV_PROBE,
  AdMobSsvKeysUnavailableError,
  GoogleAdMobSsvVerifier,
  isAdMobSsvKeysUnavailable,
} from '../src/ads/admob-ssv.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { StaticAppCheckVerifier, testApp, testConfig } from './helpers.js';

describe('AdMob SSV key outage (FIX 24)', () => {
  it('throws on key fetch failure / empty set; false only for bad signatures', async () => {
    const down: typeof fetch = async () => new Response('nope', { status: 503 });
    const empty: typeof fetch = async () => new Response(JSON.stringify({ keys: [] }), { status: 200 });
    const downVerifier = new GoogleAdMobSsvVerifier(down);
    const emptyVerifier = new GoogleAdMobSsvVerifier(empty);
    const input = {
      signedContent: 'transaction_id=t&custom_data=c',
      signature: 'abc',
      keyId: '1',
    };
    await expect(downVerifier.verify(input)).rejects.toBeInstanceOf(AdMobSsvKeysUnavailableError);
    await expect(emptyVerifier.verify(input)).rejects.toSatisfy(isAdMobSsvKeysUnavailable);
    // Malformed key id is a permanent invalid (400), not a key outage.
    expect(await new GoogleAdMobSsvVerifier(down).verify({ ...input, keyId: 'bad' })).toBe(false);
  });

  it('HTTP 503 on key outage (ritual SSV); bad signature stays 400', async () => {
    const jwt = 'unit-test-jwt-secret-for-admob-fix24-http';
    const secret = 'rewarded-ad-test-secret-that-is-over-32-characters';
    const down = {
      verify: async () => {
        throw new AdMobSsvKeysUnavailableError('ssv_keys_unavailable');
      },
    };
    const app = await testApp(testConfig({
      AI_JWT_SECRET: jwt,
      ORACLY_REWARDED_AD_CLAIM_SECRET: secret,
      ORACLY_FREE_READING_REWARD_ADS: '6',
    }), undefined, {
      appCheck: new StaticAppCheckVerifier('test-app-check'),
      ritualQuotaStore: new MemoryDocumentStore(),
      ritualRewardVerifier: down,
    });
    const probe = `/v1/ritual-quota/rewarded/ssv?ad_network=1&transaction_id=t&custom_data=${encodeURIComponent(ADMOB_SSV_PROBE)}&signature=x&key_id=1`;
    expect((await app.inject({ method: 'GET', url: probe })).statusCode).toBe(503);
    await app.close();

    const badSig = await testApp(testConfig({
      AI_JWT_SECRET: jwt,
      ORACLY_REWARDED_AD_CLAIM_SECRET: secret,
      ORACLY_FREE_READING_REWARD_ADS: '6',
    }), undefined, {
      appCheck: new StaticAppCheckVerifier('test-app-check'),
      ritualQuotaStore: new MemoryDocumentStore(),
      ritualRewardVerifier: { verify: async () => false },
    });
    expect((await badSig.inject({ method: 'GET', url: probe })).statusCode).toBe(400);
    await badSig.close();
  });
});
