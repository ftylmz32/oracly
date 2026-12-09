/**
 * D-211 — iOS reading-credit ownership through Apple's appAccountToken.
 * Fake store verifier, fake JWS decoder and MemoryDocumentStore only. No App
 * Store, no Play, no Firestore, no production call. Not a device, sandbox or
 * store-payment pass.
 */
import { createHash } from 'node:crypto';
import { Environment, VerificationStatus } from '@apple/app-store-server-library';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import type { AppConfig } from '../src/config.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { ConsumableVerifier, ConsumableVerifyResult } from '../src/reading/reading-commerce-verify.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import {
  appleConsumableTrust,
  readingAppleAllowedEnvironment,
} from '../src/reading/reading-consumable-apple.js';
import { createReadingConsumableVerifier } from '../src/reading/reading-consumable-verifier.js';
import { ReadingEntitlementLedger } from '../src/reading/reading-entitlement-ledger.js';
import { PURCHASE_REVIEWS, iosPurchaseReviewId } from '../src/reading/reading-entitlement-purchase.js';
import type { ServerClock } from '../src/reading/clock.js';
import {
  StaticAppCheckVerifier,
  appCheckHeader,
  authHeader,
  signHs256,
  testApp,
  testConfig,
} from './helpers.js';

const SECRET = 'unit-test-jwt-secret';
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const URL_VERIFY = '/v1/reading-entitlements/verify';
const URL_TAG = '/v1/reading-entitlements/account-tag';
const PALM = 'app.oracly.reading.palm';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const clock: ServerClock = { now: () => new Date(NOW) };
const ownerA = identityKeyFromSubject('user-a');
const ownerB = identityKeyFromSubject('user-b');

function config() {
  return testConfig({
    AI_JWT_SECRET: SECRET,
    AI_APP_CHECK_REQUIRED: 'true',
    AI_DAILY_SPEND_CAP_USD: '5',
    ORACLY_READING_COMMERCE_ENABLED: 'true',
  });
}

const openApps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  const apps = openApps.splice(0, openApps.length);
  await Promise.allSettled(apps.map((app) => Promise.resolve().then(() => app.close())));
});

/** Transaction id of a fake JWS: `valid-a-1#2` is a second JWS of `valid-a-1`. */
function txOf(token: string): string {
  // Like a real App Store id it does not contain the purchase token.
  return `2000${createHash('sha256').update(token.split('#')[0]!).digest('hex').slice(0, 12)}`;
}

/**
 * Fake store over the harness store. iOS: `valid-a-*` / `valid-b-*` carry
 * user-a / user-b's SERVER Apple UUID in the verified transaction,
 * `valid-none-*` carries none, `valid-bad-*` a malformed token. Android:
 * the same prefixes pick the Play account tag (D-209 / D-210 unchanged).
 */
function fakeStore(store: MemoryDocumentStore) {
  const tokens = new FirestoreReadingCreditLedger(store, clock);
  const consumed: string[] = [];
  const seen: Array<Record<string, unknown>> = [];
  const verifier: ConsumableVerifier = {
    admitted: true,
    androidAdmitted: true,
    iosAdmitted: true,
    async verify(request) {
      seen.push({ ...request });
      const token = request.purchaseToken;
      if (!token.startsWith('valid-')) return { ok: false, reason: 'unverified' };
      const result: ConsumableVerifyResult = { ok: true, transactionId: txOf(token) };
      const buyer = token.startsWith('valid-a-') ? 'user-a' : token.startsWith('valid-b-') ? 'user-b' : null;
      if (request.platform === 'android') {
        if (buyer) result.externalAccountId = androidAccountTag(buyer);
        return result;
      }
      result.environment = 'Production';
      if (buyer) result.appAccountToken = await tokens.ensureAppleAccountToken(identityKeyFromSubject(buyer));
      if (token.startsWith('valid-bad-')) result.appAccountToken = 'not-a-uuid';
      return result;
    },
    async consume(request) {
      consumed.push(request.purchaseToken);
      return 'done';
    },
  };
  return { verifier, consumed, seen, tokens };
}

async function harness() {
  const store = new MemoryDocumentStore();
  const fake = fakeStore(store);
  const cfg = config();
  const app = await testApp(cfg, async () => {
    throw new Error('verify must not call the AI provider');
  }, {
    appCheck: new StaticAppCheckVerifier('good-token'),
    readingClock: clock,
    gemStore: store,
    readingCommerceVerifier: fake.verifier,
  });
  openApps.push(app);
  const headers = (sub: string) => ({
    ...authHeader(signHs256(SECRET, { sub })),
    ...appCheckHeader('good-token'),
  });
  const verify = (
    sub: string,
    token: string,
    platform: 'android' | 'ios' = 'ios',
    extra: Record<string, unknown> = {},
  ) => app.inject({
    method: 'POST',
    url: URL_VERIFY,
    headers: headers(sub),
    payload: { platform, productId: PALM, purchaseToken: token, ...extra },
  });
  return {
    app,
    store,
    fake,
    headers,
    verify,
    appleAppId: (cfg.appleBundleId?.trim() || cfg.playPackageName.trim()),
    ledger: new ReadingEntitlementLedger(store),
  };
}

function keysOf(store: MemoryDocumentStore, collection: string): string[] {
  return [...store.docs.keys()].filter((key) => key.startsWith(`${collection}/`));
}

function reviews(store: MemoryDocumentStore) {
  return keysOf(store, PURCHASE_REVIEWS).map((key) => store.docs.get(key)!);
}

async function setBarrier(store: MemoryDocumentStore, owner: string) {
  await store.runTransaction(async (tx) => {
    tx.set(store.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(owner)), { status: 'deleting' });
  });
}

describe('D-211 account-tag issues the server Apple UUID', () => {
  it('returns androidTag + appleAccountToken; same UUID as the D-186 ledger; per identity', async () => {
    const { app, headers, fake } = await harness();
    const a = (await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-a') })).json().data;
    expect(a).toEqual({ status: 'ready', androidTag: androidAccountTag('user-a'), appleAccountToken: expect.stringMatching(UUID) });
    expect(a.appleAccountToken).toBe(await fake.tokens.ensureAppleAccountToken(ownerA));
    const again = (await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-a') })).json().data;
    expect(again.appleAccountToken).toBe(a.appleAccountToken);
    const b = (await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-b') })).json().data;
    expect(b.appleAccountToken).toMatch(UUID);
    expect(b.appleAccountToken).not.toBe(a.appleAccountToken);
  });

  it('ignores identity hints in query and body; writes only the one-time UUID document', async () => {
    const { app, store, headers, fake } = await harness();
    const before = [...store.docs.keys()];
    const viaQuery = await app.inject({
      method: 'GET',
      url: `${URL_TAG}?uid=user-b&identityKey=${encodeURIComponent(ownerB)}&appleAccountToken=00000000-0000-4000-8000-000000000000`,
      headers: headers('user-a'),
    });
    const added = [...store.docs.keys()].filter((key) => !before.includes(key));
    expect(added).toHaveLength(1);
    expect(added[0]!.startsWith('readingCreditAccountTags/')).toBe(true);
    expect(viaQuery.json().data.appleAccountToken).toBe(await fake.tokens.ensureAppleAccountToken(ownerA));
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
    expect(keysOf(store, 'readingEntitlementBalances')).toEqual([]);
    expect(keysOf(store, PURCHASE_REVIEWS)).toEqual([]);
  });

  it('a deleting account gets no Apple UUID and no write (Android tag unchanged)', async () => {
    const { app, store, headers } = await harness();
    await setBarrier(store, ownerA);
    const before = new Map(store.docs);
    const response = await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-a') });
    expect(response.json().data).toEqual({ status: 'ready', androidTag: androidAccountTag('user-a') });
    expect(new Map(store.docs)).toEqual(before);
  });
});

describe('D-211 iOS verify — ownership from the verified transaction only', () => {
  it('matching verified token grants once; replay (also another JWS of the same transaction) adds no credit', async () => {
    const { verify, ledger, fake } = await harness();
    const first = await verify('user-a', 'valid-a-1');
    expect(first.json().data).toMatchObject({ granted: true, idempotent: false, consumeState: 'skipped' });
    const replay = await verify('user-a', 'valid-a-1');
    expect(replay.json().data).toMatchObject({ granted: true, idempotent: true });
    const otherJws = await verify('user-a', 'valid-a-1#2');
    expect(otherJws.json().data).toMatchObject({ granted: true, idempotent: true });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(fake.consumed).toEqual([]);
  });

  it('a client-declared token is ignored (body field never reaches the store check)', async () => {
    const { store, verify, ledger, fake } = await harness();
    const ownToken = await fake.tokens.ensureAppleAccountToken(ownerA);
    const declared = await verify('user-a', 'valid-none-decl', 'ios', {
      appAccountToken: ownToken,
      appleAccountToken: ownToken,
    });
    expect(declared.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    // The client body is not forwarded to the verifier as ownership proof.
    expect(fake.seen.at(-1)).toEqual({ platform: 'ios', productId: PALM, purchaseToken: 'valid-none-decl' });
    const spoofed = await verify('user-a', 'valid-b-decl', 'ios', { appAccountToken: ownToken });
    expect(spoofed.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
  });

  it('another account\'s token: account_mismatch, credit 0, one review, payment record not deleted', async () => {
    const { store, verify, ledger, appleAppId } = await harness();
    const owned = await verify('user-b', 'valid-b-7');
    expect(owned.json().data.granted).toBe(true);
    const purchasesBefore = keysOf(store, 'readingEntitlementPurchases').map((key) => [key, store.docs.get(key)]);
    expect(purchasesBefore.length).toBeGreaterThan(0);
    const mismatch = await verify('user-a', 'valid-b-7');
    expect(mismatch.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    // Repeat and a second JWS of the same transaction: still one review.
    await verify('user-a', 'valid-b-7');
    await verify('user-a', 'valid-b-7#2');
    expect(keysOf(store, 'readingEntitlementPurchases').map((key) => [key, store.docs.get(key)])).toEqual(purchasesBefore);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect((await ledger.balance(ownerB)).palm).toBe(1);
    const saved = reviews(store);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      ownerUserId: ownerA,
      platform: 'ios',
      appId: appleAppId,
      productId: PALM,
      transactionId: txOf('valid-b-7'),
      reason: 'account_mismatch',
      state: 'open',
    });
    expect(keysOf(store, PURCHASE_REVIEWS)).toEqual([
      `${PURCHASE_REVIEWS}/${iosPurchaseReviewId(appleAppId, txOf('valid-b-7'))}`,
    ]);
    const raw = JSON.stringify(saved);
    expect(raw).not.toContain('valid-b-7');
  });

  it('a mismatch before any grant leaves the purchase claimable by its owner', async () => {
    const { store, verify, ledger } = await harness();
    await verify('user-a', 'valid-b-8');
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
    const owner = await verify('user-b', 'valid-b-8');
    expect(owner.json().data).toMatchObject({ granted: true, idempotent: false });
    expect((await ledger.balance(ownerB)).palm).toBe(1);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
  });

  it('a malformed verified token is a mismatch, never "absent"', async () => {
    const { verify, ledger } = await harness();
    const response = await verify('user-a', 'valid-bad-1');
    expect(response.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    expect((await ledger.balance(ownerA)).palm).toBe(0);
  });

  it('no token on a new purchase: account_unverified, credit 0, no purchase record, one review', async () => {
    const { store, verify, ledger } = await harness();
    const first = await verify('user-a', 'valid-none-1');
    expect(first.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    await verify('user-a', 'valid-none-1');
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
    expect(keysOf(store, 'readingEntitlementBalances')).toEqual([]);
    expect(reviews(store)).toHaveLength(1);
    expect(reviews(store)[0]).toMatchObject({ platform: 'ios', reason: 'account_unverified' });
  });

  it('no token on an old purchase of this account: idempotent replay, no second credit, no review', async () => {
    const { store, verify, ledger, appleAppId } = await harness();
    await ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'ios', appId: appleAppId, productId: PALM,
      purchaseToken: 'valid-none-old', transactionId: txOf('valid-none-old'), atMs: NOW - 1000,
    });
    const replay = await verify('user-a', 'valid-none-old');
    expect(replay.json().data).toMatchObject({ granted: true, idempotent: true, balance: { palm: 1, palmPurchases: 1 } });
    // Another JWS of the same old transaction also only replays.
    const otherJws = await verify('user-a', 'valid-none-old#2');
    expect(otherJws.json().data).toMatchObject({ granted: true, idempotent: true });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(reviews(store)).toHaveLength(0);
  });

  it('no token on an old purchase held by another account: no right, nothing moved or deleted', async () => {
    const { store, verify, ledger, appleAppId } = await harness();
    await ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'ios', appId: appleAppId, productId: PALM,
      purchaseToken: 'valid-none-held', transactionId: txOf('valid-none-held'), atMs: NOW - 1000,
    });
    const before = new Map(store.docs);
    const other = await verify('user-b', 'valid-none-held');
    expect(other.json().data).toEqual({ granted: false, reason: 'purchase_bound_to_other_account' });
    expect((await ledger.balance(ownerB)).palm).toBe(0);
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(new Map(store.docs)).toEqual(before);
  });

  it('first owner stays: a granted purchase presented by another account never moves', async () => {
    const { store, verify, ledger } = await harness();
    expect((await verify('user-a', 'valid-a-first')).json().data.granted).toBe(true);
    const purchases = keysOf(store, 'readingEntitlementPurchases').map((key) => [key, store.docs.get(key)]);
    const byB = await verify('user-b', 'valid-a-first');
    expect(byB.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    expect(keysOf(store, 'readingEntitlementPurchases').map((key) => [key, store.docs.get(key)])).toEqual(purchases);
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect((await ledger.balance(ownerB)).palm).toBe(0);
  });

  it('a deleting account with a token: account_unavailable, nothing written (no UUID, no review, no credit)', async () => {
    const { store, verify, ledger, fake } = await harness();
    // Both UUIDs exist before the barrier (the fake store reads them).
    await fake.tokens.ensureAppleAccountToken(ownerA);
    await fake.tokens.ensureAppleAccountToken(ownerB);
    await setBarrier(store, ownerA);
    const before = new Map(store.docs);
    for (const token of ['valid-a-del', 'valid-b-del', 'valid-none-del']) {
      const response = await verify('user-a', token);
      expect(response.json().data).toEqual({ granted: false, reason: 'account_unavailable' });
    }
    expect(new Map(store.docs)).toEqual(before);
    expect(reviews(store)).toHaveLength(0);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
  });
});

describe('D-211 Android is unchanged', () => {
  it('tag match grants and consumes; other tag mismatches; untagged new is unverified', async () => {
    const { verify, ledger, fake } = await harness();
    const granted = await verify('user-a', 'valid-a-and', 'android');
    expect(granted.json().data).toMatchObject({ granted: true, idempotent: false, consumeState: 'done' });
    const mismatch = await verify('user-a', 'valid-b-and', 'android');
    expect(mismatch.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    const untagged = await verify('user-a', 'valid-none-and', 'android');
    expect(untagged.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(fake.consumed).toEqual(['valid-a-and']);
  });

  it('Android never reads an Apple token', async () => {
    const { store, verify } = await harness();
    await verify('user-a', 'valid-a-and2', 'android');
    // The Android path creates no Apple UUID document.
    expect(keysOf(store, 'readingCreditAccountTags')).toEqual([]);
  });
});

// ---------------------------------------------------------------- live verifier, fake JWS decoder

type FakeJws = { env: 'Production' | 'Sandbox'; payload: Record<string, unknown> };

function appleConfig(billingQa: boolean): AppConfig {
  return {
    ...testConfig(),
    appleBundleId: 'app.oracly',
    appleIssuerId: 'issuer',
    appleKeyId: 'key',
    applePrivateKey: 'unit-test-not-a-key',
    appleRootCertificates: [Buffer.from('unit-test-root')],
    applePreferEnvironment: 'Production',
    readingBillingQa: billingQa,
  };
}

function payload(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    bundleId: 'app.oracly',
    productId: PALM,
    transactionId: '2000000001',
    originalTransactionId: '2000000001',
    type: 'Consumable',
    inAppOwnershipType: 'PURCHASED',
    appAccountToken: '11111111-2222-4333-8444-555555555555',
    ...extra,
  };
}

function liveVerifier(billingQa: boolean, jws: Record<string, FakeJws>) {
  return createReadingConsumableVerifier(appleConfig(billingQa), fetch, {
    verifyJws: async (token, environment) => {
      const entry = jws[token];
      if (!entry) throw Object.assign(new Error(''), { status: VerificationStatus.VERIFICATION_FAILURE });
      if (entry.env !== environment) {
        throw Object.assign(new Error(''), { status: VerificationStatus.INVALID_ENVIRONMENT });
      }
      return entry.payload as never;
    },
  });
}

describe('D-211 App Store environment and trust (Economy K2)', () => {
  const jws: Record<string, FakeJws> = {
    prod: { env: 'Production', payload: payload({ environment: Environment.PRODUCTION }) },
    sandbox: { env: 'Sandbox', payload: payload({ environment: Environment.SANDBOX }) },
    prodNoToken: { env: 'Production', payload: payload({ appAccountToken: undefined }) },
    prodSignedSandbox: { env: 'Production', payload: payload({ environment: Environment.SANDBOX }) },
    prodNoOwnership: { env: 'Production', payload: payload({ inAppOwnershipType: undefined }) },
    prodFamily: { env: 'Production', payload: payload({ inAppOwnershipType: 'FAMILY_SHARED' }) },
    prodNoType: { env: 'Production', payload: payload({ type: undefined }) },
    prodUpperToken: { env: 'Production', payload: payload({ appAccountToken: '11111111-2222-4333-8444-555555555555'.toUpperCase() }) },
  };
  const request = (purchaseToken: string) => ({ platform: 'ios' as const, productId: PALM as never, purchaseToken });

  it('allowed environment follows the ledger: QA → Sandbox only, everything else → Production only', () => {
    expect(readingAppleAllowedEnvironment(true)).toBe('Sandbox');
    expect(readingAppleAllowedEnvironment(false)).toBe('Production');
  });

  it('production ledger: Production passes with the verified token; Sandbox (fallback-decoded) is refused', async () => {
    const verifier = liveVerifier(false, jws);
    expect(verifier.iosAdmitted).toBe(true);
    expect(await verifier.verify(request('prod'))).toEqual({
      ok: true,
      transactionId: '2000000001',
      environment: 'Production',
      appAccountToken: '11111111-2222-4333-8444-555555555555',
    });
    expect(await verifier.verify(request('sandbox'))).toMatchObject({ ok: false, reason: 'environment_not_allowed' });
  });

  it('QA ledger: Sandbox passes; Production is refused', async () => {
    const verifier = liveVerifier(true, jws);
    expect(await verifier.verify(request('sandbox'))).toMatchObject({ ok: true, environment: 'Sandbox' });
    expect(await verifier.verify(request('prod'))).toMatchObject({ ok: false, reason: 'environment_not_allowed' });
  });

  it('signed environment must agree; ownership type and consumable type are required', async () => {
    const verifier = liveVerifier(false, jws);
    expect(await verifier.verify(request('prodSignedSandbox'))).toMatchObject({ ok: false, reason: 'environment_not_allowed' });
    expect(await verifier.verify(request('prodNoOwnership'))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await verifier.verify(request('prodFamily'))).toMatchObject({ ok: false, reason: 'invalid' });
    expect(await verifier.verify(request('prodNoType'))).toMatchObject({ ok: false, reason: 'invalid' });
  });

  it('token is read from the verified payload only (absent → null, upper case normalized)', async () => {
    const verifier = liveVerifier(false, jws);
    expect(await verifier.verify(request('prodNoToken'))).toMatchObject({ ok: true, appAccountToken: null });
    expect(await verifier.verify(request('prodUpperToken'))).toMatchObject({
      ok: true,
      appAccountToken: '11111111-2222-4333-8444-555555555555',
    });
    expect(await verifier.verify(request('unknown-jws'))).toMatchObject({ ok: false, reason: 'unverified' });
  });

  it('trust function is strict on its own', () => {
    const base = { verifiedEnvironment: 'Production' as const, allowedEnvironment: 'Production' as const, type: 'Consumable', inAppOwnershipType: 'PURCHASED' };
    expect(appleConsumableTrust(base)).toEqual({ ok: true });
    expect(appleConsumableTrust({ ...base, verifiedEnvironment: 'Sandbox' })).toEqual({ ok: false, reason: 'environment_not_allowed' });
    expect(appleConsumableTrust({ ...base, signedEnvironment: 'Xcode' })).toEqual({ ok: false, reason: 'environment_not_allowed' });
    expect(appleConsumableTrust({ ...base, inAppOwnershipType: undefined })).toEqual({ ok: false, reason: 'invalid' });
  });
});
