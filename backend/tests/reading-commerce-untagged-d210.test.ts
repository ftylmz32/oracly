/**
 * D-210 — Android reading-credit purchases need the verified account tag.
 * Fake store verifier and MemoryDocumentStore only. No Play, no App Store,
 * no Firestore, no production call. Not a device or store-payment pass.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { sweepOwnerCommerceRecords, type CommerceSweepStore } from '../src/account/owner-commerce-sweep.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { ConsumableVerifier, ConsumableVerifyResult } from '../src/reading/reading-commerce-verify.js';
import { purchaseTokenId, readingDocId } from '../src/reading/reading-entitlement-ids.js';
import { ReadingEntitlementLedger } from '../src/reading/reading-entitlement-ledger.js';
import {
  PURCHASE_REVIEWS,
  purchaseReviewId,
} from '../src/reading/reading-entitlement-purchase.js';
import type { ServerClock } from '../src/reading/clock.js';
import {
  StaticAppCheckVerifier,
  appCheckHeader,
  authHeader,
  signHs256,
  testApp,
  testConfig,
} from './helpers.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-221 Z2 — the owner-commerce sweep takes the review identity doc id from a port bound by the
// composition root (unbound → ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds
// or asserts reviewer documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const SECRET = 'unit-test-jwt-secret';
const NOW = Date.parse('2026-12-06T12:00:00.000Z');
const URL_VERIFY = '/v1/reading-entitlements/verify';
const PALM = 'app.oracly.reading.palm';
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

/** Fake Play order id; like a real one it does not contain the purchase token. */
function orderId(token: string): string {
  return `GPA.${readingDocId(`order\0${token}`).slice(0, 16)}`;
}

/**
 * Fake Play. `valid-a-*` / `valid-b-*` carry user-a / user-b's tag,
 * `valid-none-*` carries no tag. Consume is the only ACK path for a Play
 * consumable; every call is counted.
 */
function fakePlay() {
  const consumed: string[] = [];
  const verifier: ConsumableVerifier = {
    admitted: true,
    androidAdmitted: true,
    iosAdmitted: true,
    async verify(request) {
      const token = request.purchaseToken;
      if (!token.startsWith('valid-')) return { ok: false, reason: 'unverified' };
      const result: ConsumableVerifyResult = { ok: true, transactionId: orderId(token) };
      if (token.startsWith('valid-a-')) result.externalAccountId = androidAccountTag('user-a');
      if (token.startsWith('valid-b-')) result.externalAccountId = androidAccountTag('user-b');
      return result;
    },
    async consume(request) {
      consumed.push(request.purchaseToken);
      return 'done';
    },
  };
  return { verifier, consumed };
}

async function harness() {
  const store = new MemoryDocumentStore();
  const fake = fakePlay();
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
  const verify = (sub: string, token: string, platform: 'android' | 'ios' = 'android') => app.inject({
    method: 'POST',
    url: URL_VERIFY,
    headers: headers(sub),
    payload: { platform, productId: PALM, purchaseToken: token },
  });
  return {
    app,
    store,
    fake,
    verify,
    appId: cfg.playPackageName.trim(),
    ledger: new ReadingEntitlementLedger(store),
  };
}

function keysOf(store: MemoryDocumentStore, collection: string): string[] {
  return [...store.docs.keys()].filter((key) => key.startsWith(`${collection}/`));
}

function reviews(store: MemoryDocumentStore) {
  return keysOf(store, PURCHASE_REVIEWS).map((key) => store.docs.get(key)!);
}

describe('D-210 new untagged Android purchase', () => {
  it('is account_unverified: credit 0, consume/ACK 0, no purchase record, one review record', async () => {
    const { store, fake, verify, ledger, appId } = await harness();
    const first = await verify('user-a', 'valid-none-1');
    expect(first.statusCode).toBe(200);
    expect(first.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    expect(await ledger.balance(ownerA)).toEqual({ coffee: 0, palm: 0, coffeePurchases: 0, palmPurchases: 0 });
    expect(fake.consumed).toEqual([]);
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
    expect(keysOf(store, 'readingEntitlementBalances')).toEqual([]);
    expect(keysOf(store, 'readingEntitlementLots')).toEqual([]);
    expect(keysOf(store, 'readingCommerceEvents')).toEqual([]);
    const saved = reviews(store);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toEqual({
      ownerUserId: ownerA,
      platform: 'android',
      appId,
      productId: PALM,
      tokenHash: purchaseTokenId('android', 'valid-none-1'),
      transactionId: orderId('valid-none-1'),
      reason: 'account_unverified',
      state: 'open',
      createdAtMs: NOW,
    });
    expect(keysOf(store, PURCHASE_REVIEWS)).toEqual([
      `${PURCHASE_REVIEWS}/${purchaseReviewId('android', 'valid-none-1')}`,
    ]);
    // No raw token anywhere in the record, the key, or the response.
    expect(JSON.stringify(saved)).not.toContain('valid-none-1');
    expect(JSON.stringify(saved)).not.toContain(androidAccountTag('user-a'));
    expect(keysOf(store, PURCHASE_REVIEWS)[0]).not.toContain('valid-none-1');
    expect(JSON.stringify(first.json())).not.toContain('valid-none-1');
  });

  it('a repeated call keeps exactly one review record and still grants nothing', async () => {
    const { store, fake, verify, ledger } = await harness();
    await verify('user-a', 'valid-none-2');
    const second = await verify('user-a', 'valid-none-2');
    const [third, fourth] = await Promise.all([
      verify('user-a', 'valid-none-2'),
      verify('user-a', 'valid-none-2'),
    ]);
    for (const response of [second, third, fourth]) {
      expect(response.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    }
    expect(reviews(store)).toHaveLength(1);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
  });

  it('is not bound to anyone: the tagged owner can still claim the same purchase', async () => {
    const { verify, ledger, fake } = await harness();
    // Same store purchase seen first without a tag (e.g. a client that did not send it).
    await verify('user-a', 'valid-none-3');
    // A later verify of a tagged purchase for user-a grants normally.
    const tagged = await verify('user-a', 'valid-a-3');
    expect(tagged.json().data).toMatchObject({ granted: true, idempotent: false, consumeState: 'done' });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(fake.consumed).toEqual(['valid-a-3']);
  });
});

describe('D-210 old untagged purchase already held by this account', () => {
  it('replays the existing right: no second credit, no review record', async () => {
    const { store, fake, verify, ledger, appId } = await harness();
    // An earlier grant (before D-210) for user-a with no tag.
    await ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'android', appId, productId: PALM,
      purchaseToken: 'valid-none-old', transactionId: orderId('valid-none-old'), atMs: NOW - 1000,
    });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    const replay = await verify('user-a', 'valid-none-old');
    expect(replay.json().data).toMatchObject({
      granted: true,
      idempotent: true,
      balance: { palm: 1, palmPurchases: 1 },
      consumeState: 'done',
    });
    const again = await verify('user-a', 'valid-none-old');
    expect(again.json().data).toMatchObject({ granted: true, idempotent: true });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(fake.consumed).toEqual(['valid-none-old', 'valid-none-old']);
    expect(reviews(store)).toHaveLength(0);
  });

  it('replays an old token-only record (pre-identity format) without a second credit', async () => {
    const { store, verify, ledger } = await harness();
    await store.runTransaction(async (tx) => {
      tx.set(store.collection('readingEntitlementPurchases').doc(purchaseTokenId('android', 'valid-none-legacy')), {
        ownerUserId: ownerA,
        productId: PALM,
        feature: 'palm',
        units: 1,
        transactionId: orderId('valid-none-legacy'),
        refunded: false,
      });
      tx.set(store.collection('readingEntitlementBalances').doc(readingDocId(ownerA)), {
        coffee: 0, palm: 1, coffeePurchases: 0, palmPurchases: 1,
      });
    });
    const replay = await verify('user-a', 'valid-none-legacy');
    expect(replay.json().data).toMatchObject({ granted: true, idempotent: true });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(reviews(store)).toHaveLength(0);
  });

  it('another account presenting the same untagged token gets no right', async () => {
    const { store, fake, verify, ledger, appId } = await harness();
    await ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'android', appId, productId: PALM,
      purchaseToken: 'valid-none-held', transactionId: orderId('valid-none-held'), atMs: NOW - 1000,
    });
    const before = new Map(store.docs);
    const other = await verify('user-b', 'valid-none-held');
    expect(other.json().data).toEqual({ granted: false, reason: 'purchase_bound_to_other_account' });
    expect((await ledger.balance(ownerB)).palm).toBe(0);
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(fake.consumed).toEqual([]);
    // Nothing of user-a's record changed, nothing was moved or deleted.
    expect(new Map(store.docs)).toEqual(before);
  });
});

describe('D-210 account mismatch keeps the payment record', () => {
  it('rejects, deletes nothing, writes one review record', async () => {
    const { store, fake, verify, ledger } = await harness();
    const owned = await verify('user-b', 'valid-b-7');
    expect(owned.json().data.granted).toBe(true);
    const purchasesBefore = keysOf(store, 'readingEntitlementPurchases').map((key) => [key, store.docs.get(key)]);
    expect(purchasesBefore.length).toBeGreaterThan(0);
    const mismatch = await verify('user-a', 'valid-b-7');
    expect(mismatch.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    const repeat = await verify('user-a', 'valid-b-7');
    expect(repeat.json().data).toEqual({ granted: false, reason: 'account_mismatch' });
    // Payment record untouched; rightful owner's credit untouched.
    expect(keysOf(store, 'readingEntitlementPurchases').map((key) => [key, store.docs.get(key)])).toEqual(purchasesBefore);
    expect((await ledger.balance(ownerB)).palm).toBe(1);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(fake.consumed).toEqual(['valid-b-7']);
    const saved = reviews(store);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ ownerUserId: ownerA, reason: 'account_mismatch', state: 'open' });
  });

  it('a mismatch before any grant also leaves the purchase claimable by its owner', async () => {
    const { store, verify, ledger } = await harness();
    await verify('user-a', 'valid-b-8');
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
    const owner = await verify('user-b', 'valid-b-8');
    expect(owner.json().data).toMatchObject({ granted: true, idempotent: false });
    expect((await ledger.balance(ownerB)).palm).toBe(1);
  });
});

async function setBarrier(store: MemoryDocumentStore, owner: string) {
  await store.runTransaction(async (tx) => {
    tx.set(store.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(owner)), {
      status: 'deleting',
    });
  });
}

describe('D-210 F-1 deletion barrier inside the purchase transaction', () => {
  it('a tagged new purchase for a deleting account writes nothing, credit 0, consume 0', async () => {
    const { store, fake, verify, ledger } = await harness();
    await setBarrier(store, ownerA);
    const before = new Map(store.docs);
    const response = await verify('user-a', 'valid-a-barrier');
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toEqual({ granted: false, reason: 'account_unavailable' });
    expect(new Map(store.docs)).toEqual(before);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
  });

  it('an untagged replay of an old right for a deleting account writes nothing, consume 0', async () => {
    const { store, fake, verify, ledger, appId } = await harness();
    await ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'android', appId, productId: PALM,
      purchaseToken: 'valid-none-barrier', transactionId: orderId('valid-none-barrier'), atMs: NOW - 1000,
    });
    await setBarrier(store, ownerA);
    const before = new Map(store.docs);
    const response = await verify('user-a', 'valid-none-barrier');
    expect(response.json().data).toEqual({ granted: false, reason: 'account_unavailable' });
    expect(new Map(store.docs)).toEqual(before);
    expect(fake.consumed).toEqual([]);
  });

  it('the ledger itself refuses for a deleting owner, grant and replay alike', async () => {
    const { store, ledger, appId } = await harness();
    await setBarrier(store, ownerA);
    const before = new Map(store.docs);
    await expect(ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'android', appId, productId: PALM,
      purchaseToken: 'valid-a-direct', transactionId: orderId('valid-a-direct'), atMs: NOW,
    })).rejects.toMatchObject({ name: 'AccountDeletedError' });
    expect(new Map(store.docs)).toEqual(before);
  });

  it('without a barrier the flow is unchanged; another account\'s barrier does not block', async () => {
    const { store, fake, verify, ledger } = await harness();
    await setBarrier(store, ownerB);
    const response = await verify('user-a', 'valid-a-nobarrier');
    expect(response.json().data).toMatchObject({ granted: true, idempotent: false, consumeState: 'done' });
    const replay = await verify('user-a', 'valid-a-nobarrier');
    expect(replay.json().data).toMatchObject({ granted: true, idempotent: true });
    expect((await ledger.balance(ownerA)).palm).toBe(1);
    expect(fake.consumed).toEqual(['valid-a-nobarrier', 'valid-a-nobarrier']);
  });
});

describe('D-210 deletion barrier', () => {
  it('a deleted / deleting account gets no review record and no right', async () => {
    const { store, fake, verify, ledger } = await harness();
    await store.runTransaction(async (tx) => {
      tx.set(store.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(ownerA)), {
        status: 'deleting',
      });
    });
    const before = new Map(store.docs);
    const untagged = await verify('user-a', 'valid-none-del');
    // F-1: the purchase transaction reads the barrier first.
    expect(untagged.json().data).toEqual({ granted: false, reason: 'account_unavailable' });
    const mismatch = await verify('user-a', 'valid-b-del');
    // P2 #5: a deleted account is told account_unavailable, not a mismatch.
    expect(mismatch.json().data).toEqual({ granted: false, reason: 'account_unavailable' });
    expect(reviews(store)).toHaveLength(0);
    expect(new Map(store.docs)).toEqual(before);
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
  });
});

/** MemoryDocumentStore plus the exact-owner `where` query the sweep uses. */
function sweepStore(store: MemoryDocumentStore): CommerceSweepStore {
  return {
    collection: (name: string) => ({
      doc: (id: string) => store.collection(name).doc(id),
      where: (field: string, _op: '==', value: unknown) => ({
        get: async () => ({
          docs: [...store.docs.entries()]
            .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
            .map(([path, data]) => ({ ref: { path }, data: () => ({ ...data }) })),
        }),
      }),
    }),
    runTransaction: (fn) => store.runTransaction(fn),
  } as CommerceSweepStore;
}

describe('D-210 account deletion handles review records like purchase records', () => {
  it('drops the owner (anonymized, not deleted), keeps the rest, never touches another account', async () => {
    const { store, verify } = await harness();
    await verify('user-a', 'valid-none-sweep');
    await verify('user-b', 'valid-a-sweep'); // user-b's own mismatch review
    const keyA = `${PURCHASE_REVIEWS}/${purchaseReviewId('android', 'valid-none-sweep')}`;
    const keyB = `${PURCHASE_REVIEWS}/${purchaseReviewId('android', 'valid-a-sweep')}`;
    const beforeA = { ...store.docs.get(keyA)! };
    const beforeB = { ...store.docs.get(keyB)! };
    expect(beforeA.ownerUserId).toBe(ownerA);
    expect(beforeB.ownerUserId).toBe(ownerB);

    const swept = await sweepOwnerCommerceRecords(sweepStore(store), ownerA, () => NOW + 5);
    expect(swept.anonymizedRecords).toBe(1);
    const afterA = store.docs.get(keyA)!;
    expect(afterA).toEqual({
      ...beforeA,
      ownerUserId: null,
      previousOwnerHash: createHash('sha256').update(ownerA).digest('hex'),
      ownerRemovedAtMs: NOW + 5,
    });
    expect(JSON.stringify(afterA)).not.toContain(ownerA);
    expect(store.docs.get(keyB)).toEqual(beforeB);

    // Idempotent: a retried sweep finds nothing more of this owner.
    const again = await sweepOwnerCommerceRecords(sweepStore(store), ownerA, () => NOW + 6);
    expect(again.anonymizedRecords).toBe(0);
    expect(store.docs.get(keyA)).toEqual(afterA);
  });

  it('uses the same anonymization fields as the reading purchase records', async () => {
    const { store, verify, ledger, appId } = await harness();
    await ledger.grantPurchase({
      ownerUserId: ownerA, platform: 'android', appId, productId: PALM,
      purchaseToken: 'valid-none-both', transactionId: orderId('valid-none-both'), atMs: NOW - 1,
    });
    await verify('user-a', 'valid-none-review');
    await sweepOwnerCommerceRecords(sweepStore(store), ownerA, () => NOW + 7);
    const purchase = store.docs.get(
      `readingEntitlementPurchases/${purchaseTokenId('android', 'valid-none-both')}`,
    )!;
    const review = store.docs.get(`${PURCHASE_REVIEWS}/${purchaseReviewId('android', 'valid-none-review')}`)!;
    for (const field of ['ownerUserId', 'previousOwnerHash', 'ownerRemovedAtMs'] as const) {
      expect(review[field]).toEqual(purchase[field]);
    }
    expect(review.ownerUserId).toBeNull();
  });
});

describe('D-211 iOS follows the same untagged rule', () => {
  it('a new iOS purchase without a verified Apple token is account_unverified (credit 0, one review)', async () => {
    const { store, fake, verify, ledger } = await harness();
    const response = await verify('user-a', 'valid-none-ios', 'ios');
    expect(response.json().data).toEqual({ granted: false, reason: 'account_unverified' });
    expect((await ledger.balance(ownerA)).palm).toBe(0);
    expect(fake.consumed).toEqual([]);
    expect(keysOf(store, 'readingEntitlementPurchases')).toEqual([]);
    expect(reviews(store)).toHaveLength(1);
    expect(reviews(store)[0]).toMatchObject({ ownerUserId: ownerA, platform: 'ios', reason: 'account_unverified' });
  });
});
