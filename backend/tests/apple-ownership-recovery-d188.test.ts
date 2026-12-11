/**
 * D-188 — K5 / K6 iOS Premium ownership recovery and safe operator review
 * (payment core: Apple order lookup, repository decision, bounded claim
 * exemption).
 *
 * Isolation: the REAL FirestoreEntitlementRepository, the REAL
 * FirestoreAccountDeletionRepository and the REAL Apple verifier run on the
 * in-memory transactional MemoryDocumentStore plus a local query shim. Apple
 * is reached ONLY through the verifier's test seams (`verifyJws`,
 * `getSubscriptionStatuses`, `lookUpOrderId`). No network, no credentials,
 * no Firestore, no App Store, no production. A REAL Apple Order ID lookup is
 * NOT RUN here (Look Up Order ID is unavailable in Sandbox and no real call
 * is allowed in this round).
 *
 * LIMIT: the in-memory store serialises transactions; real Firestore
 * contention / retries are not reproduced. The concurrency tests only show
 * the ordering invariants. Not device or production evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import { OrderLookupStatus, Status } from '@apple/app-store-server-library';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  FirestoreEntitlementRepository,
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
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import { signHs256, testConfig } from './helpers.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-221 Z2 — the owner-commerce sweep takes the review identity doc id from a port bound by the
// composition root (unbound → ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds
// or asserts reviewer documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const MONTHLY = 'app.oracly.premium.monthly';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;
const SECRET = 'd188-verify-secret';
const REVIEW = { status: 'unverified', reason: 'ownership_review_required' };
const ACTIVE = { status: 'active', reason: 'subscription_active' };
const OPERATOR = createHash('sha256').update('d188-operator-principal').digest('hex');
const ORDER = 'MK5TTTVWJH';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const J = (name: string) => `h.${name}.s`;

function uuidFor(identityKey: string): string {
  const h = sha(`uuid\0${identityKey}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const bearer = (sub: string) =>
  `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** MemoryDocumentStore + the slice of a real Firestore the repositories use. */
function shim(store: MemoryDocumentStore, failQueryOn?: { collection: string | null }) {
  const ref = (name: string, id: string) => {
    const path = `${name}/${id}`;
    return {
      id,
      path,
      get: async () => store.read(path),
      set: async (data: Record<string, unknown>) => { store.docs.set(path, { ...data }); },
      update: async (patch: Record<string, unknown>) => {
        const current = store.docs.get(path);
        if (!current) throw new Error('document_missing');
        store.docs.set(path, { ...current, ...patch });
      },
      delete: async () => { store.docs.delete(path); },
    };
  };
  const query = (name: string, field: string, op: string, value: unknown) => {
    if (op !== '==' && op !== 'array-contains') throw new Error(`unsupported_op:${op}`);
    const run = (n = Number.POSITIVE_INFINITY) => {
      if (failQueryOn?.collection === name) throw new Error('injected_query_failure');
      const docs = [...store.docs.entries()]
        .filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/'))
        .filter(([, data]) => (op === '=='
          ? data[field] === value
          : Array.isArray(data[field]) && (data[field] as unknown[]).includes(value)))
        .slice(0, n)
        .map(([path, data]) => {
          const id = path.slice(name.length + 1);
          return { id, ref: ref(name, id), data: () => ({ ...data }) };
        });
      return { docs, empty: docs.length === 0, size: docs.length };
    };
    return { get: async () => run(), limit: (n: number) => ({ get: async () => run(n) }) };
  };
  return {
    collection: (name: string) => ({
      doc: (id: string) => ref(name, id),
      where: (field: string, op: string, value: unknown) => query(name, field, op, value),
    }),
    runTransaction: <T>(fn: (tx: never) => Promise<T>) => store.runTransaction(fn as never),
    batch: () => {
      const ops: Array<() => void> = [];
      return {
        delete: (r: { path: string }) => { ops.push(() => { store.docs.delete(r.path); }); },
        set: (r: { path: string }, data: Record<string, unknown>) => { ops.push(() => { store.docs.set(r.path, { ...data }); }); },
        commit: async () => { for (const op of ops) op(); },
      };
    },
  };
}

type OrderAnswer = { status?: number; signedTransactions?: string[] } | Error;

function harness(options: { environment?: 'Production' | 'Sandbox' } = {}) {
  const store = new MemoryDocumentStore();
  const failQuery = { collection: null as string | null };
  const firestore = shim(store, failQuery);
  const repo = new FirestoreEntitlementRepository(firestore as unknown as FirestoreLike);
  const deletion = new FirestoreAccountDeletionRepository(firestore as unknown as Firestore, null, null);
  const jws = new Map<string, Record<string, unknown>>();
  const statuses = new Map<string, AppleSubscriptionSnapshot>();
  const orders = new Map<string, OrderAnswer>();
  const orderCalls: string[] = [];
  const apple = createAppleStoreVerifier({
    bundleId: BUNDLE,
    appAppleId: 1,
    issuerId: 'issuer',
    keyId: 'key',
    privateKey: 'pem',
    rootCertificates: [Buffer.from('cert')],
    preferEnvironment: options.environment ?? 'Production',
    // IOS-REL-06A — the Sandbox harness is a Sandbox-ALLOWED service (not a misconfiguration).
    allowedEnvironment: options.environment ?? 'Production',
    verifyJws: async (token) => {
      const payload = jws.get(token);
      if (!payload) throw new Error('VERIFICATION_FAILURE');
      return payload as never;
    },
    getSubscriptionStatuses: async (original) => {
      const answer = statuses.get(original);
      if (!answer) throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
      return answer;
    },
    lookUpOrderId: async (orderId) => {
      orderCalls.push(orderId);
      const answer = orders.get(orderId);
      if (!answer) return { status: OrderLookupStatus.INVALID, signedTransactions: [] };
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  let built: FastifyInstance | null = null;
  async function app(): Promise<FastifyInstance> {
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
      { apple },
      repo,
      new MemorySharedWindowStore(),
      new MemoryBillingAccountTagStore(),
      { appleAccountTokenFor: async (identityKey: string) => uuidFor(identityKey) } as never,
    );
    await instance.ready();
    built = instance;
    return instance;
  }
  function purchase(token: string, p: { orig: string; appAccountToken?: string | null; family?: boolean }) {
    const payload: Record<string, unknown> = {
      bundleId: BUNDLE,
      productId: MONTHLY,
      originalTransactionId: p.orig,
      transactionId: `tx-${token}`,
      originalPurchaseDate: Date.now() - 10 * DAY,
      inAppOwnershipType: p.family ? 'FAMILY_SHARED' : 'PURCHASED',
    };
    if (p.appAccountToken) payload.appAccountToken = p.appAccountToken;
    jws.set(J(token), payload);
    statuses.set(p.orig, {
      statuses: [{
        status: Status.ACTIVE,
        productId: MONTHLY,
        expiresDate: Date.now() + 20 * DAY,
        purchaseDate: Date.now() - 10 * DAY,
        ...(p.appAccountToken ? { appAccountToken: p.appAccountToken } : {}),
        inAppOwnershipType: p.family ? 'FAMILY_SHARED' : 'PURCHASED',
      }],
    } as AppleSubscriptionSnapshot);
  }
  async function verify(sub: string, token: string) {
    const instance = await app();
    const response = await instance.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer(sub) })
      .payload({ platform: 'ios', productId: MONTHLY, purchaseToken: J(token) })
      .end();
    return response.json() as Record<string, unknown>;
  }
  /** A live account's server UUID document (readingCreditAccountTags, ledger layout). */
  function liveAccountTag(identityKey: string) {
    store.docs.set(`readingCreditAccountTags/${sha(`apple-account\0${identityKey}`)}`, {
      schemaVersion: 1,
      ownerUserId: identityKey,
      appleAccountToken: uuidFor(identityKey),
      createdAtMs: Date.now(),
      updatedAtMs: Date.now(),
    });
  }
  const premium = (identity: string) =>
    new FirestoreSoulmateEntitlementGuard(firestore as unknown as Firestore).isPremiumActive(identity);
  const bindingDoc = (token: string) => store.docs.get(`purchaseBindings/${sha(`ios:${J(token)}`)}`);
  const index = (orig: string) => store.docs.get(`appleSubscriptionOwners/${sha(orig)}`);
  const dump = () => JSON.stringify([...store.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const close = async () => { if (built) await built.close(); };
  return {
    store, repo, deletion, apple, statuses, jws, orders, orderCalls, failQuery,
    purchase, verify, liveAccountTag, premium, bindingDoc, index, dump, close,
  };
}

type H = ReturnType<typeof harness>;

/** A (deleted) → re-created account B presents A's old JWS → review listing B. */
async function deletedOwnerScenario(h: H, tag: string) {
  const a = keyOf(`${tag}-old`);
  const b = keyOf(`${tag}-new`);
  h.purchase(`${tag}-jws`, { orig: `${tag}-orig`, appAccountToken: uuidFor(a) });
  expect(await h.verify(`${tag}-old`, `${tag}-jws`)).toEqual(ACTIVE);
  await h.deletion.deleteForIdentity(a);
  h.liveAccountTag(b);
  expect(await h.verify(`${tag}-new`, `${tag}-jws`)).toEqual(REVIEW);
  expect(h.index(`${tag}-orig`)?.reviewRequesterHashes).toEqual([sha(b)]);
  return { a, b, orig: `${tag}-orig`, jwsName: `${tag}-jws` };
}

function grantInput(orig: string, requester: string, extra: Record<string, unknown> = {}) {
  return {
    originalTransactionId: orig,
    requesterIdentityKey: requester,
    decision: 'grant' as const,
    operatorPrincipalHash: OPERATOR,
    reasonCode: 'k5_recreated_account',
    nowMs: Date.now(),
    dryRun: false,
    appleStatus: 'active' as const,
    orderMatches: true,
    familyShared: false,
    ...extra,
  };
}

function iosMeta(orig: string) {
  return {
    platform: 'ios' as const,
    productId: MONTHLY,
    appleOriginalTransactionId: orig,
    entitlement: { status: 'active' as const, expiryAtMs: Date.now() + 20 * DAY, verifiedAtMs: Date.now(), kind: 'subscription' as const },
  };
}

// --------------------------------------------------- §3 Apple order lookup

describe('D-188 lookUpAppleOrder (SDK seam only, no real Apple call)', () => {
  it('malformed Order ID → invalid, Apple never called', async () => {
    const h = harness();
    for (const bad of ['', '   ', 'ab', 'MK5T TTVWJH', 'x'.repeat(65), 'MK5T/TTVWJH', 'h.e.s']) {
      expect(await h.apple.lookUpAppleOrder!(bad)).toEqual({ result: 'invalid' });
    }
    expect(h.orderCalls).toEqual([]);
  });

  it('Apple says INVALID → invalid', async () => {
    const h = harness();
    expect(await h.apple.lookUpAppleOrder!('ZZZZZZZZZZ')).toEqual({ result: 'invalid' });
    expect(h.orderCalls).toEqual(['ZZZZZZZZZZ']);
  });

  it('VALID → only verified transaction facts; no raw JWS, token or order id returned', async () => {
    const h = harness();
    h.jws.set('h.o1.s', { bundleId: BUNDLE, productId: MONTHLY, originalTransactionId: 'orig-o1', inAppOwnershipType: 'PURCHASED', appAccountToken: uuidFor('x') });
    h.jws.set('h.o2.s', { bundleId: BUNDLE, productId: MONTHLY, originalTransactionId: 'orig-o2', inAppOwnershipType: 'FAMILY_SHARED', revocationDate: Date.now() - 1 });
    h.orders.set(ORDER, { status: OrderLookupStatus.VALID, signedTransactions: ['h.o1.s', 'h.o2.s'] });
    const found = await h.apple.lookUpAppleOrder!(ORDER);
    expect(found).toEqual({
      result: 'found',
      transactions: [
        { originalTransactionId: 'orig-o1', productId: MONTHLY, inAppOwnershipType: 'PURCHASED', revoked: false },
        { originalTransactionId: 'orig-o2', productId: MONTHLY, inAppOwnershipType: 'FAMILY_SHARED', revoked: true },
      ],
    });
    const text = JSON.stringify(found);
    expect(text).not.toContain('h.o1.s');
    expect(text).not.toContain(uuidFor('x'));
    expect(text).not.toContain(ORDER);
  });

  it('a transaction from another bundle is dropped; none left → not_found', async () => {
    const h = harness();
    h.jws.set('h.ob.s', { bundleId: 'other.app', productId: MONTHLY, originalTransactionId: 'orig-ob' });
    h.orders.set(ORDER, { status: OrderLookupStatus.VALID, signedTransactions: ['h.ob.s'] });
    expect(await h.apple.lookUpAppleOrder!(ORDER)).toEqual({ result: 'not_found' });
    h.orders.set(ORDER, { status: OrderLookupStatus.VALID, signedTransactions: [] });
    expect(await h.apple.lookUpAppleOrder!(ORDER)).toEqual({ result: 'not_found' });
  });

  it('an unverifiable signed transaction → unavailable (fail closed, no partial list)', async () => {
    const h = harness();
    h.jws.set('h.ok.s', { bundleId: BUNDLE, productId: MONTHLY, originalTransactionId: 'orig-ok' });
    h.orders.set(ORDER, { status: OrderLookupStatus.VALID, signedTransactions: ['h.ok.s', 'h.forged.s'] });
    expect(await h.apple.lookUpAppleOrder!(ORDER)).toEqual({ result: 'unavailable' });
  });

  it('Apple API failure → unavailable', async () => {
    const h = harness();
    h.orders.set(ORDER, Object.assign(new Error('api'), { httpStatusCode: 500, apiError: 5000000 }));
    expect(await h.apple.lookUpAppleOrder!(ORDER)).toEqual({ result: 'unavailable' });
  });

  it('Sandbox environment → unavailable (API not offered in Sandbox), Apple never called', async () => {
    const h = harness({ environment: 'Sandbox' });
    expect(await h.apple.lookUpAppleOrder!(ORDER)).toEqual({ result: 'unavailable' });
    expect(h.orderCalls).toEqual([]);
  });

  it('unconfigured verifier → unavailable', async () => {
    const apple = createAppleStoreVerifier({
      bundleId: null, appAppleId: null, issuerId: null, keyId: null, privateKey: null,
      rootCertificates: [], preferEnvironment: 'Production',
    });
    expect(await apple.lookUpAppleOrder!(ORDER)).toEqual({ result: 'unavailable' });
  });
});

// --------------------------------------------- §4 repository review decision

describe('D-188 resolveAppleOwnershipReview — refusals', () => {
  it('real purchase but wrong account (requester hash not on the review list) → refused, nothing written', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-wrong');
    const before = h.dump();
    const out = await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, keyOf('d188-wrong-stranger')));
    expect(out).toEqual({ outcome: 'refused', refusal: 'requester_not_in_review', writes: 0 });
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('refunded / revoked or not active subscription → refused', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-refund');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { appleStatus: 'other' })))
      .toEqual({ outcome: 'refused', refusal: 'subscription_not_active', writes: 0 });
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('Order ID does not prove this subscription → refused', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-order');
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { orderMatches: false })))
      .toEqual({ outcome: 'refused', refusal: 'order_mismatch', writes: 0 });
    await h.close();
  });

  it('FAMILY_SHARED → refused', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-family');
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { familyShared: true })))
      .toEqual({ outcome: 'refused', refusal: 'family_shared', writes: 0 });
    await h.close();
  });

  it('a live other owner is never removed → refused, owner unchanged', async () => {
    const h = harness();
    const owner = keyOf('d188-live-owner');
    const asker = keyOf('d188-live-asker');
    h.purchase('d188-live-own', { orig: 'd188-live-orig', appAccountToken: uuidFor(owner) });
    expect(await h.verify('d188-live-owner', 'd188-live-own')).toEqual(ACTIVE);
    h.purchase('d188-live-ask', { orig: 'd188-live-orig' });
    expect(await h.verify('d188-live-asker', 'd188-live-ask')).toEqual(REVIEW);
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput('d188-live-orig', asker)))
      .toEqual({ outcome: 'refused', refusal: 'live_owner', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(h.index('d188-live-orig')).toMatchObject({ identityKey: owner, proof: 'token' });
    expect(await h.premium(owner)).toBe(true);
    expect(await h.premium(asker)).toBe(false);
    await h.close();
  });

  it('ownerless index but another live account holds a binding → refused', async () => {
    const h = harness();
    const holder = keyOf('d188-holder');
    const asker = keyOf('d188-holder-asker');
    // Legacy (token-less) holder keeps its own binding but is not the owner.
    h.purchase('d188-h1', { orig: 'd188-h-orig' });
    await h.repo.claim(`ios:${J('d188-h1')}`, holder, iosMeta('d188-h-orig'));
    h.purchase('d188-h2', { orig: 'd188-h-orig' });
    expect(await h.verify('d188-holder-asker', 'd188-h2')).toEqual(REVIEW);
    expect(await h.repo.resolveAppleOwnershipReview(grantInput('d188-h-orig', asker)))
      .toEqual({ outcome: 'refused', refusal: 'live_binding', writes: 0 });
    await h.close();
  });

  it('requester being deleted (barrier) → refused', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-barrier');
    h.store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(s.b)}`, {
      receiptId: accountDeletionReceiptId(s.b), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b)))
      .toEqual({ outcome: 'refused', refusal: 'requester_deleted', writes: 0 });
    await h.close();
  });

  it('malformed operator hash / reason code / missing ids → refused invalid_input', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-input');
    const bad = [
      { operatorPrincipalHash: 'po@example.com' },
      { operatorPrincipalHash: '' },
      { reasonCode: 'free text with spaces' },
      { reasonCode: '' },
      { originalTransactionId: '' },
      { requesterIdentityKey: '' },
      { decision: 'transfer' },
      { nowMs: Number.NaN },
      { appleStatus: 'active-ish' },
    ];
    for (const patch of bad) {
      expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, patch) as never))
        .toEqual({ outcome: 'refused', refusal: 'invalid_input', writes: 0 });
    }
    await h.close();
  });

  it('no review record for this subscription → refused', async () => {
    const h = harness();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput('d188-none', keyOf('d188-none-b'))))
      .toEqual({ outcome: 'refused', refusal: 'no_review_record', writes: 0 });
    await h.close();
  });
});

describe('D-188 resolveAppleOwnershipReview — grant, deny, idempotency, dry-run', () => {
  it('dry-run computes the grant but writes nothing', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-dry');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { dryRun: true })))
      .toEqual({ outcome: 'granted', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(await h.premium(s.b)).toBe(false);
    await h.close();
  });

  it('legitimate recovery after account deletion → granted; bounded decision fields only', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-ok');
    const out = await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b));
    expect(out.outcome).toBe('granted');
    expect(out.writes).toBeGreaterThan(0);
    const doc = h.index(s.orig)!;
    expect(doc).toMatchObject({
      identityKey: s.b,
      proof: 'operator_verified',
      reviewState: 'resolved',
      reviewDecision: 'grant',
      reviewOperatorHash: OPERATOR,
      reviewDecisionReason: 'k5_recreated_account',
    });
    expect(typeof doc.reviewDecidedAtMs).toBe('number');
    expect(doc.ownerDeleted).toBeUndefined();
    expect(doc.ownerDeletedAtMs).toBeUndefined();
    expect(doc.reviewRequesterHashes).toEqual([]);
    const text = JSON.stringify(doc);
    expect(text).not.toContain(ORDER);
    expect(text).not.toContain(J(s.jwsName));
    expect(text).not.toContain(uuidFor(s.a));
    expect(text).not.toContain(s.orig);
    // The deleted owner's anonymized binding now belongs to the requester.
    expect(h.bindingDoc(s.jwsName)).toMatchObject({ identityKey: s.b, ownershipProof: 'operator_verified', rebindEligible: false });
    expect(await h.premium(s.b)).toBe(true);
    expect(await h.premium(s.a)).toBe(false);
    await h.close();
  });

  it('repeated grant → already_resolved, zero writes, document unchanged', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-again');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    const after = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b)))
      .toEqual({ outcome: 'already_resolved', writes: 0 });
    expect(h.dump()).toBe(after);
    await h.close();
  });

  it('deny → denied (no entitlement); repeated deny → already_resolved; claim stays in review', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-deny');
    const out = await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { decision: 'deny', reasonCode: 'k5_insufficient_proof' }));
    expect(out).toEqual({ outcome: 'denied', writes: 1 });
    expect(h.index(s.orig)).toMatchObject({ identityKey: null, ownerDeleted: true, reviewState: 'denied', reviewDecision: 'deny' });
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { decision: 'deny', reasonCode: 'k5_insufficient_proof' })))
      .toEqual({ outcome: 'already_resolved', writes: 0 });
    expect(await h.premium(s.b)).toBe(false);
    expect(await h.verify(`d188-deny-new`, s.jwsName)).toEqual({ status: 'unverified', reason: 'ownership_review_denied' });
    await h.close();
  });

  it('two concurrent grants → exactly one granted, the other already_resolved', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-cc');
    const results = await Promise.all([
      h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b)),
      h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b)),
    ]);
    expect(results.map((r) => r.outcome).sort()).toEqual(['already_resolved', 'granted']);
    expect(h.index(s.orig)).toMatchObject({ identityKey: s.b, proof: 'operator_verified' });
    await h.close();
  });

  it('grant concurrent with the requester\'s own claim → consistent single owner', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-cr');
    const [resolved, claimed] = await Promise.all([
      h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b)),
      h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
        originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(s.a),
      }),
    ]);
    expect(resolved.outcome).toBe('granted');
    expect(['needs_review', 'claimed', 'already_owned']).toContain(claimed.outcome);
    expect(h.index(s.orig)).toMatchObject({ identityKey: s.b, proof: 'operator_verified' });
    expect(h.bindingDoc(s.jwsName)?.identityKey).toBe(s.b);
    await h.close();
  });
});

// ------------------------------- §4 P1-OPS several requesters on one review

describe('D-188 P1-OPS — several requesters: grant only after the others are denied', () => {
  /** Deleted owner + legitimate requester B + a second requester C (another JWS). */
  async function twoRequesters(h: H, tag: string) {
    const s = await deletedOwnerScenario(h, tag);
    const c = keyOf(`${tag}-c`);
    h.purchase(`${tag}-cjws`, { orig: s.orig });
    expect(await h.verify(`${tag}-c`, `${tag}-cjws`)).toEqual(REVIEW);
    expect(h.index(s.orig)?.reviewRequesterHashes).toEqual([sha(s.b), sha(c)]);
    return { ...s, c };
  }

  it('two requesters on the list → grant refused multiple_requesters, nothing written', async () => {
    const h = harness();
    const s = await twoRequesters(h, 'd188-multi');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b)))
      .toEqual({ outcome: 'refused', refusal: 'multiple_requesters', writes: 0 });
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { dryRun: true })))
      .toEqual({ outcome: 'refused', refusal: 'multiple_requesters', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(await h.premium(s.b)).toBe(false);
    await h.close();
  });

  it('deny removes only that requester\'s hash (no new hash field); repeat deny is a no-op', async () => {
    const h = harness();
    const s = await twoRequesters(h, 'd188-denyone');
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.c, { decision: 'deny', reasonCode: 'k5_insufficient_proof' })))
      .toEqual({ outcome: 'denied', writes: 1 });
    const doc = h.index(s.orig)!;
    expect(doc.reviewRequesterHashes).toEqual([sha(s.b)]);
    expect(doc).toMatchObject({ identityKey: null, ownerDeleted: true, reviewDecision: 'deny', reviewState: 'needs_review' });
    // D-189 — the denied requester appears ONLY as its hash on the bounded denied list.
    expect(doc.reviewRequesterHashes).not.toContain(sha(s.c));
    expect(doc.deniedRequesterHashes).toEqual([sha(s.c)]);
    expect(JSON.stringify(doc)).not.toContain(s.c);
    const after = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.c, { decision: 'deny', reasonCode: 'k5_insufficient_proof' })))
      .toEqual({ outcome: 'already_resolved', writes: 0 });
    expect(h.dump()).toBe(after);
    expect(await h.premium(s.c)).toBe(false);
    await h.close();
  });

  it('after the other requester is denied → grant to the remaining requester succeeds', async () => {
    const h = harness();
    const s = await twoRequesters(h, 'd188-thengrant');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.c, { decision: 'deny', reasonCode: 'k5_insufficient_proof' }))).outcome)
      .toBe('denied');
    const out = await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b));
    expect(out.outcome).toBe('granted');
    expect(h.index(s.orig)).toMatchObject({ identityKey: s.b, proof: 'operator_verified', reviewState: 'resolved', reviewRequesterHashes: [] });
    expect(await h.premium(s.b)).toBe(true);
    expect(await h.premium(s.c)).toBe(false);
    await h.close();
  });
});

// ---------------------------------------- §4 K5b persistence + bounded exemption

describe('D-188 claimAppleSubscription after an operator grant (K5b)', () => {
  it('next verification keeps the recovered right (latest token = deleted account UUID)', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-keep');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    const claimed = await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(s.a),
    });
    expect(claimed).toEqual({ outcome: 'already_owned', proof: 'operator_verified', recovered: true });
    expect(h.index(s.orig)).toMatchObject({ identityKey: s.b, proof: 'operator_verified', reviewState: 'resolved' });
    expect(await h.premium(s.b)).toBe(true);
    // A new JWS of the same subscription (renewal) for the same requester.
    h.purchase('d188-keep-renew', { orig: s.orig, appAccountToken: uuidFor(s.a) });
    expect(await h.repo.claimAppleSubscription(`ios:${J('d188-keep-renew')}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(s.a),
    })).toEqual({ outcome: 'claimed', proof: 'operator_verified' });
    await h.close();
  });

  it('latest transaction without token → accepted for the operator-verified owner', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-absent');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    expect(await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'absent', familyShared: false,
    })).toEqual({ outcome: 'already_owned', proof: 'operator_verified', recovered: true });
    await h.close();
  });

  it('bounded: latest token belongs to ANOTHER LIVE account (it re-subscribed) → needs_review', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-bound');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    const c = keyOf('d188-bound-c');
    h.liveAccountTag(c);
    const claimed = await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(c),
    });
    expect(claimed).toEqual({ outcome: 'needs_review', reviewReason: 'owner_conflict' });
    await h.close();
  });

  it('bounded: mismatch without the token value (cannot prove it is not live) → needs_review (fail closed)', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-notoken');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    expect(await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false,
    })).toEqual({ outcome: 'needs_review', reviewReason: 'recreated_account' });
    await h.close();
  });

  it('bounded: live-account lookup fails → error, nothing granted', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-qfail');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    h.failQuery.collection = 'readingCreditAccountTags';
    expect(await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(s.a),
    })).toEqual({ outcome: 'error' });
    await h.close();
  });

  it('the exemption is only for the recorded owner: another account with the same token → never owner', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-other');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    const intruder = keyOf('d188-other-x');
    h.purchase('d188-other-x', { orig: s.orig, appAccountToken: uuidFor(s.a) });
    const claimed = await h.repo.claimAppleSubscription(`ios:${J('d188-other-x')}`, intruder, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(s.a),
    });
    expect(claimed.outcome).not.toBe('claimed');
    expect(claimed.outcome).not.toBe('already_owned');
    expect(h.index(s.orig)).toMatchObject({ identityKey: s.b });
    expect(await h.premium(intruder)).toBe(false);
    await h.close();
  });

  it('FAMILY_SHARED latest transaction → review even for the operator-verified owner', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-fam2');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    expect(await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, iosMeta(s.orig), {
      originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: true, latestAppAccountToken: uuidFor(s.a),
    })).toEqual({ outcome: 'needs_review', reviewReason: 'family_shared' });
    await h.close();
  });
});

// ------------------------------------------------- §4 refund / revoke

describe('D-188 refund / revoke compatibility', () => {
  it('REFUND after an operator grant → binding inactive, no Premium; a new grant is refused', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-rf');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    h.statuses.set(s.orig, {
      statuses: [{ status: Status.REVOKED, productId: MONTHLY, revocationDate: Date.now() - 1_000, purchaseDate: Date.now() - 10 * DAY }],
    } as AppleSubscriptionSnapshot);
    const reflected = await reflectApplePremiumNotice({
      originalTransactionId: s.orig,
      productId: MONTHLY,
      repository: h.repo,
      read: (o, p) => h.apple.readAppleSubscription!(o, p),
    });
    expect(reflected).toEqual({ result: 'recorded', status: 'inactive' });
    expect(h.bindingDoc(s.jwsName)).toMatchObject({ identityKey: s.b, status: 'inactive' });
    expect(await h.premium(s.b)).toBe(false);
    // The route re-reads Apple: revoked → no entitlement.
    expect((await h.verify('d188-rf-new', s.jwsName)).status).not.toBe('active');
    expect(await h.premium(s.b)).toBe(false);
    await h.close();
  });

  it('refunded before review → grant refused (appleStatus other), nothing written', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-rf2');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b, { appleStatus: 'other' })))
      .toEqual({ outcome: 'refused', refusal: 'subscription_not_active', writes: 0 });
    expect(h.dump()).toBe(before);
    await h.close();
  });
});

// -------------------------------- §4 end to end through the verify route

describe('D-188 end to end (verify route) — [wiring-dependent: routes/billing.ts must pass the latest token]', () => {
  it('after the operator grant, the requester\'s next verify returns ACTIVE', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd188-e2e');
    expect((await h.repo.resolveAppleOwnershipReview(grantInput(s.orig, s.b))).outcome).toBe('granted');
    expect(await h.verify('d188-e2e-new', s.jwsName)).toEqual({ status: 'active', reason: 'ownership_recovered' });
    expect(await h.verify('d188-e2e-new', s.jwsName)).toEqual(ACTIVE);
    expect(await h.premium(s.b)).toBe(true);
    await h.close();
  });
});
