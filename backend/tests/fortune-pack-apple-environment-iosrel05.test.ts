/**
 * IOS-REL-05A — fortune pack App Store environment gate (P1).
 *
 * The production fortune-pack ledger accepts ONLY a Production-verified
 * transaction; the isolated Sandbox services (iOS review / reading-billing
 * QA) accept ONLY a Sandbox-verified one. No fallback to the other
 * environment, no credit / revoke on a wrong-environment transaction, and a
 * configured environment that disagrees with the isolation fails closed
 * before any App Store call.
 *
 * Fake App Store seams (no signature, no key, no network), fake product ids,
 * in-memory ledger. Not production evidence.
 */
import { describe, expect, it, vi } from 'vitest';
import { Environment, type JWSTransactionDecodedPayload } from '@apple/app-store-server-library';
import type { AppConfig } from '../src/config.js';
import { loadFortunePackCatalog, type FortunePackIds } from '../src/billing/fortune-pack-catalog.js';
import { createFortunePackService } from '../src/billing/fortune-pack-service.js';
import {
  createFortunePackVerifier,
  evaluateAppleConsumable,
  fortuneAppleAllowedEnvironment,
} from '../src/billing/fortune-pack-store.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { systemClock } from '../src/reading/clock.js';

const BUNDLE = 'com.example.fake.bundle';
const PACKAGE = 'com.example.fake.package';
const IOS_SINGLE = 'fake.fortune.single.ios';
const ANDROID_SINGLE = 'fake.fortune.single.android';
const FAKE_IDS: FortunePackIds = {
  singleAndroid: ANDROID_SINGLE,
  singleIos: IOS_SINGLE,
  tripleAndroid: 'fake.fortune.triple.android',
  tripleIos: 'fake.fortune.triple.ios',
  tenAndroid: 'fake.fortune.ten.android',
  tenIos: 'fake.fortune.ten.ios',
};
const APPLE_TOKEN = '11111111-2222-4333-8444-555555555555';
const ANDROID_TAG = 'a'.repeat(64);
const OWNER = 'owner-iosrel05';

type EnvName = 'Production' | 'Sandbox';
type Isolation = 'production' | 'iosReview' | 'readingQa';

function config(isolation: Isolation, prefer: EnvName): AppConfig {
  return {
    appleBundleId: BUNDLE,
    appleAppAppleId: 1,
    appleIssuerId: 'fake-issuer',
    appleKeyId: 'fake-key-id',
    applePrivateKey: 'fake-placeholder-not-a-key',
    appleRootCertificates: [Buffer.from('fake-root')],
    applePreferEnvironment: prefer,
    iosReviewService: isolation === 'iosReview',
    readingBillingQa: isolation === 'readingQa',
    playPackageName: PACKAGE,
    googlePlayCredentials: null,
    googlePlayUseAdc: true,
  } as unknown as AppConfig;
}

function payload(environment: unknown, extra: Record<string, unknown> = {}): JWSTransactionDecodedPayload {
  return {
    bundleId: BUNDLE,
    productId: IOS_SINGLE,
    transactionId: 'tx-iosrel05',
    type: 'Consumable',
    inAppOwnershipType: 'PURCHASED',
    appAccountToken: APPLE_TOKEN,
    ...(environment === undefined ? {} : { environment }),
    ...extra,
  } as JWSTransactionDecodedPayload;
}

/**
 * `library`: like SignedDataVerifier (payload environment must equal the
 * verifier environment, else it throws). `permissive`: returns the payload
 * whatever the verifier environment (defence-in-depth check below it).
 */
function harness(
  isolation: Isolation,
  prefer: EnvName,
  tx: JWSTransactionDecodedPayload,
  mode: 'library' | 'permissive' = 'library',
) {
  const store = new MemoryDocumentStore();
  const ledger = new FirestoreReadingCreditLedger(store, systemClock());
  const spies = Object.getOwnPropertyNames(FirestoreReadingCreditLedger.prototype)
    .filter((name) => name !== 'constructor')
    .filter((name) => typeof Object.getOwnPropertyDescriptor(FirestoreReadingCreditLedger.prototype, name)?.value === 'function')
    .map((name) => vi.spyOn(ledger as unknown as Record<string, (...args: unknown[]) => unknown>, name));
  const calls = { jws: [] as Environment[], info: [] as Environment[], fetch: 0 };
  const verifier = createFortunePackVerifier(config(isolation, prefer), {
    fetchImpl: async () => {
      calls.fetch += 1;
      throw new Error('no network in this test');
    },
    getAccessToken: async () => 'fake-access-token',
    verifyAppleJws: async (_jws, environment) => {
      calls.jws.push(environment);
      if (mode === 'library' && tx.environment !== environment) throw new Error('INVALID_ENVIRONMENT');
      return tx;
    },
    getAppleTransactionInfo: async (_id, environment) => {
      calls.info.push(environment);
      return { signedTransactionInfo: 'fake.signed.info' };
    },
  });
  const service = createFortunePackService({
    enabled: true,
    catalog: loadFortunePackCatalog(FAKE_IDS, { listed: true }),
    ledger,
    verifier,
    playPackageName: PACKAGE,
    appleBundleId: BUNDLE,
  });
  const ledgerCalls = () => spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0);
  const resetLedgerCalls = () => spies.forEach((spy) => spy.mockClear());
  const iosRequest = (extra: Record<string, unknown> = {}) => ({
    ownerUserId: OWNER,
    platform: 'ios' as const,
    productId: IOS_SINGLE,
    purchaseToken: 'fake.jws.token',
    expectedAccountTag: APPLE_TOKEN,
    ...extra,
  });
  return { store, ledger, service, calls, ledgerCalls, resetLedgerCalls, iosRequest };
}

describe('IOS-REL-05A — allowed environment', () => {
  it('production process → Production; isolated Sandbox services → Sandbox', () => {
    expect(fortuneAppleAllowedEnvironment({ iosReviewService: false, readingBillingQa: false })).toBe('Production');
    expect(fortuneAppleAllowedEnvironment({ iosReviewService: true, readingBillingQa: false })).toBe('Sandbox');
    expect(fortuneAppleAllowedEnvironment({ iosReviewService: false, readingBillingQa: true })).toBe('Sandbox');
  });
});

describe('IOS-REL-05A — PO acceptance cases', () => {
  it('Production + verified Production → purchased / granted (Production verifier only)', async () => {
    const h = harness('production', 'Production', payload('Production'));
    const result = await h.service.fulfill(h.iosRequest());
    expect(result).toMatchObject({ status: 'granted', units: 1 });
    expect(h.calls.jws).toEqual([Environment.PRODUCTION]);
    expect(h.calls.fetch).toBe(0);
  });

  it('Production + Sandbox transaction (library verifier) → rejected, no Sandbox fallback, ZERO ledger calls', async () => {
    const h = harness('production', 'Production', payload('Sandbox'));
    const result = await h.service.fulfill(h.iosRequest());
    expect(result.status).toBe('rejected');
    expect(h.calls.jws).toEqual([Environment.PRODUCTION]);
    expect(h.ledgerCalls()).toBe(0);
    expect(h.store.docs.size).toBe(0);
  });

  it('Production + Sandbox transaction (decoder that does not check) → rejected environment_not_allowed, ZERO ledger calls', async () => {
    const h = harness('production', 'Production', payload('Sandbox'), 'permissive');
    const result = await h.service.fulfill(h.iosRequest());
    expect(result).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
    expect(h.ledgerCalls()).toBe(0);
    expect(h.store.docs.size).toBe(0);
  });

  it('Production + Sandbox transaction via transactionId / Server API → only Production read, rejected, ZERO ledger calls', async () => {
    const h = harness('production', 'Production', payload('Sandbox'));
    const result = await h.service.fulfill(h.iosRequest({ purchaseToken: 'not-a-jws', transactionId: 'tx-iosrel05' }));
    expect(result.status).toBe('rejected');
    expect(h.calls.info).toEqual([Environment.PRODUCTION]);
    expect(h.calls.jws).toEqual([Environment.PRODUCTION]);
    expect(h.ledgerCalls()).toBe(0);
  });

  it('Sandbox (iOS review) + verified Sandbox → purchased / granted (Sandbox verifier only)', async () => {
    const h = harness('iosReview', 'Sandbox', payload('Sandbox'));
    const result = await h.service.fulfill(h.iosRequest());
    expect(result).toMatchObject({ status: 'granted', units: 1 });
    expect(h.calls.jws).toEqual([Environment.SANDBOX]);
  });

  it('Sandbox (reading-billing QA) + verified Sandbox → purchased / granted', async () => {
    const h = harness('readingQa', 'Sandbox', payload('Sandbox'));
    expect(await h.service.fulfill(h.iosRequest())).toMatchObject({ status: 'granted', units: 1 });
    expect(h.calls.jws).toEqual([Environment.SANDBOX]);
  });

  it('Sandbox + Production transaction → rejected, no Production fallback, ZERO ledger calls', async () => {
    const lib = harness('iosReview', 'Sandbox', payload('Production'));
    expect((await lib.service.fulfill(lib.iosRequest())).status).toBe('rejected');
    expect(lib.calls.jws).toEqual([Environment.SANDBOX]);
    expect(lib.ledgerCalls()).toBe(0);
    const permissive = harness('iosReview', 'Sandbox', payload('Production'), 'permissive');
    expect(await permissive.service.fulfill(permissive.iosRequest())).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
    expect(permissive.ledgerCalls()).toBe(0);
  });

  for (const [label, env] of [
    ['missing', undefined],
    ['null', null],
    ['empty', ''],
    ['Xcode', 'Xcode'],
    ['LocalTesting', 'LocalTesting'],
    ['lower-case production', 'production'],
    ['non-string', 1],
  ] as Array<[string, unknown]>) {
    it(`payload environment ${label} → rejected environment_not_allowed, ZERO ledger calls`, async () => {
      const h = harness('production', 'Production', payload(env), 'permissive');
      expect(await h.service.fulfill(h.iosRequest())).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
      expect(h.ledgerCalls()).toBe(0);
      expect(h.store.docs.size).toBe(0);
    });
  }

  it('APPLE_IAP_ENVIRONMENT Sandbox on a production process → unavailable before any App Store call', async () => {
    const h = harness('production', 'Sandbox', payload('Sandbox'), 'permissive');
    const result = await h.service.fulfill(h.iosRequest({ transactionId: 'tx-iosrel05' }));
    expect(result).toEqual({ status: 'error', reason: 'apple_environment_misconfigured' });
    expect(h.calls).toEqual({ jws: [], info: [], fetch: 0 });
    expect(h.ledgerCalls()).toBe(0);
  });

  it('APPLE_IAP_ENVIRONMENT Production on an isolated Sandbox service → unavailable before any App Store call', async () => {
    const h = harness('iosReview', 'Production', payload('Production'), 'permissive');
    const result = await h.service.fulfill(h.iosRequest({ purchaseToken: 'not-a-jws', transactionId: 'tx-iosrel05' }));
    expect(result).toEqual({ status: 'error', reason: 'apple_environment_misconfigured' });
    expect(h.calls).toEqual({ jws: [], info: [], fetch: 0 });
    expect(h.ledgerCalls()).toBe(0);
  });

  it('revoked wrong-environment transaction → rejected (not inactive): no revoke of an existing Production credit', async () => {
    const prod = payload('Production');
    const h = harness('production', 'Production', prod, 'permissive');
    expect(await h.service.fulfill(h.iosRequest())).toMatchObject({ status: 'granted', units: 1 });
    const storeKey = `ios\0${prod.transactionId}`;
    const before = await h.ledger.inspectPurchase(storeKey);
    expect(before).not.toBeNull();
    Object.assign(prod, { environment: 'Sandbox', revocationDate: Date.now() });
    h.resetLedgerCalls();
    expect(await h.service.fulfill(h.iosRequest())).toEqual({ status: 'rejected', reason: 'environment_not_allowed' });
    expect(h.ledgerCalls()).toBe(0);
    expect(await h.ledger.inspectPurchase(storeKey)).toEqual(before);
  });

  it('revoked Production transaction on Production → still inactive (refund behaviour kept)', () => {
    expect(evaluateAppleConsumable(payload('Production', { revocationDate: 1 }), {
      bundleId: BUNDLE,
      productId: IOS_SINGLE,
      allowedEnvironment: 'Production',
      verifiedEnvironment: 'Production',
    })).toEqual({ kind: 'inactive', reason: 'revoked', canonicalId: 'tx-iosrel05' });
  });

  it('verified environment different from the allowed one → rejected before the revocation branch', () => {
    expect(evaluateAppleConsumable(payload('Production', { revocationDate: 1 }), {
      bundleId: BUNDLE,
      productId: IOS_SINGLE,
      allowedEnvironment: 'Production',
      verifiedEnvironment: 'Sandbox',
    })).toEqual({ kind: 'rejected', reason: 'environment_not_allowed' });
  });

  it('replay: an already granted Production transaction returns the existing idempotent result', async () => {
    const h = harness('production', 'Production', payload('Production'));
    expect(await h.service.fulfill(h.iosRequest())).toMatchObject({ status: 'granted', units: 1 });
    const storeKey = `ios\0tx-iosrel05`;
    const granted = await h.ledger.inspectPurchase(storeKey);
    expect(await h.service.fulfill(h.iosRequest())).toMatchObject({ status: 'replayed', units: 1 });
    expect(await h.service.fulfill(h.iosRequest({ clientFinished: true }))).toEqual({ status: 'replayed', units: 1, storeFinish: 'finished' });
    const after = await h.ledger.inspectPurchase(storeKey);
    expect(after?.units).toBe(granted?.units);
    expect(after?.ownerUserId).toBe(OWNER);
  });
});

describe('IOS-REL-05A — Android path unchanged', () => {
  it('Play purchase is granted and consumed even when the Apple environment is misconfigured; no Apple seam is called', async () => {
    const store = new MemoryDocumentStore();
    const ledger = new FirestoreReadingCreditLedger(store, systemClock());
    const appleCalls: string[] = [];
    const playCalls: string[] = [];
    const verifier = createFortunePackVerifier(config('production', 'Sandbox'), {
      getAccessToken: async () => 'fake-access-token',
      fetchImpl: async (input) => {
        const url = String(input);
        playCalls.push(url.endsWith(':consume') ? 'consume' : 'get');
        if (url.endsWith(':consume')) return new Response(null, { status: 204 });
        return new Response(JSON.stringify({
          purchaseState: 0,
          consumptionState: 0,
          productId: ANDROID_SINGLE,
          packageName: PACKAGE,
          obfuscatedExternalAccountId: ANDROID_TAG,
        }), { status: 200 });
      },
      verifyAppleJws: async () => {
        appleCalls.push('jws');
        throw new Error('unexpected');
      },
      getAppleTransactionInfo: async () => {
        appleCalls.push('info');
        throw new Error('unexpected');
      },
    });
    const service = createFortunePackService({
      enabled: true,
      catalog: loadFortunePackCatalog(FAKE_IDS, { listed: true }),
      ledger,
      verifier,
      playPackageName: PACKAGE,
      appleBundleId: BUNDLE,
    });
    const result = await service.fulfill({
      ownerUserId: OWNER,
      platform: 'android',
      productId: ANDROID_SINGLE,
      purchaseToken: 'fake-play-token',
      expectedAccountTag: ANDROID_TAG,
    });
    expect(result).toEqual({ status: 'granted', units: 1, storeFinish: 'finished' });
    expect(playCalls).toEqual(['get', 'consume']);
    expect(appleCalls).toEqual([]);
  });
});
