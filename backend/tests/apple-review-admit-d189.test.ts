/**
 * D-189 P1-DOS — operator `admit` of a requester with purchase evidence when
 * the review list is flooded (stolen JWS presented from many accounts).
 *
 * admitAppleOwnershipRequester: operator decision + fresh Apple read
 * (active) + Order ID match → every OTHER listed hash moves to the bounded
 * denied list, the requester becomes the ONLY listed requester and the
 * review is locked (`reviewLockedUntilMs`, identity-free) so new requesters
 * cannot refill the list. Never a grant (resolve grant is a separate step).
 *
 * Isolation: REAL FirestoreEntitlementRepository + REAL Apple verifier on the
 * in-memory MemoryDocumentStore; Apple only through test seams. No network,
 * no credentials, no Firestore, no production. Not device evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import { Status } from '@apple/app-store-server-library';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  APPLE_DENIED_REQUESTER_LIMIT,
  APPLE_REVIEW_ADMIT_LOCK_MS,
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
import { signHs256, testConfig } from './helpers.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-221 Z2 — the owner-commerce sweep takes the review identity doc id from a port bound by the
// composition root (unbound → ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds
// or asserts reviewer documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const MONTHLY = 'app.oracly.premium.monthly';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;
const SECRET = 'd189-admit-secret';
const REVIEW = { status: 'unverified', reason: 'ownership_review_required' };
const DENIED = { status: 'unverified', reason: 'ownership_review_denied' };
const RECOVERED = { status: 'active', reason: 'ownership_recovered' };
const ACTIVE = { status: 'active', reason: 'subscription_active' };
const OPERATOR = createHash('sha256').update('d189-admit-operator').digest('hex');

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const J = (name: string) => `h.${name}.s`;

function uuidFor(identityKey: string): string {
  const h = sha(`uuid\0${identityKey}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const bearer = (sub: string) =>
  `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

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
      instance, config, { apple }, repo, new MemorySharedWindowStore(), new MemoryBillingAccountTagStore(),
      { appleAccountTokenFor: async (identityKey: string) => uuidFor(identityKey) } as never,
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
  return { store, repo, deletion, purchase, verify, liveAccountTag, premium, index, dump, close };
}

type H = ReturnType<typeof harness>;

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

function admitInput(orig: string, requester: string, extra: Record<string, unknown> = {}) {
  return {
    originalTransactionId: orig,
    requesterIdentityKey: requester,
    operatorPrincipalHash: OPERATOR,
    reasonCode: 'k6_order_evidence',
    nowMs: Date.now(),
    dryRun: false,
    appleStatus: 'active' as const,
    orderMatches: true,
    familyShared: false,
    ...extra,
  };
}

function decide(orig: string, requester: string, decision: 'grant' | 'deny') {
  return {
    originalTransactionId: orig,
    requesterIdentityKey: requester,
    decision,
    operatorPrincipalHash: OPERATOR,
    reasonCode: decision === 'grant' ? 'k6_order_evidence' : 'k6_insufficient_proof',
    nowMs: Date.now(),
    dryRun: false,
    appleStatus: 'active' as const,
    orderMatches: true,
    familyShared: false,
  };
}

/** 20 attacker accounts fill the review list; the legitimate requester overflows. */
async function flooded(h: H, tag: string) {
  const orig = `${tag}-orig`;
  const attackers = await requesters(h, `${tag}-atk`, APPLE_REVIEW_REQUESTER_LIMIT, orig);
  for (const r of attackers) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
  const [legit] = await requesters(h, `${tag}-legit`, 1, orig);
  expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
  expect(h.index(orig)?.reviewRequesterHashes).toHaveLength(APPLE_REVIEW_REQUESTER_LIMIT);
  expect(h.index(orig)?.reviewRequesterHashes).not.toContain(sha(legit.key));
  return { orig, attackers, legit };
}

describe('D-189 P1-DOS admit — flooded review list', () => {
  it('admit: attackers denied, review locked for the admitted hash only; the requester is NOT listed until its own verified claim; no grant', async () => {
    const h = harness();
    const { orig, attackers, legit } = await flooded(h, 'adm1');
    const overflowBefore = h.index(orig)?.reviewOverflowCount as number;
    expect(overflowBefore).toBe(1);
    const nowMs = Date.now();
    const out = await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { nowMs }));
    expect(out).toEqual({ outcome: 'admitted', writes: 1 });
    const doc = h.index(orig)!;
    // P1-ADMIT — admit never lists the requester itself.
    expect(doc.reviewRequesterHashes).toEqual([]);
    expect(doc.reviewAdmittedHash).toBe(sha(legit.key));
    expect([...(doc.deniedRequesterHashes as string[])].sort()).toEqual(attackers.map((r) => sha(r.key)).sort());
    expect(doc.reviewLockedUntilMs).toBe(nowMs + APPLE_REVIEW_ADMIT_LOCK_MS);
    expect(doc).toMatchObject({ identityKey: null, reviewState: 'needs_review', reviewDecision: 'admit', reviewOperatorHash: OPERATOR });
    expect(doc.reviewOverflowCount).toBe(overflowBefore);
    expect(JSON.stringify(doc)).not.toContain(legit.key);
    // admit never grants; the requester's own verified claim lists it.
    expect(await h.premium(legit.key)).toBe(false);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(legit.key)]);
    expect(await h.premium(legit.key)).toBe(false);
    await h.close();
  });

  it('during the lock a NEW attacker account cannot enter the list (review answer, overflow counted); old attackers stay denied', async () => {
    const h = harness();
    const { orig, attackers, legit } = await flooded(h, 'adm2');
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    // P1-ADMIT — the admitted requester enters only by its own verified claim.
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    const overflow = h.index(orig)?.reviewOverflowCount as number;
    const fresh = await requesters(h, 'adm2-new', 3, orig);
    for (const r of fresh) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(legit.key)]);
    expect(h.index(orig)?.reviewOverflowCount).toBe(overflow + 3);
    for (const r of attackers) expect(await h.verify(r.sub, r.jwsName)).toEqual(DENIED);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(legit.key)]);
    // Then the operator grant (separate step) succeeds for the admitted requester.
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, legit.key, 'grant'))).outcome).toBe('granted');
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(RECOVERED);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(ACTIVE);
    expect(await h.premium(legit.key)).toBe(true);
    for (const r of [...attackers, ...fresh]) expect(await h.premium(r.key)).toBe(false);
    await h.close();
  });

  it('moving attackers past the denied bound drops the oldest denied entries and counts them as overflow', async () => {
    const h = harness();
    const orig = 'adm3-orig';
    const early = await requesters(h, 'adm3-early', 5, orig);
    for (const r of early) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    for (const r of early) expect((await h.repo.resolveAppleOwnershipReview(decide(orig, r.key, 'deny'))).outcome).toBe('denied');
    const attackers = await requesters(h, 'adm3-atk', APPLE_REVIEW_REQUESTER_LIMIT, orig);
    for (const r of attackers) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    const [legit] = await requesters(h, 'adm3-legit', 1, orig);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewOverflowCount).toBe(1);
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    const denied = h.index(orig)?.deniedRequesterHashes as string[];
    expect(denied).toHaveLength(APPLE_DENIED_REQUESTER_LIMIT);
    expect([...denied].sort()).toEqual(attackers.map((r) => sha(r.key)).sort());
    expect(h.index(orig)?.reviewOverflowCount).toBe(1 + 5);
    // P1-ADMIT — not listed by the admit itself.
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([]);
    expect(h.index(orig)?.reviewAdmittedHash).toBe(sha(legit.key));
    await h.close();
  });

  it('during the lock a requester with NEW token evidence (own UUID) follows the normal rules', async () => {
    const h = harness();
    const a = keyOf('adm4-old');
    const b = keyOf('adm4-new');
    const orig = 'adm4-orig';
    h.purchase('adm4-jws', { orig, appAccountToken: uuidFor(a) });
    expect(await h.verify('adm4-old', 'adm4-jws')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    h.liveAccountTag(b);
    expect(await h.verify('adm4-new', 'adm4-jws')).toEqual(REVIEW);
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, b))).outcome).toBe('admitted');
    const c = keyOf('adm4-c');
    h.liveAccountTag(c);
    h.purchase('adm4-c', { orig, appAccountToken: uuidFor(c) });
    expect(await h.verify('adm4-c', 'adm4-c')).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(b), sha(c)]);
    // A token-less newcomer is not listed during the lock.
    h.purchase('adm4-d', { orig });
    expect(await h.verify('adm4-d', 'adm4-d')).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(b), sha(c)]);
    expect(await h.premium(c)).toBe(false);
    await h.close();
  });
});

describe('D-189 P1-DOS admit — evidence, refusals, dry-run, idempotency', () => {
  it('no Order ID match / not active / family shared → refused, nothing written', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'adm5');
    const before = h.dump();
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { orderMatches: false })))
      .toEqual({ outcome: 'refused', refusal: 'order_mismatch', writes: 0 });
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { appleStatus: 'other' })))
      .toEqual({ outcome: 'refused', refusal: 'subscription_not_active', writes: 0 });
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { familyShared: true })))
      .toEqual({ outcome: 'refused', refusal: 'family_shared', writes: 0 });
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('a live owner is recorded → refused live_owner, owner unchanged', async () => {
    const h = harness();
    const owner = keyOf('adm6-owner');
    const orig = 'adm6-orig';
    h.purchase('adm6-own', { orig, appAccountToken: uuidFor(owner) });
    expect(await h.verify('adm6-owner', 'adm6-own')).toEqual(ACTIVE);
    h.purchase('adm6-ask', { orig });
    expect(await h.verify('adm6-ask', 'adm6-ask')).toEqual(REVIEW);
    const before = h.dump();
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, keyOf('adm6-ask'))))
      .toEqual({ outcome: 'refused', refusal: 'live_owner', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(h.index(orig)).toMatchObject({ identityKey: owner, proof: 'token' });
    expect(await h.premium(owner)).toBe(true);
    await h.close();
  });

  it('requester deleted / no review record / invalid input → refused', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'adm7');
    expect(await h.repo.admitAppleOwnershipRequester(admitInput('adm7-none', legit.key)))
      .toEqual({ outcome: 'refused', refusal: 'no_review_record', writes: 0 });
    for (const patch of [
      { operatorPrincipalHash: 'po@example.com' },
      { reasonCode: 'free text' },
      { originalTransactionId: '' },
      { requesterIdentityKey: '' },
      { nowMs: Number.NaN },
      { dryRun: 'no' },
      { appleStatus: 'maybe' },
      { orderMatches: 'yes' },
    ]) {
      expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, patch) as never))
        .toEqual({ outcome: 'refused', refusal: 'invalid_input', writes: 0 });
    }
    h.store.docs.set(`accountDeletionReceipts/${accountDeletionReceiptId(legit.key)}`, {
      receiptId: accountDeletionReceiptId(legit.key), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    const before = h.dump();
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key)))
      .toEqual({ outcome: 'refused', refusal: 'requester_deleted', writes: 0 });
    expect(h.dump()).toBe(before);
    await h.close();
  });

  it('dry-run → admitted with zero writes; repeated admit → already_admitted, zero writes', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'adm8');
    const before = h.dump();
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { dryRun: true })))
      .toEqual({ outcome: 'admitted', writes: 0 });
    expect(h.dump()).toBe(before);
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    const after = h.dump();
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key)))
      .toEqual({ outcome: 'already_admitted', writes: 0 });
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { dryRun: true })))
      .toEqual({ outcome: 'already_admitted', writes: 0 });
    expect(h.dump()).toBe(after);
    await h.close();
  });

  it('the lock is identity-free and survives the admitted requester\'s account deletion unchanged', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'adm9');
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    const lock = h.index(orig)?.reviewLockedUntilMs;
    expect(typeof lock).toBe('number');
    await h.deletion.deleteForIdentity(legit.key);
    expect(h.index(orig)?.reviewLockedUntilMs).toBe(lock);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([]);
    await h.close();
  });
});

// ---------------------------------------------- P1-ADMIT — admit is not a transfer

describe('D-189 P1-ADMIT — admit never lists or grants a uid that presented no JWS', () => {
  it('a uid that never presented a JWS: admit → grant refused requester_not_in_review, no entitlement', async () => {
    const h = harness();
    const { orig } = await flooded(h, 'pa1');
    const stranger = keyOf('pa1-stranger');
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, stranger)))
      .toEqual({ outcome: 'admitted', writes: 1 });
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([]);
    const before = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(decide(orig, stranger, 'grant')))
      .toEqual({ outcome: 'refused', refusal: 'requester_not_in_review', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(await h.premium(stranger)).toBe(false);
    await h.close();
  });

  it('admitted requester claims with its own verified JWS → listed → grant granted → recovered', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'pa2');
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    expect(await h.repo.resolveAppleOwnershipReview(decide(orig, legit.key, 'grant')))
      .toEqual({ outcome: 'refused', refusal: 'requester_not_in_review', writes: 0 });
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(legit.key)]);
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, legit.key, 'grant'))).outcome).toBe('granted');
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(RECOVERED);
    expect(await h.premium(legit.key)).toBe(true);
    await h.close();
  });

  it('during the lock any other account (not the admitted hash) cannot enter, even before the admitted one claims', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'pa3');
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    const others = await requesters(h, 'pa3-other', 2, orig);
    for (const r of others) expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([]);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(legit.key)]);
    await h.close();
  });

  it('an admitted requester previously denied leaves the denied list and can enter by its own claim', async () => {
    const h = harness();
    const orig = 'pa4-orig';
    const [r] = await requesters(h, 'pa4', 1, orig);
    expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, r.key, 'deny'))).outcome).toBe('denied');
    expect(await h.verify(r.sub, r.jwsName)).toEqual(DENIED);
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, r.key))).outcome).toBe('admitted');
    expect(h.index(orig)?.deniedRequesterHashes).toEqual([]);
    expect(await h.verify(r.sub, r.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(r.key)]);
    await h.close();
  });
});

describe('D-189 P1-ADMIT / P2 — denying the admitted requester lifts the lock', () => {
  it('admitted + listed requester denied → lock and admitted hash cleared; other accounts may enter again', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'pd1');
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key))).outcome).toBe('admitted');
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(REVIEW);
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, legit.key, 'deny'))).outcome).toBe('denied');
    const doc = h.index(orig)!;
    expect(doc.reviewLockedUntilMs).toBeNull();
    expect(doc.reviewAdmittedHash).toBeNull();
    expect(doc.reviewRequesterHashes).toEqual([]);
    const [next] = await requesters(h, 'pd1-next', 1, orig);
    expect(await h.verify(next.sub, next.jwsName)).toEqual(REVIEW);
    expect(h.index(orig)?.reviewRequesterHashes).toEqual([sha(next.key)]);
    expect(await h.verify(legit.sub, legit.jwsName)).toEqual(DENIED);
    await h.close();
  });

  it('admitted but never-listed requester denied → lock lifted, hash denied; repeat deny idempotent', async () => {
    const h = harness();
    const { orig } = await flooded(h, 'pd2');
    const stranger = keyOf('pd2-stranger');
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, stranger))).outcome).toBe('admitted');
    expect(await h.repo.resolveAppleOwnershipReview(decide(orig, stranger, 'deny'))).toEqual({ outcome: 'denied', writes: 1 });
    const doc = h.index(orig)!;
    expect(doc.reviewLockedUntilMs).toBeNull();
    expect(doc.reviewAdmittedHash).toBeNull();
    expect((doc.deniedRequesterHashes as string[])).toContain(sha(stranger));
    const after = h.dump();
    expect(await h.repo.resolveAppleOwnershipReview(decide(orig, stranger, 'deny')))
      .toEqual({ outcome: 'already_resolved', writes: 0 });
    expect(h.dump()).toBe(after);
    await h.close();
  });

  it('denying ANOTHER requester keeps the lock and the admitted hash', async () => {
    const h = harness();
    const a = keyOf('pd3-old');
    const b = keyOf('pd3-new');
    const orig = 'pd3-orig';
    h.purchase('pd3-jws', { orig, appAccountToken: uuidFor(a) });
    expect(await h.verify('pd3-old', 'pd3-jws')).toEqual(ACTIVE);
    await h.deletion.deleteForIdentity(a);
    h.liveAccountTag(b);
    expect(await h.verify('pd3-new', 'pd3-jws')).toEqual(REVIEW);
    expect((await h.repo.admitAppleOwnershipRequester(admitInput(orig, b))).outcome).toBe('admitted');
    const c = keyOf('pd3-c');
    h.liveAccountTag(c);
    h.purchase('pd3-c', { orig, appAccountToken: uuidFor(c) });
    expect(await h.verify('pd3-c', 'pd3-c')).toEqual(REVIEW);
    const lock = h.index(orig)?.reviewLockedUntilMs;
    expect((await h.repo.resolveAppleOwnershipReview(decide(orig, c, 'deny'))).outcome).toBe('denied');
    expect(h.index(orig)?.reviewLockedUntilMs).toBe(lock);
    expect(h.index(orig)?.reviewAdmittedHash).toBe(sha(b));
    await h.close();
  });

  it('admit dry-run writes nothing (no lock, no admitted hash)', async () => {
    const h = harness();
    const { orig, legit } = await flooded(h, 'pd4');
    const before = h.dump();
    expect(await h.repo.admitAppleOwnershipRequester(admitInput(orig, legit.key, { dryRun: true })))
      .toEqual({ outcome: 'admitted', writes: 0 });
    expect(h.dump()).toBe(before);
    expect(h.index(orig)?.reviewAdmittedHash).toBeUndefined();
    expect(h.index(orig)?.reviewLockedUntilMs).toBeUndefined();
    await h.close();
  });
});
