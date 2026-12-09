/**
 * D-189 — iOS Premium ownership review: user-facing reason split and safe
 * handling of DENIED requests (payment core: repository + verify route).
 *
 * Contract under test (verify wire carries ONLY `status` + `reason`):
 *  - pending review       → { unverified, ownership_review_required }
 *  - denied review        → { unverified, ownership_review_denied }     (new)
 *  - transient failure    → { error,      ownership_check_unavailable }
 *  - account being deleted→ { unverified, account_deleted }
 *  - recovered (once)     → { active,     ownership_recovered }         (new)
 *
 * Isolation: the REAL FirestoreEntitlementRepository and the REAL Apple
 * verifier on the in-memory transactional MemoryDocumentStore plus a local
 * query shim. Apple is reached ONLY through the verifier's test seams. No
 * network, no credentials, no Firestore, no App Store, no production.
 * LIMIT: the in-memory store serialises transactions; real Firestore
 * contention is not reproduced. Not device or production evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import { Status } from '@apple/app-store-server-library';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  APPLE_REVIEW_REQUESTER_LIMIT,
  FirestoreEntitlementRepository,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { createAppleStoreVerifier, type AppleSubscriptionSnapshot } from '../src/billing/apple-store.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { MemoryBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import { FirestoreSoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import { billingResult } from '../src/billing/types.js';
import { PRODUCTION_APPLY_ENABLED } from '../src/review/apple-ownership-review-cli.js';
import { signHs256, testConfig } from './helpers.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-221 Z2 — the owner-commerce sweep takes the review identity doc id from a port bound by the
// composition root (unbound → ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds
// or asserts reviewer documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const MONTHLY = 'app.oracly.premium.monthly';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;
const SECRET = 'd189-verify-secret';
const REVIEW = { status: 'unverified', reason: 'ownership_review_required' };
const DENIED = { status: 'unverified', reason: 'ownership_review_denied' };
const UNAVAILABLE = { status: 'error', reason: 'ownership_check_unavailable' };
const DELETED = { status: 'unverified', reason: 'account_deleted' };
const RECOVERED = { status: 'active', reason: 'ownership_recovered' };
const ACTIVE = { status: 'active', reason: 'subscription_active' };
const OPERATOR = createHash('sha256').update('d189-operator-principal').digest('hex');

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const J = (name: string) => `h.${name}.s`;

function uuidFor(identityKey: string): string {
  const h = sha(`uuid\0${identityKey}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const bearer = (sub: string) =>
  `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** MemoryDocumentStore + the slice of a real Firestore the repositories use. */
function shim(store: MemoryDocumentStore, failQueryOn: { collection: string | null }) {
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
      if (failQueryOn.collection === name) throw new Error('injected_query_failure');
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

function harness() {
  const store = new MemoryDocumentStore();
  const failQuery = { collection: null as string | null };
  const tokenSource = { fail: false };
  const firestore = shim(store, failQuery);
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
      {
        appleAccountTokenFor: async (identityKey: string) => {
          if (tokenSource.fail) throw new Error('injected_token_source_failure');
          return uuidFor(identityKey);
        },
      } as never,
    );
    await instance.ready();
    built = instance;
    return instance;
  }
  function purchase(token: string, p: { orig: string; appAccountToken?: string | null }) {
    const payload: Record<string, unknown> = {
      bundleId: BUNDLE,
      productId: MONTHLY,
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
        productId: MONTHLY,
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
  const index = (orig: string) => store.docs.get(`appleSubscriptionOwners/${sha(orig)}`);
  const dump = () => JSON.stringify([...store.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const close = async () => { if (built) await built.close(); };
  return {
    store, repo, deletion, failQuery, tokenSource, app,
    purchase, verify, liveAccountTag, premium, index, dump, close,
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
  return { a, b, orig: `${tag}-orig`, jwsName: `${tag}-jws`, bSub: `${tag}-new` };
}

function decide(orig: string, requester: string, decision: 'grant' | 'deny', extra: Record<string, unknown> = {}) {
  return {
    originalTransactionId: orig,
    requesterIdentityKey: requester,
    decision,
    operatorPrincipalHash: OPERATOR,
    reasonCode: decision === 'grant' ? 'k5_recreated_account' : 'k5_insufficient_proof',
    nowMs: Date.now(),
    dryRun: false,
    appleStatus: 'active' as const,
    orderMatches: true,
    familyShared: false,
    ...extra,
  };
}

function reopenInput(orig: string, requester: string, extra: Record<string, unknown> = {}) {
  return {
    originalTransactionId: orig,
    requesterIdentityKey: requester,
    operatorPrincipalHash: OPERATOR,
    reasonCode: 'k5_new_evidence',
    nowMs: Date.now(),
    dryRun: false,
    ...extra,
  };
}

/** Deleted owner scenario whose requester B has been denied by the operator. */
async function deniedScenario(h: H, tag: string) {
  const s = await deletedOwnerScenario(h, tag);
  expect(await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'deny'))).toEqual({ outcome: 'denied', writes: 1 });
  return s;
}

/** `count` token-less requesters `${tag}-r{i}` presenting their own JWS of one subscription (no owner). */
async function requesters(h: H, tag: string, count: number, orig: string) {
  const out: Array<{ sub: string; key: string; jwsName: string }> = [];
  for (let i = 0; i < count; i += 1) {
    const sub = `${tag}-r${i}`;
    const jwsName = `${tag}-jws-r${i}`;
    h.purchase(jwsName, { orig });
    out.push({ sub, key: keyOf(sub), jwsName });
  }
  return out;
}

const keysOf = (response: Record<string, unknown>) => Object.keys(response).sort();

// ------------------------------------------------- §3 reason split (verify route)

describe('D-189 verify reasons — pending, denied, transient, deleted, recovered', () => {
  it('pending review → ownership_review_required; only status + reason on the wire', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd189-pend');
    const res = await h.verify(s.bSub, s.jwsName);
    expect(res).toEqual(REVIEW);
    expect(keysOf(res)).toEqual(['reason', 'status']);
    await h.close();
  });

  it('denied review → ownership_review_denied (distinct from pending), no entitlement', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-den');
    const res = await h.verify(s.bSub, s.jwsName);
    expect(res).toEqual(DENIED);
    expect(keysOf(res)).toEqual(['reason', 'status']);
    expect(await h.premium(s.b)).toBe(false);
    await h.close();
  });

  it('transient: account UUID source fails → error ownership_check_unavailable (never denied, nothing written)', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-tr1');
    h.purchase('d189-tr1-tok', { orig: s.orig, appAccountToken: uuidFor(s.b) });
    h.tokenSource.fail = true;
    const before = h.dump();
    expect(await h.verify(s.bSub, 'd189-tr1-tok')).toEqual(UNAVAILABLE);
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('transient: ownership store query fails → error ownership_check_unavailable (not a permanent denial)', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-tr2');
    h.failQuery.collection = 'purchaseBindings';
    const before = h.dump();
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(UNAVAILABLE);
    expect(h.dump()).toBe(before);
    h.failQuery.collection = null;
    // Recovers to the stored decision once the store is back.
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(DENIED);
    await h.close();
  });

  it('requester being deleted → account_deleted, nothing written', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd189-del');
    h.store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(s.b)}`, {
      receiptId: accountDeletionReceiptId(s.b), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    const before = h.dump();
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(DELETED);
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('recovered: first verify after the operator grant → ownership_recovered ONCE, then normal active', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd189-rec');
    expect((await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'grant'))).outcome).toBe('granted');
    expect(h.index(s.orig)?.recoveryAcknowledgedAtMs).toBeNull();
    const first = await h.verify(s.bSub, s.jwsName);
    expect(first).toEqual(RECOVERED);
    expect(keysOf(first)).toEqual(['reason', 'status']);
    const ack = h.index(s.orig)?.recoveryAcknowledgedAtMs;
    expect(typeof ack).toBe('number');
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(ACTIVE);
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(ACTIVE);
    expect(h.index(s.orig)?.recoveryAcknowledgedAtMs).toBe(ack);
    expect(await h.premium(s.b)).toBe(true);
    await h.close();
  });

  it('recovered: two concurrent first verifies → exactly one ownership_recovered (idempotent marker)', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd189-reccc');
    expect((await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'grant'))).outcome).toBe('granted');
    const results = await Promise.all([h.verify(s.bSub, s.jwsName), h.verify(s.bSub, s.jwsName)]);
    expect(results.map((r) => r.reason).sort()).toEqual(['ownership_recovered', 'subscription_active']);
    await h.close();
  });

  it('recovery marker is a time or null only — no identity, no hash on it; dry-run grant writes none', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd189-recdry');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'grant', { dryRun: true })))
      .toEqual({ outcome: 'granted', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(h.index(s.orig)?.recoveryAcknowledgedAtMs).toBeUndefined();
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(REVIEW);
    await h.close();
  });
});

// ------------------------------------------------- §4 denied requests

describe('D-189 denied requester — idempotent, bounded, never re-listed', () => {
  it('deny records only the requester hash on the bounded denied list; review list drops it', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-rec1');
    const doc = h.index(s.orig)!;
    expect(doc.deniedRequesterHashes).toEqual([sha(s.b)]);
    expect(doc.reviewRequesterHashes).toEqual([]);
    expect(doc).toMatchObject({ identityKey: null, ownerDeleted: true, reviewState: 'denied', reviewDecision: 'deny' });
    // Never a raw requester identity on the document.
    expect(JSON.stringify(doc)).not.toContain(s.b);
    await h.close();
  });

  it('a repeated claim of the denied requester is NOT re-listed, answers denied, writes nothing', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-rep');
    const before = h.dump();
    for (let i = 0; i < 5; i += 1) {
      expect(await h.verify(s.bSub, s.jwsName)).toEqual(DENIED);
    }
    expect(h.dump()).toBe(before);
    expect(h.index(s.orig)?.reviewRequesterHashes).toEqual([]);
    expect(h.index(s.orig)?.deniedRequesterHashes).toEqual([sha(s.b)]);
    // Repository level: same answer, same no-op.
    expect(await h.repo.claimAppleSubscription(`ios:${J(s.jwsName)}`, s.b, {
      platform: 'ios', productId: MONTHLY, appleOriginalTransactionId: s.orig,
    }, { originalTransactionId: s.orig, tokenProof: 'mismatch', familyShared: false, latestAppAccountToken: uuidFor(s.a) }))
      .toEqual({ outcome: 'review_denied' });
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('a repeated deny decision is idempotent (already_resolved, zero writes, single denied entry)', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-redeny');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'deny')))
      .toEqual({ outcome: 'already_resolved', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(h.index(s.orig)?.deniedRequesterHashes).toEqual([sha(s.b)]);
    await h.close();
  });

  it('a denied requester cannot be granted directly (must be re-opened first)', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-nogrant');
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'grant')))
      .toEqual({ outcome: 'refused', refusal: 'requester_not_in_review', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(await h.premium(s.b)).toBe(false);
    await h.close();
  });

  it('the denied list is bounded (oldest dropped) — no unconditional permanent ban', async () => {
    const h = harness();
    const orig = 'd189-bound-orig';
    const rs = await requesters(h, 'd189-bound', APPLE_REVIEW_REQUESTER_LIMIT + 1, orig);
    const first20 = rs.slice(0, APPLE_REVIEW_REQUESTER_LIMIT);
    for (const r of first20) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    for (const r of first20) {
      expect((await h.repo.resolveAppleOwnershipReview(decide(orig, r.key, 'deny'))).outcome).toBe('denied');
    }
    expect(h.index(orig)?.deniedRequesterHashes).toHaveLength(APPLE_REVIEW_REQUESTER_LIMIT);
    const last = rs[APPLE_REVIEW_REQUESTER_LIMIT];
    expect(await h.verify(last.sub, last.jwsName)).toEqual(REVIEW);
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, last.key, 'deny'))).outcome).toBe('denied');
    const denied = h.index(orig)?.deniedRequesterHashes as string[];
    expect(denied).toHaveLength(APPLE_REVIEW_REQUESTER_LIMIT);
    expect(denied).not.toContain(sha(rs[0].key));
    expect(denied[denied.length - 1]).toBe(sha(last.key));
    // The oldest denied requester is no longer barred: it may be reviewed again.
    expect(await h.verify(rs[0].sub, rs[0].jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(rs[0].key)]);
    await h.close();
  });
});

describe('D-189 review list limit — abuse cannot silently lock out a legitimate requester', () => {
  it('full list: a new requester still gets ownership_review_required and the overflow is counted (no raw id)', async () => {
    const h = harness();
    const orig = 'd189-ovf-orig';
    const rs = await requesters(h, 'd189-ovf', APPLE_REVIEW_REQUESTER_LIMIT + 1, orig);
    for (const r of rs.slice(0, APPLE_REVIEW_REQUESTER_LIMIT)) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toHaveLength(APPLE_REVIEW_REQUESTER_LIMIT);
    expect(h.index(orig)?.reviewOverflowCount ?? 0).toBe(0);
    const late = rs[APPLE_REVIEW_REQUESTER_LIMIT];
    expect(await h.verify(late.sub, late.jwsName)).toEqual(REVIEW);
    const doc = h.index(orig)!;
    expect(doc.reviewRequesterHashes).toHaveLength(APPLE_REVIEW_REQUESTER_LIMIT);
    expect(doc.reviewRequesterHashes).not.toContain(sha(late.key));
    expect(doc.reviewOverflowCount).toBe(1);
    expect(JSON.stringify(doc)).not.toContain(late.key);
    await h.close();
  });

  it('a listed requester claiming again does not grow the list (idempotent) and is not overflow', async () => {
    const h = harness();
    const orig = 'd189-idem-orig';
    const [r] = await requesters(h, 'd189-idem', 1, orig);
    for (let i = 0; i < 4; i += 1) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(r.key)]);
    expect(h.index(orig)?.reviewOverflowCount ?? 0).toBe(0);
    await h.close();
  });

  it('junk fills the list → operator denies junk → the legitimate requester enters, junk never re-enters, grant succeeds', async () => {
    const h = harness();
    const orig = 'd189-junk-orig';
    const junk = await requesters(h, 'd189-junk', APPLE_REVIEW_REQUESTER_LIMIT, orig);
    for (const r of junk) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    const [legit] = await requesters(h, 'd189-legit', 1, orig);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).not.toContain(sha(legit.key));
    // Denied hashes do NOT occupy review slots.
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, junk[0].key, 'deny'))).outcome).toBe('denied');
    expect(await h.verify(junk[0].sub, junk[0].jwsName)).toEqual(DENIED);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toContain(sha(legit.key));
    for (const r of junk.slice(1)) {
      expect((await h.repo.resolveAppleOwnershipReview(decide(orig, r.key, 'deny'))).outcome).toBe('denied');
    }
    for (const r of junk) expect(await h.verify(r.sub, r.jwsName)).toEqual(DENIED);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(legit.key)]);
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, legit.key, 'grant'))).outcome).toBe('granted');
    // No binding existed (token-less requesters): the grant records the owner;
    // the binding is written on the requester's next verify (D-188 design).
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(RECOVERED);
    expect(await h.premium(legit.key)).toBe(true);
    for (const r of junk) expect(await h.premium(r.key)).toBe(false);
    await h.close();
  });
});

// ------------------------------------------------- §4 controlled appeal

describe('D-189 controlled appeal — operator reopen', () => {
  it('reopen moves the denied hash back to review; no automatic transfer; a later grant recovers', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-reo');
    const out = await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b));
    expect(out).toEqual({ outcome: 'reopened', writes: 1 });
    const doc = h.index(s.orig)!;
    expect(doc.deniedRequesterHashes).toEqual([]);
    expect(doc.reviewRequesterHashes).toEqual([sha(s.b)]);
    expect(doc).toMatchObject({ identityKey: null, reviewState: 'needs_review', reviewDecision: 'reopen', reviewOperatorHash: OPERATOR });
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(REVIEW);
    expect(await h.premium(s.b)).toBe(false);
    expect((await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'grant'))).outcome).toBe('granted');
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(RECOVERED);
    expect(await h.verify(s.bSub, s.jwsName)).toEqual(ACTIVE);
    await h.close();
  });

  it('reopen dry-run writes nothing; repeated reopen → already_in_review, zero writes', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-reodry');
    const before = h.dump();
    expect(await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b, { dryRun: true })))
      .toEqual({ outcome: 'reopened', writes: 0 });
    expect(h.dump()).toBe(before);
    expect((await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b))).outcome).toBe('reopened');
    const after = h.dump();
    expect(await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b)))
      .toEqual({ outcome: 'already_in_review', writes: 0 });
    expect(h.dump()).toBe(after);
    await h.close();
  });

  it('reopen refusals: never denied, no record, invalid input, requester deleted, full list', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-reoref');
    expect(await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, keyOf('d189-reoref-stranger'))))
      .toEqual({ outcome: 'refused', refusal: 'requester_not_denied', writes: 0 });
    expect(await h.repo.reopenAppleOwnershipReview(reopenInput('d189-none-orig', s.b)))
      .toEqual({ outcome: 'refused', refusal: 'no_review_record', writes: 0 });
    for (const patch of [
      { operatorPrincipalHash: 'po@example.com' },
      { reasonCode: 'free text' },
      { originalTransactionId: '' },
      { requesterIdentityKey: '' },
      { nowMs: Number.NaN },
      { dryRun: 'no' },
    ]) {
      expect(await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b, patch) as never))
        .toEqual({ outcome: 'refused', refusal: 'invalid_input', writes: 0 });
    }
    // Full review list: the reopen is refused (bound kept), nothing written.
    const rs = await requesters(h, 'd189-reoref-fill', APPLE_REVIEW_REQUESTER_LIMIT, s.orig);
    for (const r of rs) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    const full = h.dump();
    expect(await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b)))
      .toEqual({ outcome: 'refused', refusal: 'review_list_full', writes: 0 });
    expect(h.dump()).toBe(full);
    // Requester being deleted.
    h.store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(s.b)}`, {
      receiptId: accountDeletionReceiptId(s.b), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    expect(await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b)))
      .toEqual({ outcome: 'refused', refusal: 'requester_deleted', writes: 0 });
    await h.close();
  });
});

// ------------------------------------------------- §4 new valid evidence (token)

describe('D-189 new valid evidence — the requester\'s own appAccountToken', () => {
  it('no owner recorded: denied requester\'s own-token purchase → normal token rule → active; denial cleared', async () => {
    const h = harness();
    const orig = 'd189-tok-orig';
    const [r] = await requesters(h, 'd189-tok', 1, orig);
    expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, r.key, 'deny'))).outcome).toBe('denied');
    expect(await h.verify(r.sub, r.jwsName)).toEqual(DENIED);
    h.purchase('d189-tok-own', { orig, appAccountToken: uuidFor(r.key) });
    expect(await h.verify(r.sub, 'd189-tok-own')).toEqual(ACTIVE);
    expect(h.index(orig)).toMatchObject({ identityKey: r.key, proof: 'token' });
    expect(h.index(orig)?.deniedRequesterHashes).toEqual([]);
    expect(await h.premium(r.key)).toBe(true);
    await h.close();
  });

  it('deleted owner recorded: own-token evidence re-opens REVIEW (new evidence), never an automatic transfer', async () => {
    const h = harness();
    const s = await deniedScenario(h, 'd189-tokdel');
    h.purchase('d189-tokdel-own', { orig: s.orig, appAccountToken: uuidFor(s.b) });
    expect(await h.verify(s.bSub, 'd189-tokdel-own')).toEqual(REVIEW);
    const doc = h.index(s.orig)!;
    expect(doc.reviewRequesterHashes).toEqual([sha(s.b)]);
    expect(doc.deniedRequesterHashes).toEqual([]);
    expect(doc.identityKey).toBeNull();
    expect(await h.premium(s.b)).toBe(false);
    await h.close();
  });

  it('legitimate live owner is protected: a denied claimant stays denied, owner and entitlement unchanged', async () => {
    const h = harness();
    const owner = keyOf('d189-own-a');
    const orig = 'd189-own-orig';
    h.purchase('d189-own-a', { orig, appAccountToken: uuidFor(owner) });
    expect(await h.verify('d189-own-a', 'd189-own-a')).toEqual(ACTIVE);
    h.purchase('d189-own-c', { orig });
    expect(await h.verify('d189-own-c', 'd189-own-c')).toEqual(REVIEW);
    const c = keyOf('d189-own-c');
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, c, 'deny'))).outcome).toBe('denied');
    for (let i = 0; i < 3; i += 1) expect(await h.verify('d189-own-c', 'd189-own-c')).toEqual(DENIED);
    expect(h.index(orig)).toMatchObject({ identityKey: owner, proof: 'token' });
    expect(await h.repo.resolveAppleOwnershipReview(decide(orig, c, 'grant')))
      .toEqual({ outcome: 'refused', refusal: 'requester_not_in_review', writes: 0 });
    // Even re-opened, a live owner is never removed.
    expect((await h.repo.reopenAppleOwnershipReview(reopenInput(orig, c))).outcome).toBe('reopened');
    expect(await h.repo.resolveAppleOwnershipReview(decide(orig, c, 'grant')))
      .toEqual({ outcome: 'refused', refusal: 'live_owner', writes: 0 });
    expect(await h.premium(owner)).toBe(true);
    expect(await h.premium(c)).toBe(false);
    // The owner keeps verifying normally.
    expect(await h.verify('d189-own-a', 'd189-own-a')).toEqual(ACTIVE);
    await h.close();
  });
});

// ------------------------------------------------- §3 no disclosure

describe('D-189 no disclosure of other accounts', () => {
  it('every state answers status + reason only; never another account, hash, id or token', async () => {
    const h = harness();
    const s = await deletedOwnerScenario(h, 'd189-leak');
    const seen: Array<Record<string, unknown>> = [];
    seen.push(await h.verify(s.bSub, s.jwsName));
    expect((await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'deny'))).outcome).toBe('denied');
    seen.push(await h.verify(s.bSub, s.jwsName));
    h.tokenSource.fail = true;
    h.purchase('d189-leak-tok', { orig: s.orig, appAccountToken: uuidFor(s.b) });
    seen.push(await h.verify(s.bSub, 'd189-leak-tok'));
    h.tokenSource.fail = false;
    expect((await h.repo.reopenAppleOwnershipReview(reopenInput(s.orig, s.b))).outcome).toBe('reopened');
    h.purchase(s.jwsName, { orig: s.orig, appAccountToken: uuidFor(s.a) });
    expect((await h.repo.resolveAppleOwnershipReview(decide(s.orig, s.b, 'grant'))).outcome).toBe('granted');
    seen.push(await h.verify(s.bSub, s.jwsName));
    seen.push(await h.verify(s.bSub, s.jwsName));
    expect(seen).toEqual([REVIEW, DENIED, UNAVAILABLE, RECOVERED, ACTIVE]);
    const text = JSON.stringify(seen);
    for (const secret of [s.a, s.b, sha(s.a), sha(s.b), s.orig, sha(s.orig), uuidFor(s.a), uuidFor(s.b), J(s.jwsName), OPERATOR]) {
      expect(text).not.toContain(secret);
    }
    for (const r of seen) expect(keysOf(r)).toEqual(['reason', 'status']);
    await h.close();
  });
});

// ------------------------------------------------- regressions / locks

describe('D-189 regressions and locks', () => {
  it('Android verify path is unchanged (active, single owner, no iOS reasons)', async () => {
    const store = new MemoryDocumentStore();
    const firestore = shim(store, { collection: null });
    const repo = new FirestoreEntitlementRepository(firestore as unknown as FirestoreLike);
    const google = {
      configured: true,
      verify: async () => billingResult('active', 'subscription_active'),
    };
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
    const app = Fastify();
    await registerBillingRoutes(app, config, { google }, repo, new MemorySharedWindowStore(), new MemoryBillingAccountTagStore());
    await app.ready();
    const send = async (sub: string) => (await app.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer(sub) })
      .payload({ platform: 'android', productId: MONTHLY, purchaseToken: 'd189-android-token' })
      .end()).json() as Record<string, unknown>;
    expect(await send('d189-and-a')).toEqual(ACTIVE);
    expect(await send('d189-and-a')).toEqual(ACTIVE);
    expect(await send('d189-and-b')).toEqual({ status: 'unverified', reason: 'purchase_bound_to_other_account' });
    expect([...store.docs.keys()].some((k) => k.startsWith('appleSubscriptionOwners/'))).toBe(false);
    await app.close();
  });

  it('production apply lock stays closed', () => {
    expect(PRODUCTION_APPLY_ENABLED).toBe(false);
  });
});
