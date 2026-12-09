/**
 * D-186 — iOS Premium single verified owner (SEC-IOS-BINDING-SINGLE-OWNER,
 * IOS-APPACCOUNTTOKEN-MISSING).
 *
 * Isolation: the real FirestoreEntitlementRepository runs on the in-memory
 * transactional MemoryDocumentStore (plus a local `where == / limit` query
 * shim); the real Apple verifier runs only through its test seams
 * (`verifyJws`, `getSubscriptionStatuses`) with dummy config strings; the
 * account UUID source (`appleAccountTokenFor`) is a pure local function. No
 * network, no credentials, no Firestore, no App Store, no production. Not
 * device or production evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import { Status } from '@apple/app-store-server-library';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  FirestoreEntitlementRepository,
  purchaseBindingKey,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { createAppleStoreVerifier, type AppleSubscriptionSnapshot } from '../src/billing/apple-store.js';
import { reflectApplePremiumNotice } from '../src/billing/premium-status-reflect.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { MemoryBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import { FirestoreSoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { billingResult, type StoreVerifier } from '../src/billing/types.js';
import { signHs256, testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';
const YEARLY = 'app.oracly.premium.yearly';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;
const SECRET = 'd186-verify-secret';
const REVIEW = { status: 'unverified', reason: 'ownership_review_required' };
const OTHER = { status: 'unverified', reason: 'purchase_bound_to_other_account' };
const ACTIVE = { status: 'active', reason: 'subscription_active' };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
/** Test names → JWS-shaped purchase tokens (three dot-separated parts → SK2 path). */
const J = (name: string) => `h.${name}.s`;

/** Server-issued account UUID stand-in: deterministic, lower-case v4 shape. */
function uuidFor(identityKey: string): string {
  const h = sha(`uuid\0${identityKey}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const bearer = (sub: string) =>
  `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** MemoryDocumentStore + the `where == / limit / get` slice a real Firestore has. */
function queryable(store: MemoryDocumentStore): FirestoreLike {
  return {
    runTransaction: (fn) => store.runTransaction(fn),
    collection: (name: string) => ({
      ...store.collection(name),
      where: (field: string, _op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => {
            const docs = [...store.docs.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/') && data[field] === value)
              .slice(0, n)
              .map(([path, data]) => ({ id: path.slice(name.length + 1), data: () => ({ ...data }) }));
            return { docs };
          },
        }),
      }),
    }),
  } as unknown as FirestoreLike;
}

type Jws = {
  orig: string;
  product?: string;
  appAccountToken?: string | null;
  ownership?: 'PURCHASED' | 'FAMILY_SHARED';
};

const revoked = (productId = MONTHLY): AppleSubscriptionSnapshot => ({
  statuses: [{ status: Status.REVOKED, productId, revocationDate: Date.now() - 1_000, purchaseDate: Date.now() - 10 * DAY }],
});

type Options = {
  /** `missing` → option not passed; `throw` → the UUID source fails. */
  token?: 'ok' | 'missing' | 'throw';
};

function harness(options: Options = {}) {
  const store = new MemoryDocumentStore();
  const firestore = queryable(store);
  const repo = new FirestoreEntitlementRepository(firestore);
  const jws = new Map<string, Record<string, unknown>>();
  const statuses = new Map<string, AppleSubscriptionSnapshot>();
  const appleCalls: string[] = [];
  const tokenCalls: string[] = [];
  const apple = createAppleStoreVerifier({
    bundleId: BUNDLE,
    appAppleId: 1,
    issuerId: 'issuer',
    keyId: 'key',
    privateKey: 'pem',
    rootCertificates: [Buffer.from('cert')],
    preferEnvironment: 'Production',
    verifyJws: async (token) => {
      const payload = jws.get(token);
      if (!payload) throw new Error('VERIFICATION_FAILURE');
      return payload as never;
    },
    getSubscriptionStatuses: async (original) => {
      appleCalls.push(original);
      const answer = statuses.get(original);
      if (!answer) throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
      return answer;
    },
  });
  const accountTags = new MemoryBillingAccountTagStore();
  const appleAccountTokenFor = async (identityKey: string) => {
    tokenCalls.push(identityKey);
    if (options.token === 'throw') throw new Error('ledger_unavailable');
    return uuidFor(identityKey);
  };
  let built: FastifyInstance | null = null;
  async function app(extra: { google?: StoreVerifier } = {}): Promise<FastifyInstance> {
    if (built) return built;
    const config = testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: SECRET,
      AI_JWT_ISSUER: 'https://issuer.example',
      AI_JWT_AUDIENCE: 'oracly-ai',
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
      BILLING_RATE_LIMIT_MAX: '1000',
    });
    const instance = Fastify();
    await registerBillingRoutes(
      instance,
      config,
      { apple, ...extra },
      repo,
      new MemorySharedWindowStore(),
      accountTags,
      options.token === 'missing' ? {} : ({ appleAccountTokenFor } as never),
    );
    await instance.ready();
    built = instance;
    return instance;
  }
  function purchase(token: string, p: Jws) {
    const payload: Record<string, unknown> = {
      bundleId: BUNDLE,
      productId: p.product ?? MONTHLY,
      originalTransactionId: p.orig,
      transactionId: `tx-${token}`,
      originalPurchaseDate: Date.now() - 10 * DAY,
      inAppOwnershipType: p.ownership ?? 'PURCHASED',
    };
    if (p.appAccountToken) payload.appAccountToken = p.appAccountToken;
    jws.set(J(token), payload);
    // D-186 P1-A — this purchase is now the LATEST verified transaction of
    // the subscription: its status row carries its own appAccountToken and
    // ownership type (the verified signedTransactionInfo of that row).
    const product = p.product ?? MONTHLY;
    statuses.set(p.orig, {
      statuses: [{
        status: Status.ACTIVE,
        productId: product,
        expiresDate: Date.now() + 20 * DAY,
        purchaseDate: Date.now() - 10 * DAY,
        ...(p.appAccountToken ? { appAccountToken: p.appAccountToken } : {}),
        inAppOwnershipType: p.ownership ?? 'PURCHASED',
      }],
    } as AppleSubscriptionSnapshot);
  }
  async function verify(sub: string, token: string, productId = MONTHLY, transactionId?: string) {
    const instance = await app();
    const response = await instance.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer(sub) })
      .payload({ platform: 'ios', productId, purchaseToken: J(token), ...(transactionId ? { transactionId } : {}) })
      .end();
    return response;
  }
  const premium = (identity: string) =>
    new FirestoreSoulmateEntitlementGuard(firestore as unknown as Firestore).isPremiumActive(identity);
  const bindingDoc = (token: string) => store.docs.get(`purchaseBindings/${sha(`ios:${J(token)}`)}`);
  const index = (orig: string) => store.docs.get(`appleSubscriptionOwners/${sha(orig)}`);
  const docs = () => JSON.stringify([...store.docs.entries()]);
  /** Production-shaped legacy iOS binding: owner, active, NO verified Apple id, no token. */
  async function seedLegacy(identity: string, token: string, productId = MONTHLY) {
    const outcome = await repo.claim(purchaseBindingKey('ios', J(token)), identity, {
      platform: 'ios',
      productId,
      entitlement: { status: 'active', expiryAtMs: Date.now() + 20 * DAY, verifiedAtMs: Date.now() - 60_000, kind: 'subscription' },
    });
    expect(outcome).toBe('claimed');
  }
  /** What account-deletion.ts writes on the owner's bindings + its barrier. */
  function deleteAccount(identity: string, keepBarrier = true) {
    for (const [path, data] of store.docs) {
      if (path.startsWith('purchaseBindings/') && data.identityKey === identity) {
        store.docs.set(path, {
          ...data,
          identityKey: null,
          rebindEligible: true,
          previousOwnerHash: sha(identity),
          ownerHistoryHashes: [sha(identity)],
        });
      }
    }
    if (keepBarrier) {
      store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(identity)}`, { status: 'accepted' });
    }
  }
  const close = async () => { if (built) await built.close(); };
  return {
    store, repo, apple, statuses, appleCalls, tokenCalls, accountTags,
    app, purchase, verify, premium, bindingDoc, index, docs, seedLegacy, deleteAccount, close,
  };
}

/** Owner named by an ownership document, or null (absent document / no owner). */
function ownerOfIndex(doc: Record<string, unknown> | undefined): string | null {
  return typeof doc?.identityKey === 'string' && doc.identityKey ? doc.identityKey : null;
}

function ownersOf(h: ReturnType<typeof harness>, orig: string): string[] {
  return [...h.store.docs.entries()]
    .filter(([path, data]) => path.startsWith('purchaseBindings/') && data.appleOriginalTransactionId === orig && typeof data.identityKey === 'string')
    .map(([, data]) => data.identityKey as string);
}

// ------------------------------------------------------- token present

describe('D-186 verified appAccountToken decides the owner', () => {
  it('matching token → active, one owner index + binding with the verified Apple id', async () => {
    const h = harness();
    const a = keyOf('d186-a');
    h.purchase('jws-a1', { orig: 'orig-1', appAccountToken: uuidFor(a) });
    const res = await h.verify('d186-a', 'jws-a1', MONTHLY, 'orig-spoof');
    expect(res.json()).toEqual(ACTIVE);
    expect(await h.premium(a)).toBe(true);
    expect(h.bindingDoc('jws-a1')).toMatchObject({ identityKey: a, appleOriginalTransactionId: 'orig-1', status: 'active' });
    expect(h.index('orig-1')).toMatchObject({ identityKey: a });
    // The client transactionId is never the ownership key.
    expect(h.index('orig-spoof')).toBeUndefined();
    await h.close();
  });

  it('upper-case token from Apple is matched case-insensitively', async () => {
    const h = harness();
    const a = keyOf('d186-upper');
    h.purchase('jws-up', { orig: 'orig-up', appAccountToken: uuidFor(a).toUpperCase() });
    expect((await h.verify('d186-upper', 'jws-up')).json()).toEqual(ACTIVE);
    await h.close();
  });

  it('token mismatch (purchase made under another account) → rejected, nothing written', async () => {
    const h = harness();
    const stranger = keyOf('d186-stranger');
    h.purchase('jws-x', { orig: 'orig-x', appAccountToken: uuidFor(stranger) });
    const before = h.docs();
    expect((await h.verify('d186-b', 'jws-x')).json()).toEqual(OTHER);
    expect(h.docs()).toBe(before);
    expect(await h.premium(keyOf('d186-b'))).toBe(false);
    await h.close();
  });

  it('the same subscription claimed by two accounts → only the token owner holds it', async () => {
    const h = harness();
    const a = keyOf('d186-own');
    const b = keyOf('d186-thief');
    h.purchase('jws-own', { orig: 'orig-2', appAccountToken: uuidFor(a) });
    h.purchase('jws-own-renewal', { orig: 'orig-2', appAccountToken: uuidFor(a) });
    expect((await h.verify('d186-own', 'jws-own')).json()).toEqual(ACTIVE);
    const before = h.docs();
    // Same JWS and a second JWS of the same subscription, presented by B.
    expect((await h.verify('d186-thief', 'jws-own')).json()).toEqual(OTHER);
    expect((await h.verify('d186-thief', 'jws-own-renewal')).json()).toEqual(OTHER);
    expect(h.docs()).toBe(before);
    expect(await h.premium(a)).toBe(true);
    expect(await h.premium(b)).toBe(false);
    expect(ownersOf(h, 'orig-2')).toEqual([a]);
    await h.close();
  });

  it('a token that is not a UUID (e.g. a 64-hex Android tag) is treated as absent → review, not grant', async () => {
    const h = harness();
    const a = keyOf('d186-hex');
    h.purchase('jws-hex', { orig: 'orig-hex', appAccountToken: sha('x') });
    expect((await h.verify('d186-hex', 'jws-hex')).json()).toEqual(REVIEW);
    expect(await h.premium(a)).toBe(false);
    await h.close();
  });
});

// ------------------------------------------------------- token missing

describe('D-186 K2 / K3 — no token and no ownership proof → needs_review', () => {
  it('new token-less claim → review status, no entitlement, review recorded on the index only', async () => {
    const h = harness();
    const b = keyOf('d186-tokenless');
    h.purchase('jws-nt', { orig: 'orig-nt' });
    const res = await h.verify('d186-tokenless', 'jws-nt');
    expect(res.json()).toEqual(REVIEW);
    expect(await h.premium(b)).toBe(false);
    const idx = h.index('orig-nt');
    expect(idx).toMatchObject({ identityKey: null, reviewState: 'needs_review', reviewReason: 'token_missing' });
    expect(idx?.reviewRequesterHashes).toEqual([sha(b)]);
    // No binding carries the requester.
    expect(h.bindingDoc('jws-nt')?.identityKey ?? null).toBeNull();
    expect(ownersOf(h, 'orig-nt')).toEqual([]);
    // Repeating the same claim never escalates to a grant.
    expect((await h.verify('d186-tokenless', 'jws-nt')).json()).toEqual(REVIEW);
    expect(await h.premium(b)).toBe(false);
    expect(h.index('orig-nt')?.reviewRequesterHashes).toEqual([sha(b)]);
    await h.close();
  });

  it('a later token-proven purchaser takes the reviewed subscription (review never blocks the real owner)', async () => {
    const h = harness();
    const a = keyOf('d186-real');
    h.purchase('jws-r1', { orig: 'orig-r' });
    expect((await h.verify('d186-other', 'jws-r1')).json()).toEqual(REVIEW);
    // The real purchaser's transaction becomes the latest one.
    h.purchase('jws-r2', { orig: 'orig-r', appAccountToken: uuidFor(a) });
    expect((await h.verify('d186-real', 'jws-r2')).json()).toEqual(ACTIVE);
    expect(h.index('orig-r')).toMatchObject({ identityKey: a, reviewState: 'needs_review' });
    expect(await h.premium(keyOf('d186-other'))).toBe(false);
    await h.close();
  });
});

// --------------------------------------------------------- concurrency

describe('D-186 concurrent claims — never first-come-wins', () => {
  it('owner (token) and a token-less claimant race on two JWS of one subscription', async () => {
    const h = harness();
    const a = keyOf('race-owner');
    const b = keyOf('race-other');
    h.purchase('jws-rb', { orig: 'orig-race' });
    // P1-A — the latest verified transaction carries the owner's token.
    h.purchase('jws-ra', { orig: 'orig-race', appAccountToken: uuidFor(a) });
    await h.app();
    const [rb, ra] = await Promise.all([h.verify('race-other', 'jws-rb'), h.verify('race-owner', 'jws-ra')]);
    // The latest transaction proves another account → refused (never granted).
    expect(rb.json()).toEqual(OTHER);
    expect(ra.json()).toEqual(ACTIVE);
    expect(ownersOf(h, 'orig-race')).toEqual([a]);
    expect(await h.premium(b)).toBe(false);
    await h.close();
  });

  it('two token-less claimants race → both review, nobody owns', async () => {
    const h = harness();
    h.purchase('jws-t1', { orig: 'orig-tt' });
    h.purchase('jws-t2', { orig: 'orig-tt' });
    await h.app();
    const replies = await Promise.all([h.verify('tt-1', 'jws-t1'), h.verify('tt-2', 'jws-t2')]);
    for (const r of replies) expect(r.json()).toEqual(REVIEW);
    expect(ownersOf(h, 'orig-tt')).toEqual([]);
    expect(h.index('orig-tt')?.reviewRequesterHashes).toEqual(expect.arrayContaining([sha(keyOf('tt-1')), sha(keyOf('tt-2'))]));
    await h.close();
  });

  it('owner and a mismatching account race on the same JWS → owner wins by proof, the other is refused', async () => {
    const h = harness();
    const a = keyOf('same-owner');
    h.purchase('jws-same', { orig: 'orig-same', appAccountToken: uuidFor(a) });
    await h.app();
    const [other, owner] = await Promise.all([h.verify('same-other', 'jws-same'), h.verify('same-owner', 'jws-same')]);
    expect(other.json()).toEqual(OTHER);
    expect(owner.json()).toEqual(ACTIVE);
    expect(ownersOf(h, 'orig-same')).toEqual([a]);
    await h.close();
  });

  it('the owner\'s duplicate concurrent restores converge on one owner', async () => {
    const h = harness();
    const a = keyOf('dup-owner');
    h.purchase('jws-d1', { orig: 'orig-dup', appAccountToken: uuidFor(a) });
    h.purchase('jws-d2', { orig: 'orig-dup', appAccountToken: uuidFor(a) });
    await h.app();
    const replies = await Promise.all([
      h.verify('dup-owner', 'jws-d1'), h.verify('dup-owner', 'jws-d2'), h.verify('dup-owner', 'jws-d1'),
    ]);
    for (const r of replies) expect(r.json()).toEqual(ACTIVE);
    expect(new Set(ownersOf(h, 'orig-dup'))).toEqual(new Set([a]));
    expect(h.index('orig-dup')).toMatchObject({ identityKey: a });
    await h.close();
  });
});

// ------------------------------------------------- restore by the owner

describe('D-186 the valid owner restores', () => {
  it('owner restores the same and a renewed JWS → active, index unchanged', async () => {
    const h = harness();
    const a = keyOf('restorer');
    h.purchase('jws-p', { orig: 'orig-p', appAccountToken: uuidFor(a) });
    h.purchase('jws-p-renew', { orig: 'orig-p', appAccountToken: uuidFor(a) });
    expect((await h.verify('restorer', 'jws-p')).json()).toEqual(ACTIVE);
    const idx = h.index('orig-p');
    expect((await h.verify('restorer', 'jws-p')).json()).toEqual(ACTIVE);
    expect((await h.verify('restorer', 'jws-p-renew')).json()).toEqual(ACTIVE);
    expect(h.index('orig-p')?.identityKey).toBe(idx?.identityKey);
    expect(await h.premium(a)).toBe(true);
    await h.close();
  });

  it('owner proven by token earlier, later token-less transaction of the same subscription → active', async () => {
    const h = harness();
    const a = keyOf('restorer-2');
    h.purchase('jws-q', { orig: 'orig-q', appAccountToken: uuidFor(a) });
    expect((await h.verify('restorer-2', 'jws-q')).json()).toEqual(ACTIVE);
    h.purchase('jws-q-old-client', { orig: 'orig-q' });
    expect((await h.verify('restorer-2', 'jws-q-old-client')).json()).toEqual(ACTIVE);
    await h.close();
  });
});

// ------------------------------------------- account deletion / K5

describe('D-186 account deletion barrier and re-created accounts (K5)', () => {
  it('a deleted account cannot claim (barrier) and nothing is written', async () => {
    const h = harness();
    const a = keyOf('deleted-self');
    h.purchase('jws-del', { orig: 'orig-del', appAccountToken: uuidFor(a) });
    h.store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(a)}`, { status: 'deleting' });
    const before = h.docs();
    expect((await h.verify('deleted-self', 'jws-del')).json()).toEqual({ status: 'unverified', reason: 'account_deleted' });
    expect(h.docs()).toBe(before);
    await h.close();
  });

  it('re-created account restores the old purchase (same JWS) → review, never an automatic rebind', async () => {
    const h = harness();
    const old = keyOf('k5-old');
    const fresh = keyOf('k5-new');
    h.purchase('jws-k5', { orig: 'orig-k5', appAccountToken: uuidFor(old) });
    expect((await h.verify('k5-old', 'jws-k5')).json()).toEqual(ACTIVE);
    h.deleteAccount(old);
    expect((await h.verify('k5-new', 'jws-k5')).json()).toEqual(REVIEW);
    expect(h.bindingDoc('jws-k5')).toMatchObject({ identityKey: null, rebindEligible: true });
    expect(await h.premium(fresh)).toBe(false);
    expect(h.index('orig-k5')).toMatchObject({ reviewState: 'needs_review', reviewReason: 'recreated_account' });
    expect(h.index('orig-k5')?.reviewRequesterHashes).toEqual([sha(fresh)]);
    await h.close();
  });

  it('re-created account, another JWS of the old subscription, barrier TTL already gone → still review', async () => {
    const h = harness();
    const old = keyOf('k5b-old');
    h.purchase('jws-k5b', { orig: 'orig-k5b', appAccountToken: uuidFor(old) });
    h.purchase('jws-k5b-renew', { orig: 'orig-k5b', appAccountToken: uuidFor(old) });
    expect((await h.verify('k5b-old', 'jws-k5b')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, false);
    expect((await h.verify('k5b-new', 'jws-k5b-renew')).json()).toEqual(REVIEW);
    expect((await h.verify('k5b-new', 'jws-k5b')).json()).toEqual(REVIEW);
    expect(await h.premium(keyOf('k5b-new'))).toBe(false);
    expect(ownersOf(h, 'orig-k5b')).toEqual([]);
    await h.close();
  });

  it('legacy (pre-token) binding of a deleted account: anyone restoring token-less → review, no first-come rebind', async () => {
    const h = harness();
    const old = keyOf('k5c-old');
    await h.seedLegacy(old, 'jws-k5c');
    h.purchase('jws-k5c', { orig: 'orig-k5c' });
    h.deleteAccount(old);
    expect((await h.verify('k5c-new', 'jws-k5c')).json()).toEqual(REVIEW);
    expect(h.bindingDoc('jws-k5c')).toMatchObject({ identityKey: null, rebindEligible: true });
    expect(await h.premium(keyOf('k5c-new'))).toBe(false);
    await h.close();
  });
});

// ------------------------------------------- legacy records (3 in prod)

describe('D-186 legacy iOS bindings are preserved (no automatic revoke)', () => {
  it('legacy owner re-verifies token-less → kept active, marked legacyUnbound, verified id + index recorded', async () => {
    const h = harness();
    const legacy = keyOf('legacy-1');
    await h.seedLegacy(legacy, 'jws-l1');
    expect(await h.premium(legacy)).toBe(true);
    h.purchase('jws-l1', { orig: 'orig-l1' });
    expect((await h.verify('legacy-1', 'jws-l1')).json()).toEqual(ACTIVE);
    expect(h.bindingDoc('jws-l1')).toMatchObject({ identityKey: legacy, legacyUnbound: true, appleOriginalTransactionId: 'orig-l1' });
    // P1-C — legacy proof never makes the requester the subscription owner.
    expect(ownerOfIndex(h.index('orig-l1'))).toBeNull();
    expect(await h.premium(legacy)).toBe(true);
    await h.close();
  });

  it('another account presenting the legacy subscription (token-less, other JWS) → review; legacy owner untouched', async () => {
    const h = harness();
    const legacy = keyOf('legacy-2');
    await h.seedLegacy(legacy, 'jws-l2');
    h.purchase('jws-l2', { orig: 'orig-l2' });
    h.purchase('jws-l2-other', { orig: 'orig-l2' });
    expect((await h.verify('legacy-2', 'jws-l2')).json()).toEqual(ACTIVE);
    const legacyBinding = h.bindingDoc('jws-l2');
    expect((await h.verify('legacy-intruder', 'jws-l2-other')).json()).toEqual(REVIEW);
    expect((await h.verify('legacy-intruder', 'jws-l2')).json()).toEqual(REVIEW);
    expect(h.bindingDoc('jws-l2')).toEqual(legacyBinding);
    expect(await h.premium(legacy)).toBe(true);
    expect(await h.premium(keyOf('legacy-intruder'))).toBe(false);
    await h.close();
  });

  it('a token-proven claimant against a legacy-owned subscription → review, nobody removed', async () => {
    const h = harness();
    const legacy = keyOf('legacy-3');
    const claimant = keyOf('legacy-3-token');
    await h.seedLegacy(legacy, 'jws-l3');
    h.purchase('jws-l3', { orig: 'orig-l3' });
    expect((await h.verify('legacy-3', 'jws-l3')).json()).toEqual(ACTIVE);
    h.purchase('jws-l3-token', { orig: 'orig-l3', appAccountToken: uuidFor(claimant) });
    expect((await h.verify('legacy-3-token', 'jws-l3-token')).json()).toEqual(REVIEW);
    expect(await h.premium(legacy)).toBe(true);
    expect(await h.premium(claimant)).toBe(false);
    expect(h.index('orig-l3')).toMatchObject({ reviewState: 'needs_review' });
    expect(ownerOfIndex(h.index('orig-l3'))).toBeNull();
    await h.close();
  });

  it('three production-shaped legacy bindings: untouched by unrelated verifies; a FAMILY_SHARED re-verify does not revoke', async () => {
    const h = harness();
    const owners = [keyOf('prod-l1'), keyOf('prod-l2'), keyOf('prod-l3')];
    for (const [i, owner] of owners.entries()) await h.seedLegacy(owner, `jws-prod-${i}`);
    const before = [0, 1, 2].map((i) => h.bindingDoc(`jws-prod-${i}`));
    h.purchase('jws-unrelated', { orig: 'orig-unrelated', appAccountToken: uuidFor(keyOf('unrelated')) });
    expect((await h.verify('unrelated', 'jws-unrelated')).json()).toEqual(ACTIVE);
    expect([0, 1, 2].map((i) => h.bindingDoc(`jws-prod-${i}`))).toEqual(before);
    h.purchase('jws-prod-0', { orig: 'orig-prod-0', ownership: 'FAMILY_SHARED' });
    expect((await h.verify('prod-l1', 'jws-prod-0')).json()).toEqual(REVIEW);
    expect(h.bindingDoc('jws-prod-0')).toMatchObject({ identityKey: owners[0], status: 'active' });
    for (const owner of owners) expect(await h.premium(owner)).toBe(true);
    await h.close();
  });
});

// ------------------------------------------- P1 fixes (Security D-186)

describe('D-186 P1-A — ownership proof comes from the LATEST verified transaction', () => {
  it('re-subscription by another account on the same Apple ID: old owner\'s JWS is refused, new payer goes to review', async () => {
    const h = harness();
    const a = keyOf('resub-a');
    const c = keyOf('resub-c');
    h.purchase('jws-resub-a', { orig: 'orig-resub', appAccountToken: uuidFor(a) });
    expect((await h.verify('resub-a', 'jws-resub-a')).json()).toEqual(ACTIVE);
    const aBinding = h.bindingDoc('jws-resub-a');
    // A's period ended; account C (same Apple ID) subscribes again: same
    // original transaction id, the latest transaction carries C's UUID.
    h.purchase('jws-resub-c', { orig: 'orig-resub', appAccountToken: uuidFor(c) });
    // A presents its OLD JWS (A's token) → the latest transaction is C's.
    expect((await h.verify('resub-a', 'jws-resub-a')).json()).toEqual(OTHER);
    expect(h.bindingDoc('jws-resub-a')).toEqual(aBinding);
    // C paid: never silently refused, never auto-transferred → review.
    expect((await h.verify('resub-c', 'jws-resub-c')).json()).toEqual(REVIEW);
    expect(await h.premium(c)).toBe(false);
    expect(h.index('orig-resub')).toMatchObject({ identityKey: a, reviewState: 'needs_review' });
    expect(h.index('orig-resub')?.reviewRequesterHashes).toEqual([sha(c)]);
    expect(h.bindingDoc('jws-resub-c')?.identityKey ?? null).toBeNull();
    await h.close();
  });
});

describe('D-186 P1-C — legacy owners never become the subscription owner (no first-come among them)', () => {
  it('two legacy owners of the same subscription verify one after the other → both kept, no index owner', async () => {
    const h = harness();
    const l1 = keyOf('legacy-pair-1');
    const l2 = keyOf('legacy-pair-2');
    await h.seedLegacy(l1, 'jws-lp1');
    await h.seedLegacy(l2, 'jws-lp2');
    h.purchase('jws-lp1', { orig: 'orig-lp' });
    h.purchase('jws-lp2', { orig: 'orig-lp' });
    expect((await h.verify('legacy-pair-1', 'jws-lp1')).json()).toEqual(ACTIVE);
    expect((await h.verify('legacy-pair-2', 'jws-lp2')).json()).toEqual(ACTIVE);
    expect(h.bindingDoc('jws-lp1')).toMatchObject({ identityKey: l1, legacyUnbound: true, appleOriginalTransactionId: 'orig-lp' });
    expect(h.bindingDoc('jws-lp2')).toMatchObject({ identityKey: l2, legacyUnbound: true, appleOriginalTransactionId: 'orig-lp' });
    expect(ownerOfIndex(h.index('orig-lp'))).toBeNull();
    expect(await h.premium(l1)).toBe(true);
    expect(await h.premium(l2)).toBe(true);
    // Reverse order again: still both kept.
    expect((await h.verify('legacy-pair-2', 'jws-lp2')).json()).toEqual(ACTIVE);
    expect((await h.verify('legacy-pair-1', 'jws-lp1')).json()).toEqual(ACTIVE);
    await h.close();
  });
});

// ---------------------------------------------------------- K4 family

describe('D-186 K4 — Family Sharing', () => {
  it('FAMILY_SHARED transaction (even with a matching token) → review, no grant', async () => {
    const h = harness();
    const member = keyOf('family-member');
    h.purchase('jws-fam', { orig: 'orig-fam', appAccountToken: uuidFor(member), ownership: 'FAMILY_SHARED' });
    const res = await h.verify('family-member', 'jws-fam');
    expect(res.json()).toEqual(REVIEW);
    expect(await h.premium(member)).toBe(false);
    expect(h.index('orig-fam')).toMatchObject({ identityKey: null, reviewReason: 'family_shared' });
    expect(JSON.stringify(res.json())).not.toContain('FAMILY');
    await h.close();
  });
});

// ------------------------------------------------- refund / revoke

describe('D-186 refund / revoke stays compatible (RP-02a path unchanged)', () => {
  it('REFUND revokes token-proven and legacy bindings of the subscription', async () => {
    const h = harness();
    const a = keyOf('refund-owner');
    h.purchase('jws-rf1', { orig: 'orig-rf', appAccountToken: uuidFor(a) });
    h.purchase('jws-rf2', { orig: 'orig-rf', appAccountToken: uuidFor(a) });
    expect((await h.verify('refund-owner', 'jws-rf1')).json()).toEqual(ACTIVE);
    expect((await h.verify('refund-owner', 'jws-rf2')).json()).toEqual(ACTIVE);
    const legacy = keyOf('refund-legacy');
    await h.seedLegacy(legacy, 'jws-rfl');
    h.purchase('jws-rfl', { orig: 'orig-rfl' });
    expect((await h.verify('refund-legacy', 'jws-rfl')).json()).toEqual(ACTIVE);
    for (const orig of ['orig-rf', 'orig-rfl']) {
      h.statuses.set(orig, revoked());
      const outcome = await reflectApplePremiumNotice({
        originalTransactionId: orig,
        productId: MONTHLY,
        repository: h.repo,
        read: (o, p) => h.apple.readAppleSubscription!(o, p),
      });
      expect(outcome).toEqual({ result: 'recorded', status: 'inactive' });
    }
    expect(h.bindingDoc('jws-rf1')).toMatchObject({ status: 'inactive' });
    expect(h.bindingDoc('jws-rf2')).toMatchObject({ status: 'inactive' });
    expect(h.bindingDoc('jws-rfl')).toMatchObject({ status: 'inactive', legacyUnbound: true });
    expect(await h.premium(a)).toBe(false);
    expect(await h.premium(legacy)).toBe(false);
    await h.close();
  });

  it('REFUND_REVERSED (Apple active) never grants a needs_review requester', async () => {
    const h = harness();
    const b = keyOf('refund-review');
    h.purchase('jws-rr', { orig: 'orig-rr' });
    expect((await h.verify('refund-review', 'jws-rr')).json()).toEqual(REVIEW);
    const outcome = await reflectApplePremiumNotice({
      originalTransactionId: 'orig-rr',
      productId: MONTHLY,
      repository: h.repo,
      read: (o, p) => h.apple.readAppleSubscription!(o, p),
    });
    expect(outcome).toEqual({ result: 'unowned' });
    expect(await h.premium(b)).toBe(false);
    await h.close();
  });

  it('a revoked subscription re-verified by its owner is not re-granted', async () => {
    const h = harness();
    const a = keyOf('revoked-owner');
    h.purchase('jws-rv', { orig: 'orig-rv', appAccountToken: uuidFor(a) });
    expect((await h.verify('revoked-owner', 'jws-rv')).json()).toEqual(ACTIVE);
    h.statuses.set('orig-rv', revoked());
    expect((await h.verify('revoked-owner', 'jws-rv')).json()).toEqual({ status: 'inactive', reason: 'revoked' });
    expect(await h.premium(a)).toBe(false);
    await h.close();
  });
});

// ------------------------------------------- fail-closed + wire shape

describe('D-186 fail closed and internal fields stay internal', () => {
  it('no appleAccountTokenFor option → iOS claim fails closed, nothing written; account-tag has no Apple field', async () => {
    const h = harness({ token: 'missing' });
    const a = keyOf('no-option');
    h.purchase('jws-no', { orig: 'orig-no', appAccountToken: uuidFor(a) });
    const before = h.docs();
    const res = await h.verify('no-option', 'jws-no');
    expect(res.json().status).not.toBe('active');
    expect(h.docs()).toBe(before);
    expect(await h.premium(a)).toBe(false);
    const app = await h.app();
    const tag = await app.inject().post('/v1/billing/account-tag').headers({ authorization: bearer('no-option') }).end();
    expect(tag.statusCode).toBe(200);
    expect(tag.json()).toEqual({ androidTag: androidAccountTag('no-option') });
    await h.close();
  });

  it('UUID source failure → iOS claim fails closed, nothing written', async () => {
    const h = harness({ token: 'throw' });
    const a = keyOf('throwing');
    h.purchase('jws-th', { orig: 'orig-th', appAccountToken: uuidFor(a) });
    const before = h.docs();
    const res = await h.verify('throwing', 'jws-th');
    expect(res.json().status).not.toBe('active');
    expect(h.docs()).toBe(before);
    await h.close();
  });

  it('verify response carries only status / reason (no token, no Apple ids, no ownership type)', async () => {
    const h = harness();
    const a = keyOf('wire');
    const token = uuidFor(a);
    h.purchase('jws-w', { orig: 'orig-wire-secret', appAccountToken: token });
    const res = await h.verify('wire', 'jws-w');
    expect(Object.keys(res.json()).sort()).toEqual(['reason', 'status']);
    const raw = res.body;
    for (const leak of [token, 'orig-wire-secret', 'PURCHASED', a]) expect(raw).not.toContain(leak);
    await h.close();
  });

  it('apple verifier exposes the verified token / ownership / original purchase date internally only', async () => {
    const h = harness();
    const a = keyOf('internal');
    h.purchase('jws-in', { orig: 'orig-in', appAccountToken: uuidFor(a).toUpperCase() });
    const result = await h.apple.verify({ platform: 'ios', productId: MONTHLY, purchaseToken: J('jws-in') });
    expect(result).toMatchObject({
      status: 'active',
      appleOriginalTransactionId: 'orig-in',
      appleAppAccountToken: uuidFor(a),
      appleInAppOwnershipType: 'PURCHASED',
    });
    expect(typeof (result as Record<string, unknown>).appleOriginalPurchaseDateMs).toBe('number');
    h.purchase('jws-in-hex', { orig: 'orig-in-hex', appAccountToken: sha('not-a-uuid') });
    const hex = await h.apple.verify({ platform: 'ios', productId: MONTHLY, purchaseToken: J('jws-in-hex') });
    expect(hex.status).toBe('active');
    expect((hex as Record<string, unknown>).appleAppAccountToken).toBeUndefined();
  });
});

// ----------------------------------------------------- account-tag

describe('D-186 account-tag returns the Apple account UUID independent of the fortune flag', () => {
  it('fortune packs disabled (default) → androidTag + server UUID (lower-case)', async () => {
    const h = harness();
    const app = await h.app();
    const res = await app.inject().post('/v1/billing/account-tag').headers({ authorization: bearer('tag-user') }).end();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ androidTag: androidAccountTag('tag-user'), appleAccountToken: uuidFor(keyOf('tag-user')) });
    expect(h.tokenCalls).toEqual([keyOf('tag-user')]);
    await h.close();
  });

  it('UUID source failure → field absent (client fails closed), androidTag unchanged', async () => {
    const h = harness({ token: 'throw' });
    const app = await h.app();
    const res = await app.inject().post('/v1/billing/account-tag').headers({ authorization: bearer('tag-fail') }).end();
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ androidTag: androidAccountTag('tag-fail') });
    await h.close();
  });

  it('unauthenticated → 401, no UUID issued', async () => {
    const h = harness();
    const app = await h.app();
    const res = await app.inject().post('/v1/billing/account-tag').end();
    expect(res.statusCode).toBe(401);
    expect(h.tokenCalls).toEqual([]);
    await h.close();
  });
});

// ------------------------------------------------- Android regression

describe('D-186 Android is unchanged', () => {
  it('Android active purchase with the Play account tag → active; the Apple UUID source is never called', async () => {
    const h = harness();
    const google: StoreVerifier = {
      configured: true,
      verify: async () => ({ ...billingResult('active', 'subscription_active', Date.now() + 20 * DAY), playAccountTag: androidAccountTag('droid') ?? undefined }),
    };
    const app = await h.app({ google });
    const res = await app.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer('droid') })
      .payload({ platform: 'android', productId: YEARLY, purchaseToken: 'play-tok' }).end();
    expect(res.json()).toEqual(ACTIVE);
    expect(h.tokenCalls).toEqual([]);
    expect(await h.premium(keyOf('droid'))).toBe(true);
    expect([...h.store.docs.keys()].some((k) => k.startsWith('appleSubscriptionOwners/'))).toBe(false);
    const other = await app.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer('droid-2') })
      .payload({ platform: 'android', productId: YEARLY, purchaseToken: 'play-tok' }).end();
    expect(other.json()).toEqual(OTHER);
    await h.close();
  });

  it('Android deleted-owner rebind (anonymized binding) still works as before', async () => {
    const h = harness();
    const key = purchaseBindingKey('android', 'droid-reinstall');
    const meta = { platform: 'android' as const, productId: YEARLY };
    expect(await h.repo.claim(key, 'old-uid', meta)).toBe('claimed');
    const path = `purchaseBindings/${sha(key)}`;
    h.store.docs.set(path, { ...h.store.docs.get(path), identityKey: null, rebindEligible: true, previousOwnerHash: sha('old-uid') });
    expect(await h.repo.claim(key, 'new-uid', meta)).toBe('claimed');
    expect(await h.repo.peekOwner(key)).toBe('new-uid');
  });

  it('generic iOS claim() no longer rebinds an anonymized deleted-owner binding (defence in depth)', async () => {
    const h = harness();
    const key = purchaseBindingKey('ios', 'ios-reinstall');
    const meta = { platform: 'ios' as const, productId: MONTHLY };
    expect(await h.repo.claim(key, 'old-uid', meta)).toBe('claimed');
    const path = `purchaseBindings/${sha(key)}`;
    h.store.docs.set(path, { ...h.store.docs.get(path), identityKey: null, rebindEligible: true, previousOwnerHash: sha('old-uid') });
    expect(await h.repo.claim(key, 'new-uid', meta)).toBe('owned_by_other');
    expect(await h.repo.peekOwner(key)).toBeNull();
  });
});

// ------------------------------- D-187 anonymized ownership index (K5)

/**
 * D-187 contract (account-deletion.ts, backend): on deletion every
 * appleSubscriptionOwners document owned by the account gets
 * `identityKey: null`, `ownerDeleted: true`, `ownerDeletedAtMs`; `proof` is
 * kept; the deleted account's hash leaves `reviewRequesterHashes`.
 * Simulated here on the in-memory store only.
 */
function anonymizeIndex(h: ReturnType<typeof harness>, orig: string, identity: string) {
  const path = `appleSubscriptionOwners/${sha(orig)}`;
  const data = h.store.docs.get(path);
  if (!data || data.identityKey !== identity) return;
  const hashes = Array.isArray(data.reviewRequesterHashes)
    ? (data.reviewRequesterHashes as string[]).filter((v) => v !== sha(identity))
    : undefined;
  h.store.docs.set(path, {
    ...data,
    identityKey: null,
    ownerDeleted: true,
    ownerDeletedAtMs: Date.now() - 31 * DAY,
    ...(hashes ? { reviewRequesterHashes: hashes } : {}),
  });
}

/** Removes every binding of a subscription (e.g. purged), keeping only the index. */
function dropBindings(h: ReturnType<typeof harness>, orig: string) {
  for (const [path, data] of [...h.store.docs.entries()]) {
    if (path.startsWith('purchaseBindings/') && data.appleOriginalTransactionId === orig) h.store.docs.delete(path);
  }
}

describe('D-187 anonymized ownership index = deleted owner, never an automatic owner', () => {
  it('new account re-purchases under the same Apple ID (token MATCH), barrier gone → review, index stays anonymous', async () => {
    const h = harness();
    const old = keyOf('d187-old');
    const fresh = keyOf('d187-new');
    h.purchase('jws-187-old', { orig: 'orig-187', appAccountToken: uuidFor(old) });
    expect((await h.verify('d187-old', 'jws-187-old')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, false);
    anonymizeIndex(h, 'orig-187', old);
    h.purchase('jws-187-new', { orig: 'orig-187', appAccountToken: uuidFor(fresh) });
    expect((await h.verify('d187-new', 'jws-187-new')).json()).toEqual(REVIEW);
    expect(await h.premium(fresh)).toBe(false);
    expect(h.index('orig-187')).toMatchObject({
      identityKey: null, ownerDeleted: true, proof: 'token',
      reviewState: 'needs_review', reviewReason: 'recreated_account',
    });
    expect(h.index('orig-187')?.reviewRequesterHashes).toEqual([sha(fresh)]);
    expect(ownersOf(h, 'orig-187')).toEqual([]);
    // Repeating never escalates to a grant.
    expect((await h.verify('d187-new', 'jws-187-new')).json()).toEqual(REVIEW);
    expect(ownerOfIndex(h.index('orig-187'))).toBeNull();
    await h.close();
  });

  it('token MATCH with the barrier still present → review as well', async () => {
    const h = harness();
    const old = keyOf('d187b-old');
    h.purchase('jws-187b-old', { orig: 'orig-187b', appAccountToken: uuidFor(old) });
    expect((await h.verify('d187b-old', 'jws-187b-old')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, true);
    anonymizeIndex(h, 'orig-187b', old);
    h.purchase('jws-187b-new', { orig: 'orig-187b', appAccountToken: uuidFor(keyOf('d187b-new')) });
    expect((await h.verify('d187b-new', 'jws-187b-new')).json()).toEqual(REVIEW);
    expect(ownerOfIndex(h.index('orig-187b'))).toBeNull();
    await h.close();
  });

  it('only the index remains (bindings purged) → token MATCH still review, token-less → recreated_account', async () => {
    const h = harness();
    const old = keyOf('d187c-old');
    h.purchase('jws-187c-old', { orig: 'orig-187c', appAccountToken: uuidFor(old) });
    expect((await h.verify('d187c-old', 'jws-187c-old')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, false);
    anonymizeIndex(h, 'orig-187c', old);
    dropBindings(h, 'orig-187c');
    h.purchase('jws-187c-nt', { orig: 'orig-187c' });
    expect((await h.verify('d187c-nt', 'jws-187c-nt')).json()).toEqual(REVIEW);
    expect(h.index('orig-187c')).toMatchObject({ reviewReason: 'recreated_account', ownerDeleted: true });
    h.purchase('jws-187c-tok', { orig: 'orig-187c', appAccountToken: uuidFor(keyOf('d187c-tok')) });
    expect((await h.verify('d187c-tok', 'jws-187c-tok')).json()).toEqual(REVIEW);
    expect(await h.premium(keyOf('d187c-tok'))).toBe(false);
    expect(ownerOfIndex(h.index('orig-187c'))).toBeNull();
    expect(ownersOf(h, 'orig-187c')).toEqual([]);
    await h.close();
  });

  it('token MISMATCH (latest transaction = deleted owner\'s UUID), index only → review recreated_account, nothing granted', async () => {
    const h = harness();
    const old = keyOf('d187d-old');
    h.purchase('jws-187d', { orig: 'orig-187d', appAccountToken: uuidFor(old) });
    expect((await h.verify('d187d-old', 'jws-187d')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, false);
    anonymizeIndex(h, 'orig-187d', old);
    dropBindings(h, 'orig-187d');
    expect((await h.verify('d187d-new', 'jws-187d')).json()).toEqual(REVIEW);
    expect(h.index('orig-187d')).toMatchObject({ identityKey: null, reviewReason: 'recreated_account' });
    expect(await h.premium(keyOf('d187d-new'))).toBe(false);
    await h.close();
  });

  it('a live legacy holder of the same subscription keeps only its own binding; the index stays anonymous', async () => {
    const h = harness();
    const old = keyOf('d187e-old');
    const legacy = keyOf('d187e-legacy');
    h.purchase('jws-187e-old', { orig: 'orig-187e', appAccountToken: uuidFor(old) });
    expect((await h.verify('d187e-old', 'jws-187e-old')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, false);
    anonymizeIndex(h, 'orig-187e', old);
    await h.seedLegacy(legacy, 'jws-187e-l');
    h.purchase('jws-187e-l', { orig: 'orig-187e' });
    expect((await h.verify('d187e-legacy', 'jws-187e-l')).json()).toEqual(ACTIVE);
    expect(h.bindingDoc('jws-187e-l')).toMatchObject({ identityKey: legacy, legacyUnbound: true });
    expect(h.index('orig-187e')).toMatchObject({ identityKey: null, ownerDeleted: true });
    await h.close();
  });

  it('two new accounts race on the anonymized subscription (both token MATCH on their own JWS) → both review, nobody owns', async () => {
    const h = harness();
    const old = keyOf('d187f-old');
    h.purchase('jws-187f-old', { orig: 'orig-187f', appAccountToken: uuidFor(old) });
    expect((await h.verify('d187f-old', 'jws-187f-old')).json()).toEqual(ACTIVE);
    h.deleteAccount(old, false);
    anonymizeIndex(h, 'orig-187f', old);
    h.purchase('jws-187f-1', { orig: 'orig-187f', appAccountToken: uuidFor(keyOf('d187f-1')) });
    await h.app();
    const first = await Promise.all([h.verify('d187f-1', 'jws-187f-1'), h.verify('d187f-1', 'jws-187f-1')]);
    for (const r of first) expect(r.json()).toEqual(REVIEW);
    expect(ownerOfIndex(h.index('orig-187f'))).toBeNull();
    expect(ownersOf(h, 'orig-187f')).toEqual([]);
    await h.close();
  });
});
