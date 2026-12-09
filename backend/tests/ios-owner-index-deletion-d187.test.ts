/**
 * D-187 — account deletion and the iOS subscription ownership index
 * (`appleSubscriptionOwners`, D-186 P1-B).
 *
 * On deletion every ownership document naming the deleted account keeps no
 * owner identity (`identityKey: null`, `ownerDeleted: true`,
 * `ownerDeletedAtMs`), keeps its `proof` kind, and the deleted account's
 * requester hash leaves every review list. No new hash, salt or secret.
 *
 * Isolation: the REAL FirestoreAccountDeletionRepository and the REAL
 * FirestoreEntitlementRepository run on the in-memory transactional
 * MemoryDocumentStore plus a local query shim (`==`, `array-contains`,
 * `limit`, batch). The Apple verifier runs only through its test seams. No
 * network, no credentials, no Firestore, no App Store, no production.
 *
 * LIMIT: the in-memory store serialises transactions with a queue; it does
 * NOT reproduce real Firestore transaction contention / retries. The race
 * tests below only show the ordering invariants (barrier before sweep, owner
 * re-check inside each transaction). Real concurrency proof is left to the
 * later emulator stage. Not device or production evidence.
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
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import { signHs256, testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';
const YEARLY = 'app.oracly.premium.yearly';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;
const SECRET = 'd187-verify-secret';
const REVIEW = { status: 'unverified', reason: 'ownership_review_required' };
const ACTIVE = { status: 'active', reason: 'subscription_active' };
const DELETED = { status: 'unverified', reason: 'account_deleted' };

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const J = (name: string) => `h.${name}.s`;

function uuidFor(identityKey: string): string {
  const h = sha(`uuid\0${identityKey}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const bearer = (sub: string) =>
  `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** MemoryDocumentStore + the slice of a real Firestore both repositories use. */
function shim(store: MemoryDocumentStore) {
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

type Jws = { orig: string; product?: string; appAccountToken?: string | null };

function harness() {
  const store = new MemoryDocumentStore();
  const firestore = shim(store);
  const repo = new FirestoreEntitlementRepository(firestore as unknown as FirestoreLike);
  const deletion = new FirestoreAccountDeletionRepository(firestore as unknown as Firestore, null, null);
  const jws = new Map<string, Record<string, unknown>>();
  const statuses = new Map<string, AppleSubscriptionSnapshot>();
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
      const answer = statuses.get(original);
      if (!answer) throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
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
  function purchase(token: string, p: Jws) {
    const product = p.product ?? MONTHLY;
    const payload: Record<string, unknown> = {
      bundleId: BUNDLE,
      productId: product,
      originalTransactionId: p.orig,
      transactionId: `tx-${token}`,
      originalPurchaseDate: Date.now() - 10 * DAY,
      inAppOwnershipType: 'PURCHASED',
    };
    if (p.appAccountToken) payload.appAccountToken = p.appAccountToken;
    jws.set(J(token), payload);
    statuses.set(p.orig, {
      statuses: [{
        status: Status.ACTIVE,
        productId: product,
        expiresDate: Date.now() + 20 * DAY,
        purchaseDate: Date.now() - 10 * DAY,
        ...(p.appAccountToken ? { appAccountToken: p.appAccountToken } : {}),
        inAppOwnershipType: 'PURCHASED',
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
  const premium = (identity: string) =>
    new FirestoreSoulmateEntitlementGuard(firestore as unknown as Firestore).isPremiumActive(identity);
  const binding = (token: string) => store.docs.get(`purchaseBindings/${sha(`ios:${J(token)}`)}`);
  const index = (orig: string) => store.docs.get(`appleSubscriptionOwners/${sha(orig)}`);
  const indexDocs = () => [...store.docs.entries()].filter(([path]) => path.startsWith('appleSubscriptionOwners/'));
  const close = async () => { if (built) await built.close(); };
  return { store, repo, deletion, apple, statuses, purchase, verify, premium, binding, index, indexDocs, close };
}

type H = ReturnType<typeof harness>;

/** No ownership document holds the raw identity or its unsalted SHA-256. */
function expectNoIdentityInIndex(h: H, identity: string): void {
  for (const [, data] of h.indexDocs()) {
    const text = JSON.stringify(data);
    expect(text).not.toContain(identity);
    expect(text).not.toContain(sha(identity));
  }
}

function refund(h: H, orig: string) {
  h.statuses.set(orig, {
    statuses: [{ status: Status.REVOKED, productId: MONTHLY, revocationDate: Date.now() - 1_000, purchaseDate: Date.now() - 10 * DAY }],
  } as AppleSubscriptionSnapshot);
  return reflectApplePremiumNotice({
    originalTransactionId: orig,
    productId: MONTHLY,
    repository: h.repo,
    read: (o, p) => h.apple.readAppleSubscription!(o, p),
  });
}

// ------------------------------------------------ §5.1 no identity kept

describe('D-187 deletion leaves no owner identity on the ownership index', () => {
  it('token-proven owner deleted → identityKey null, ownerDeleted, ownerDeletedAtMs, proof kept', async () => {
    const h = harness();
    const a = keyOf('d187-owner');
    h.purchase('jws-a', { orig: 'orig-a', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-owner', 'jws-a')).toEqual(ACTIVE);
    expect(h.index('orig-a')).toMatchObject({ identityKey: a, proof: 'token' });

    const before = Date.now();
    const receipt = await h.deletion.deleteForIdentity(a);
    expect(receipt.status).toBe('accepted');

    const doc = h.index('orig-a');
    expect(doc).toMatchObject({ identityKey: null, ownerDeleted: true, proof: 'token', platform: 'ios', productId: MONTHLY });
    expect(typeof doc?.ownerDeletedAtMs).toBe('number');
    expect(doc?.ownerDeletedAtMs as number).toBeGreaterThanOrEqual(before);
    expectNoIdentityInIndex(h, a);
    // The binding keeps its existing anonymization (unchanged contract).
    expect(h.binding('jws-a')).toMatchObject({ identityKey: null, rebindEligible: true });
    expect(await h.premium(a)).toBe(false);
    await h.close();
  });

  it('deleted requester leaves every review list; other requesters and the live owner stay', async () => {
    const h = harness();
    const owner = keyOf('d187-live-owner');
    const asker = keyOf('d187-asker');
    const other = keyOf('d187-other-asker');
    h.purchase('jws-own', { orig: 'orig-rv', appAccountToken: uuidFor(owner) });
    expect(await h.verify('d187-live-owner', 'jws-own')).toEqual(ACTIVE);
    // Token-less claimants (other JWS of the same subscription) → review.
    h.purchase('jws-ask', { orig: 'orig-rv' });
    expect(await h.verify('d187-asker', 'jws-ask')).toEqual(REVIEW);
    h.purchase('jws-oth', { orig: 'orig-rv' });
    expect(await h.verify('d187-other-asker', 'jws-oth')).toEqual(REVIEW);
    // Review-only document (no owner) also lists the asker.
    h.purchase('jws-solo', { orig: 'orig-solo' });
    expect(await h.verify('d187-asker', 'jws-solo')).toEqual(REVIEW);
    expect(h.index('orig-rv')?.reviewRequesterHashes).toEqual([sha(asker), sha(other)]);
    expect(h.index('orig-solo')?.reviewRequesterHashes).toEqual([sha(asker)]);
    const countBefore = h.index('orig-rv')?.reviewCount;

    await h.deletion.deleteForIdentity(asker);

    expect(h.index('orig-rv')).toMatchObject({ identityKey: owner, proof: 'token', reviewState: 'needs_review' });
    expect(h.index('orig-rv')?.reviewRequesterHashes).toEqual([sha(other)]);
    expect(h.index('orig-rv')?.reviewCount).toBe(countBefore);
    expect(h.index('orig-rv')?.ownerDeleted).toBeUndefined();
    expect(h.index('orig-solo')?.reviewRequesterHashes).toEqual([]);
    expect(h.index('orig-solo')?.identityKey).toBeNull();
    expect(h.index('orig-solo')?.ownerDeleted).toBeUndefined();
    expectNoIdentityInIndex(h, asker);
    expect(await h.premium(owner)).toBe(true);
    await h.close();
  });

  it('no new hash, salt or token is written on the index by deletion', async () => {
    const h = harness();
    const a = keyOf('d187-fields');
    h.purchase('jws-f', { orig: 'orig-f', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-fields', 'jws-f')).toEqual(ACTIVE);
    const before = Object.keys(h.index('orig-f') ?? {}).sort();
    await h.deletion.deleteForIdentity(a);
    const after = Object.keys(h.index('orig-f') ?? {}).sort();
    const added = after.filter((k) => !before.includes(k)).sort();
    expect(added).toEqual(['ownerDeleted', 'ownerDeletedAtMs']);
    const text = JSON.stringify(h.index('orig-f'));
    expect(text).not.toContain(J('jws-f'));
    expect(text).not.toContain('orig-f');
    expect(text).not.toContain(uuidFor(a));
    await h.close();
  });
});

// ------------------------------------------ §5.2 no unauthorised takeover

describe('D-187 no automatic re-ownership after deletion', () => {
  it('re-created account restoring the old JWS (old account token) → review, never owner', async () => {
    const h = harness();
    const a = keyOf('d187-old');
    const fresh = keyOf('d187-new');
    h.purchase('jws-old', { orig: 'orig-old', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-old', 'jws-old')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    expect(await h.verify('d187-new', 'jws-old')).toEqual(REVIEW);
    expect(await h.premium(fresh)).toBe(false);
    expect(h.index('orig-old')).toMatchObject({ identityKey: null, ownerDeleted: true });
    expect(h.binding('jws-old')?.identityKey ?? null).toBeNull();
    await h.close();
  });

  it('another account, token-less, another JWS of the deleted owner\'s subscription → review', async () => {
    const h = harness();
    const a = keyOf('d187-del-b');
    h.purchase('jws-b1', { orig: 'orig-b', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-del-b', 'jws-b1')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    h.purchase('jws-b2', { orig: 'orig-b' });
    expect(await h.verify('d187-intruder', 'jws-b2')).toEqual(REVIEW);
    expect(await h.premium(keyOf('d187-intruder'))).toBe(false);
    expect(h.index('orig-b')).toMatchObject({ identityKey: null, ownerDeleted: true });
    await h.close();
  });

  it('[economy-dependent] first token-matching claimant after deletion is not auto-granted (ownerDeleted → review)', async () => {
    const h = harness();
    const a = keyOf('d187-del-c');
    const c = keyOf('d187-claim-c');
    h.purchase('jws-c1', { orig: 'orig-c', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-del-c', 'jws-c1')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    // Same Apple ID re-subscribes under account C (latest transaction = C's UUID).
    h.purchase('jws-c2', { orig: 'orig-c', appAccountToken: uuidFor(c) });
    expect(await h.verify('d187-claim-c', 'jws-c2')).toEqual(REVIEW);
    expect(await h.premium(c)).toBe(false);
    expect(h.index('orig-c')?.identityKey ?? null).toBeNull();
    await h.close();
  });
});

// ------------------------------------------------- §5.3 deletion / claim races

describe('D-187 deletion and claim ordering (in-memory; NOT real Firestore contention)', () => {
  it('claim committed before deletion → the sweep finds and anonymizes it', async () => {
    const h = harness();
    const a = keyOf('d187-race-1');
    h.purchase('jws-r1', { orig: 'orig-r1', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-race-1', 'jws-r1')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    expectNoIdentityInIndex(h, a);
    expect(h.index('orig-r1')).toMatchObject({ identityKey: null, ownerDeleted: true });
    await h.close();
  });

  it('barrier written, sweep not yet run → the owner\'s claim writes nothing; the sweep then completes', async () => {
    const h = harness();
    const a = keyOf('d187-race-2');
    h.purchase('jws-r2', { orig: 'orig-r2', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-race-2', 'jws-r2')).toEqual(ACTIVE);
    h.store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(a)}`, {
      receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    const before = JSON.stringify(h.index('orig-r2'));
    expect(await h.verify('d187-race-2', 'jws-r2')).toEqual(DELETED);
    expect(JSON.stringify(h.index('orig-r2'))).toBe(before);
    const receipt = await h.deletion.deleteForIdentity(a);
    expect(receipt.status).toBe('accepted');
    expect(h.index('orig-r2')).toMatchObject({ identityKey: null, ownerDeleted: true });
    expectNoIdentityInIndex(h, a);
    await h.close();
  });

  it('deletion and the same owner\'s claim started together → owner never remains on the index', async () => {
    const h = harness();
    const a = keyOf('d187-race-3');
    h.purchase('jws-r3', { orig: 'orig-r3', appAccountToken: uuidFor(a) });
    const [claim, receipt] = await Promise.all([h.verify('d187-race-3', 'jws-r3'), h.deletion.deleteForIdentity(a)]);
    expect([ACTIVE, DELETED]).toContainEqual(claim);
    expect(receipt.status).toBe('accepted');
    expectNoIdentityInIndex(h, a);
    expect(await h.premium(a)).toBe(false);
    await h.close();
  });

  it('deletion and another account\'s token-less claim together → nobody owns, other requester kept', async () => {
    const h = harness();
    const a = keyOf('d187-race-4');
    const b = keyOf('d187-race-4b');
    h.purchase('jws-r4', { orig: 'orig-r4', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-race-4', 'jws-r4')).toEqual(ACTIVE);
    h.purchase('jws-r4b', { orig: 'orig-r4' });
    const [claim] = await Promise.all([h.verify('d187-race-4b', 'jws-r4b'), h.deletion.deleteForIdentity(a)]);
    expect(claim).toEqual(REVIEW);
    expect(await h.premium(b)).toBe(false);
    expect(h.index('orig-r4')?.identityKey ?? null).toBeNull();
    expect(h.index('orig-r4')?.reviewRequesterHashes).toEqual([sha(b)]);
    expectNoIdentityInIndex(h, a);
    await h.close();
  });
});

// ------------------------------------------------- §5.4 repeated deletion

describe('D-187 repeated deletion is idempotent', () => {
  it('second and concurrent deletions are no-ops on the index and keep the first deletion time', async () => {
    const h = harness();
    const a = keyOf('d187-repeat');
    const b = keyOf('d187-repeat-other');
    h.purchase('jws-p', { orig: 'orig-p', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-repeat', 'jws-p')).toEqual(ACTIVE);
    h.purchase('jws-pb', { orig: 'orig-p' });
    await h.deletion.deleteForIdentity(a);
    expect(await h.verify('d187-repeat-other', 'jws-pb')).toEqual(REVIEW);
    const first = JSON.stringify(h.index('orig-p'));
    const again = await h.deletion.deleteForIdentity(a);
    expect(again.status).toBe('accepted');
    await Promise.all([h.deletion.deleteForIdentity(a), h.deletion.deleteForIdentity(a)]);
    expect(JSON.stringify(h.index('orig-p'))).toBe(first);
    expect(h.index('orig-p')?.reviewRequesterHashes).toEqual([sha(b)]);
    const reconciled = await h.deletion.reconcileDeletedIdentity(a);
    expect(reconciled).toMatchObject({ status: 'reconciled' });
    expect(JSON.stringify(h.index('orig-p'))).toBe(first);
    await h.close();
  });

  it('a partially failed deletion is retried and still finishes the index', async () => {
    const h = harness();
    const a = keyOf('d187-retry');
    h.purchase('jws-t', { orig: 'orig-t', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-retry', 'jws-t')).toEqual(ACTIVE);
    // Inject one failure on the first transaction that touches the index.
    const original = h.store.runTransaction.bind(h.store);
    let failed = false;
    h.store.runTransaction = (async (fn: never) => original(async (tx: { get: (r: { path: string }) => Promise<unknown> }) => {
      const wrapped = {
        ...tx,
        get: async (r: { path: string }) => {
          if (!failed && r.path.startsWith('appleSubscriptionOwners/')) {
            failed = true;
            throw new Error('injected_index_failure');
          }
          return tx.get(r);
        },
      };
      return (fn as unknown as (t: unknown) => Promise<unknown>)(wrapped);
    })) as never;
    await expect(h.deletion.deleteForIdentity(a)).rejects.toThrow('injected_index_failure');
    expect(h.store.docs.get(`accountDeletionReceipts/${accountDeletionReceiptId(a)}`)?.status).toBe('deleting');
    const receipt = await h.deletion.deleteForIdentity(a);
    expect(receipt.status).toBe('accepted');
    expect(h.index('orig-t')).toMatchObject({ identityKey: null, ownerDeleted: true });
    expectNoIdentityInIndex(h, a);
    await h.close();
  });
});

// ------------------------------------------------- §5.5 refund / revoke

describe('D-187 refund / revoke after deletion', () => {
  it('REFUND of a deleted owner\'s subscription → unowned, nothing re-assigned', async () => {
    const h = harness();
    const a = keyOf('d187-refund');
    h.purchase('jws-rf', { orig: 'orig-rf', appAccountToken: uuidFor(a) });
    expect(await h.verify('d187-refund', 'jws-rf')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    const index = JSON.stringify(h.index('orig-rf'));
    expect(await refund(h, 'orig-rf')).toEqual({ result: 'unowned' });
    expect(JSON.stringify(h.index('orig-rf'))).toBe(index);
    expect(h.binding('jws-rf')?.identityKey ?? null).toBeNull();
    await h.close();
  });

  it('REFUND still revokes the live owner after a deleted requester left the review list', async () => {
    const h = harness();
    const owner = keyOf('d187-rf-owner');
    const asker = keyOf('d187-rf-asker');
    h.purchase('jws-rfo', { orig: 'orig-rfo', appAccountToken: uuidFor(owner) });
    expect(await h.verify('d187-rf-owner', 'jws-rfo')).toEqual(ACTIVE);
    h.purchase('jws-rfa', { orig: 'orig-rfo' });
    expect(await h.verify('d187-rf-asker', 'jws-rfa')).toEqual(REVIEW);
    await h.deletion.deleteForIdentity(asker);
    expect(await refund(h, 'orig-rfo')).toEqual({ result: 'recorded', status: 'inactive' });
    expect(h.binding('jws-rfo')).toMatchObject({ identityKey: owner, status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
    await h.close();
  });
});

// ------------------------------------------- §5.6 other users unaffected

describe('D-187 other accounts keep their Premium', () => {
  it('deleting A leaves B\'s index, binding and Premium exactly as they were', async () => {
    const h = harness();
    const a = keyOf('d187-iso-a');
    const b = keyOf('d187-iso-b');
    h.purchase('jws-ia', { orig: 'orig-ia', appAccountToken: uuidFor(a) });
    h.purchase('jws-ib', { orig: 'orig-ib', appAccountToken: uuidFor(b) });
    expect(await h.verify('d187-iso-a', 'jws-ia')).toEqual(ACTIVE);
    expect(await h.verify('d187-iso-b', 'jws-ib')).toEqual(ACTIVE);
    const bIndex = JSON.stringify(h.index('orig-ib'));
    const bBinding = JSON.stringify(h.binding('jws-ib'));
    await h.deletion.deleteForIdentity(a);
    expect(JSON.stringify(h.index('orig-ib'))).toBe(bIndex);
    expect(JSON.stringify(h.binding('jws-ib'))).toBe(bBinding);
    expect(await h.premium(b)).toBe(true);
    expect(await h.verify('d187-iso-b', 'jws-ib')).toEqual(ACTIVE);
    await h.close();
  });
});

// ---------------------------------------------- §5.7 Android regression

describe('D-187 Android deletion / payment regression', () => {
  it('Android binding of a deleted account is anonymized and rebinds as before; no Apple index touched', async () => {
    const h = harness();
    const key = purchaseBindingKey('android', 'd187-droid');
    const meta = { platform: 'android' as const, productId: YEARLY };
    const a = keyOf('d187-droid-old');
    expect(await h.repo.claim(key, a, meta)).toBe('claimed');
    const receipt = await h.deletion.deleteForIdentity(a);
    expect(receipt.anonymizedPurchaseBindings).toBe(1);
    expect(h.store.docs.get(`purchaseBindings/${sha(key)}`)).toMatchObject({ identityKey: null, rebindEligible: true });
    expect(h.indexDocs()).toEqual([]);
    expect(await h.repo.claim(key, keyOf('d187-droid-new'), meta)).toBe('claimed');
    expect(await h.repo.peekOwner(key)).toBe(keyOf('d187-droid-new'));
    await h.close();
  });
});
