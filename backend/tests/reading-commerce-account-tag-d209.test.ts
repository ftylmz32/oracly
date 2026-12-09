/**
 * D-209 — server-issued Android account tag for reading credits.
 * Fake store verifier and MemoryDocumentStore only. No store, no provider,
 * no production call. Not a device or store-payment pass.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { ConsumableVerifier, ConsumableVerifyResult } from '../src/reading/reading-commerce-verify.js';
import { interpretPlayConsumable } from '../src/reading/reading-consumable-play.js';
import { ReadingEntitlementLedger } from '../src/reading/reading-entitlement-ledger.js';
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
const URL_TAG = '/v1/reading-entitlements/account-tag';

const clock: ServerClock = { now: () => new Date(NOW) };

const admitting: ConsumableVerifier = {
  admitted: true,
  androidAdmitted: true,
  iosAdmitted: true,
  async verify(request) {
    if (!request.purchaseToken.startsWith('valid-')) return { ok: false, reason: 'unverified' };
    return { ok: true, transactionId: `tx-${request.purchaseToken}` };
  },
};

function config(enabled = true) {
  return testConfig({
    AI_JWT_SECRET: SECRET,
    AI_APP_CHECK_REQUIRED: 'true',
    AI_DAILY_SPEND_CAP_USD: '5',
    ...(enabled ? { ORACLY_READING_COMMERCE_ENABLED: 'true' } : {}),
  });
}

const openApps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => {
  const apps = openApps.splice(0, openApps.length);
  await Promise.allSettled(apps.map((app) => Promise.resolve().then(() => app.close())));
});

/** Fake Play: token prefix picks the store tag; consume calls are counted. */
function taggingVerifier() {
  const consumed: string[] = [];
  const verifier: ConsumableVerifier = {
    admitted: true,
    androidAdmitted: true,
    iosAdmitted: true,
    async verify(request) {
      const token = request.purchaseToken;
      if (token.startsWith('pending-')) return { ok: false, reason: 'pending' };
      if (token.startsWith('wrongproduct-')) return { ok: false, reason: 'product_mismatch' };
      if (!token.startsWith('valid-')) return { ok: false, reason: 'unverified' };
      const result: ConsumableVerifyResult = { ok: true, transactionId: `tx-${token}` };
      if (token.startsWith('valid-a-')) result.externalAccountId = androidAccountTag('user-a');
      if (token.startsWith('valid-b-')) result.externalAccountId = androidAccountTag('user-b');
      if (token.startsWith('valid-upper-a-')) result.externalAccountId = androidAccountTag('user-a')!.toUpperCase();
      return result;
    },
    async consume(request) {
      consumed.push(request.purchaseToken);
      return 'done';
    },
  };
  return { verifier, consumed };
}

async function harness(enabled = true, verifier: ConsumableVerifier = admitting) {
  const store = new MemoryDocumentStore();
  const app = await testApp(config(enabled), async () => {
    throw new Error('account tag must not call the provider');
  }, {
    appCheck: new StaticAppCheckVerifier('good-token'),
    readingClock: clock,
    gemStore: store,
    readingCommerceVerifier: verifier,
  });
  openApps.push(app);
  const headers = (sub = 'user-a') => ({
    ...authHeader(signHs256(SECRET, { sub })),
    ...appCheckHeader('good-token'),
  });
  return { app, store, headers, ledger: new ReadingEntitlementLedger(store) };
}

describe('D-209 reading credit account tag', () => {
  it('requires an authenticated uid', async () => {
    const { app } = await harness();
    const response = await app.inject({ method: 'GET', url: URL_TAG, headers: appCheckHeader('good-token') });
    expect(response.statusCode).toBe(401);
    expect(JSON.stringify(response.json())).not.toContain('androidTag');
  });

  it('issues the server tag for the token subject only', async () => {
    const { app, headers } = await harness();
    const response = await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-a') });
    expect(response.statusCode).toBe(200);
    const data = response.json().data;
    // D-211 — plus the D-186 server Apple UUID of the same identity.
    expect(data).toEqual({
      status: 'ready',
      androidTag: androidAccountTag('user-a'),
      appleAccountToken: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
    });
    expect(Object.keys(data).sort()).toEqual(['androidTag', 'appleAccountToken', 'status']);
    expect(data.androidTag).toMatch(/^[0-9a-f]{64}$/);
    expect(data.androidTag).not.toBe('user-a');
  });

  it('ignores uid in query and body', async () => {
    const { app, headers } = await harness();
    const viaQuery = await app.inject({
      method: 'GET',
      url: `${URL_TAG}?uid=user-b&subject=user-b&identityKey=user-b`,
      headers: headers('user-a'),
    });
    expect(viaQuery.json().data.androidTag).toBe(androidAccountTag('user-a'));
    expect(viaQuery.json().data.androidTag).not.toBe(androidAccountTag('user-b'));
    const viaBody = await app.inject({
      method: 'GET',
      url: URL_TAG,
      headers: { ...headers('user-a'), 'content-type': 'application/json' },
      payload: JSON.stringify({ uid: 'user-b' }),
    });
    expect(viaBody.json().data.androidTag).toBe(androidAccountTag('user-a'));
  });

  it('two accounts get different tags', async () => {
    const { app, headers } = await harness();
    const a = await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-a') });
    const b = await app.inject({ method: 'GET', url: URL_TAG, headers: headers('user-b') });
    expect(a.json().data.androidTag).not.toBe(b.json().data.androidTag);
    expect(b.json().data.androidTag).toBe(androidAccountTag('user-b'));
  });

  it('stays closed when reading commerce is off', async () => {
    const { app, headers } = await harness(false);
    const response = await app.inject({ method: 'GET', url: URL_TAG, headers: headers() });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ status: 'rejected', reason: 'commerce_closed' });
  });

  it('a tag alone grants nothing; D-211: its only write is the one-time Apple UUID document', async () => {
    const { app, store, headers, ledger } = await harness();
    const before = [...store.docs.keys()];
    await app.inject({ method: 'GET', url: URL_TAG, headers: headers() });
    // D-211 — the only possible write is the one-time D-186 Apple UUID
    // document (readingCreditAccountTags); no purchase, balance, lot, event,
    // review, or Android tag row.
    const added = [...store.docs.keys()].filter((key) => !before.includes(key));
    expect(added).toHaveLength(1);
    expect(added[0]!.startsWith('readingCreditAccountTags/')).toBe(true);
    const afterFirst = new Map(store.docs);
    await app.inject({ method: 'GET', url: URL_TAG, headers: headers() });
    expect(new Map(store.docs)).toEqual(afterFirst);
    const owner = identityKeyFromSubject('user-a');
    expect((await ledger.balance(owner)).coffee).toBe(0);
    expect((await ledger.balance(owner)).palm).toBe(0);
  });

  it('D-211: a new iOS purchase without a verified Apple token no longer grants', async () => {
    const { app, headers, ledger } = await harness();
    const response = await app.inject({
      method: 'POST',
      url: '/v1/reading-entitlements/verify',
      headers: headers(),
      payload: { platform: 'ios', productId: 'app.oracly.reading.palm', purchaseToken: 'valid-ios-1' },
    });
    expect(response.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    expect((await ledger.balance(identityKeyFromSubject('user-a'))).palm).toBe(0);
  });
});

describe('D-209 Android verify account tag (Premium rule)', () => {
  const verify = (sub: string, token: string, h: (s?: string) => Record<string, string>, app: Awaited<ReturnType<typeof harness>>['app']) =>
    app.inject({
      method: 'POST',
      url: '/v1/reading-entitlements/verify',
      headers: h(sub),
      payload: { platform: 'android', productId: 'app.oracly.reading.palm', purchaseToken: token },
    });

  it('matching tag and valid purchase grants and consumes', async () => {
    const fake = taggingVerifier();
    const { app, headers, ledger } = await harness(true, fake.verifier);
    const response = await verify('user-a', 'valid-a-1', headers, app);
    expect(response.json().data).toMatchObject({ granted: true, idempotent: false, consumeState: 'done' });
    expect((await ledger.balance(identityKeyFromSubject('user-a'))).palm).toBe(1);
    expect(fake.consumed).toEqual(['valid-a-1']);
    const upper = await verify('user-a', 'valid-upper-a-1', headers, app);
    expect(upper.json().data.granted).toBe(true);
  });

  it('a different tag is account_mismatch: no credit, no consume, no purchase record', async () => {
    const fake = taggingVerifier();
    const { app, store, headers, ledger } = await harness(true, fake.verifier);
    const before = [...store.docs.keys()];
    const response = await verify('user-a', 'valid-b-1', headers, app);
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    expect((await ledger.balance(identityKeyFromSubject('user-a'))).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
    // D-210 — the only new document is one manual-review record; no purchase,
    // balance, or lot record.
    const added = [...store.docs.keys()].filter((key) => !before.includes(key));
    expect(added).toHaveLength(1);
    expect(added[0]!.startsWith('readingEntitlementPurchaseReviews/')).toBe(true);
    // The rightful owner can still claim it afterwards.
    const owner = await verify('user-b', 'valid-b-1', headers, app);
    expect(owner.json().data.granted).toBe(true);
    expect(fake.consumed).toEqual(['valid-b-1']);
  });

  it('D-210: a missing tag on a new purchase is account_unverified (no credit, no consume)', async () => {
    const fake = taggingVerifier();
    const { app, headers, ledger } = await harness(true, fake.verifier);
    const response = await verify('user-a', 'valid-legacy-1', headers, app);
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    expect((await ledger.balance(identityKeyFromSubject('user-a'))).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
  });

  it('a matching tag is not proof: invalid store state still rejects', async () => {
    const fake = taggingVerifier();
    const { app, headers, ledger } = await harness(true, fake.verifier);
    for (const [token, reason] of [
      ['pending-a-1', 'pending'],
      ['wrongproduct-a-1', 'product_mismatch'],
      ['bad-a-1', 'unverified'],
    ] as const) {
      const response = await verify('user-a', token, headers, app);
      expect(response.json().data).toEqual({ granted: false, reason });
    }
    expect((await ledger.balance(identityKeyFromSubject('user-a'))).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
  });

  it('an unknown catalog product is still rejected before the store', async () => {
    const fake = taggingVerifier();
    const { app, headers } = await harness(true, fake.verifier);
    const response = await app.inject({
      method: 'POST',
      url: '/v1/reading-entitlements/verify',
      headers: headers('user-a'),
      payload: { platform: 'android', productId: 'app.oracly.unknown', purchaseToken: 'valid-a-9' },
    });
    expect(response.statusCode).toBe(400);
    expect(fake.consumed).toEqual([]);
  });

  it('iOS ignores the Android tag field', async () => {
    const fake = taggingVerifier();
    const { app, headers } = await harness(true, fake.verifier);
    const response = await app.inject({
      method: 'POST',
      url: '/v1/reading-entitlements/verify',
      headers: headers('user-a'),
      payload: { platform: 'ios', productId: 'app.oracly.reading.palm', purchaseToken: 'valid-b-ios' },
    });
    // The Android tag (user-b's) does not produce a mismatch on iOS; D-211:
    // with no verified Apple token the new purchase is account_unverified.
    expect(response.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    expect(fake.consumed).toEqual([]);
  });

  it('Play parse carries obfuscatedExternalAccountId only when present', () => {
    const tag = androidAccountTag('user-a')!;
    const withTag = interpretPlayConsumable(
      { productId: 'p', purchaseState: 0, orderId: 'GPA.1', obfuscatedExternalAccountId: tag },
      'p',
    );
    expect(withTag).toMatchObject({ ok: true, externalAccountId: tag });
    const without = interpretPlayConsumable({ productId: 'p', purchaseState: 0, orderId: 'GPA.2' }, 'p');
    expect(without.ok).toBe(true);
    expect('externalAccountId' in without).toBe(false);
  });
});
