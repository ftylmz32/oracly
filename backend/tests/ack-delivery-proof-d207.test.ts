/**
 * D-207 — ACK-DELIVERY-STATUS-UNCHECKED: Play acknowledge only for a purchase
 * whose delivery is PROVEN, current status judged separately.
 *
 *  - Durable delivery proof (`deliveredAtMs`, `deliveredIdentityHashes`) is
 *    written by the claim transaction only for an `active` entitlement of a
 *    known product whose kind matches; reflection / RTDN / account-deletion
 *    anonymization never remove it.
 *  - Gate: platform `android` + product + kind required (absent → conflict);
 *    ownership (owner or proven former owner); status `active` / `expired`
 *    → acknowledge, `inactive` → `revoked` (no ack), absent → `missing_status`,
 *    other → `not_entitled`; no proof (every pre-D-207 binding) →
 *    `delivery_unproven` (no ack, no assumption).
 *
 * In-memory only (MemoryDocumentStore + query shim, scripted Play verifier
 * and acknowledge). No Play, no Firestore, no network, no production.
 * Not device or production evidence.
 */
import { createHash } from 'node:crypto';
import type { Firestore } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';

import type { AppConfig } from '../src/config.js';
import { billingResult, type BillingVerifyResult, type PlayAcknowledgeResult } from '../src/billing/types.js';
import {
  DELIVERED_AT_FIELD,
  DELIVERED_IDENTITIES_FIELD,
  FirestoreEntitlementRepository,
  classifyPlayAckDelivery,
  purchaseBindingKey,
  type EntitlementStatusMeta,
  type FirestoreLike,
  type PlayAckWrite,
} from '../src/billing/entitlement-repository.js';
import {
  ackJobId,
  createPremiumAckOutbox,
  recoverPremiumAckDetailed,
  runPremiumAckSweepDetailed,
  settlePremiumPlayAckDetailed,
  type AckJob,
} from '../src/billing/premium-play-ack.js';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { testConfig } from './helpers.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-221 Z2 — the owner-commerce sweep takes the review identity doc id from a port bound by the
// composition root (unbound → ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds
// or asserts reviewer documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const LIFETIME = 'app.oracly.premium.lifetime';
const MONTHLY = 'app.oracly.premium.monthly';
const NOW = 1_800_000_000_000;
const DAY = 86_400_000;
const OWNER = keyOf('d207-owner');
const OTHER = keyOf('d207-other');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const bindingPath = (token: string) => `purchaseBindings/${sha(`android:${token}`)}`;
const jobPath = (token: string) => `billingAckOutbox/${ackJobId('android', token)}`;
const key = (token: string) => purchaseBindingKey('android', token);

function activePlay(): BillingVerifyResult {
  return { ...billingResult('active', 'product_purchased'), acknowledgementPending: true };
}

function durableConfig(): AppConfig {
  return {
    ...testConfig({ FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '', AI_JWT_SECRET: 'd207-secret' }),
    entitlementDurableRequired: true,
    firebaseProjectId: 'd207-project',
    readingTaskQueue: null,
  } as AppConfig;
}

function ackWrite(token: string, identityKey: string, productId = LIFETIME): PlayAckWrite {
  return {
    id: ackJobId('android', token),
    identityKey,
    platform: 'android',
    productId,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: NOW,
    nextAttemptAtMs: NOW,
    status: 'pending',
    lastReason: 'awaiting_ack',
  };
}

function entitlement(
  status: EntitlementStatusMeta['status'],
  kind: EntitlementStatusMeta['kind'] = 'lifetime',
  verifiedAtMs = NOW,
): EntitlementStatusMeta {
  return { status, expiryAtMs: kind === 'subscription' ? NOW + 30 * DAY : null, verifiedAtMs, kind };
}

const meta = (productId = LIFETIME, ent: EntitlementStatusMeta | undefined = entitlement('active')) => ({
  platform: 'android' as const,
  productId,
  ...(ent ? { entitlement: ent } : {}),
});

/** MemoryDocumentStore + the query / batch slice account deletion uses (as D-187). */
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

/** Binding reads (`doc().get()` on purchaseBindings) fail while `failing.on`. */
function bindingReadFlaky(store: MemoryDocumentStore, failing: { on: boolean }): FirestoreLike {
  return {
    collection: (name: string) => {
      const inner = store.collection(name);
      if (name !== 'purchaseBindings') return inner;
      return {
        doc: (id: string) => {
          const r = inner.doc(id) as { path: string; get: () => Promise<never> };
          return {
            path: r.path,
            get: () => (failing.on
              ? Promise.reject(Object.assign(new Error('unavailable'), { code: 14 }))
              : r.get()),
          };
        },
      };
    },
    runTransaction: (fn) => store.runTransaction(fn),
  } as FirestoreLike;
}

function setup(failing?: { on: boolean }) {
  const store = new MemoryDocumentStore();
  const repo = new FirestoreEntitlementRepository(failing ? bindingReadFlaky(store, failing) : store);
  const outbox = createPremiumAckOutbox(durableConfig(), { repository: repo });
  const acks: string[] = [];
  const acknowledge = async (request: { purchaseToken: string }): Promise<PlayAcknowledgeResult> => {
    acks.push(request.purchaseToken);
    return { ok: true, permanent: false, already: false };
  };
  const sweep = (nowMs = NOW) => runPremiumAckSweepDetailed({
    outbox,
    nowMs,
    reverify: async () => activePlay(),
    acknowledge,
  });
  const recover = (token: string) => recoverPremiumAckDetailed({
    outbox, id: ackJobId('android', token), nowMs: NOW, reverify: async () => activePlay(), acknowledge,
  });
  const deletion = new FirestoreAccountDeletionRepository(shim(store) as unknown as Firestore, null, null);
  const bindingDoc = (token: string) => store.docs.get(bindingPath(token)) as Record<string, unknown> | undefined;
  const job = (token: string) => store.docs.get(jobPath(token)) as Record<string, unknown> | undefined;
  /** Seeds a binding exactly as given (pre-D-207 / malformed shapes). */
  const seed = (token: string, data: Record<string, unknown>) => store.docs.set(bindingPath(token), { ...data });
  return { store, repo, outbox, acks, acknowledge, sweep, recover, deletion, bindingDoc, job, seed };
}

/** A pre-D-207 binding: claimed while active, no delivery proof field. */
const legacy = (identityKey: string | null, extra: Record<string, unknown> = {}) => ({
  identityKey,
  platform: 'android',
  productId: LIFETIME,
  transactionId: null,
  status: 'active',
  expiryAtMs: null,
  verifiedAtMs: NOW - DAY,
  kind: 'lifetime',
  ...extra,
});

// ---------------------------------------------------------------------------
// Delivery proof written by the claim transaction
// ---------------------------------------------------------------------------

describe('D-207 — durable delivery proof (claim transaction)', () => {
  it('P01 active claim of a known product → deliveredAtMs + deliveredIdentityHashes [sha(identity)]', async () => {
    const h = setup();
    const before = Date.now();
    expect(await h.repo.claimWithPlayAck(key('p01'), OWNER, meta(), ackWrite('p01', OWNER))).toBe('claimed');
    const b = h.bindingDoc('p01')!;
    expect(b[DELIVERED_IDENTITIES_FIELD]).toEqual([sha(OWNER)]);
    expect(typeof b[DELIVERED_AT_FIELD]).toBe('number');
    expect(b[DELIVERED_AT_FIELD] as number).toBeGreaterThanOrEqual(before);
    // No raw identity in the proof.
    expect(JSON.stringify(b[DELIVERED_IDENTITIES_FIELD])).not.toContain(OWNER);
  });

  it('P02 proof ONLY while active + known product + matching kind (Android): never for non-active, mismatch, unknown, no snapshot, iOS', async () => {
    const h = setup();
    const cases: Array<[string, ReturnType<typeof meta> | Record<string, unknown>]> = [
      ['p02-expired', meta(LIFETIME, entitlement('expired'))],
      ['p02-inactive', meta(LIFETIME, entitlement('inactive'))],
      ['p02-pending', meta(LIFETIME, entitlement('pending'))],
      ['p02-kind', meta(MONTHLY, entitlement('active', 'lifetime'))],
      ['p02-unknown', meta('app.oracly.unknown', entitlement('active'))],
      ['p02-nosnap', { platform: 'android', productId: LIFETIME }],
    ];
    for (const [token, m] of cases) {
      await h.repo.claim(key(token), OWNER, m as never);
      const b = h.bindingDoc(token)!;
      expect(b, token).toBeDefined();
      expect(b[DELIVERED_AT_FIELD], token).toBeUndefined();
      expect(b[DELIVERED_IDENTITIES_FIELD], token).toBeUndefined();
    }
    const iosKey = purchaseBindingKey('ios', 'p02-ios');
    await h.repo.claim(iosKey, OWNER, { platform: 'ios', productId: MONTHLY, entitlement: entitlement('active', 'subscription') });
    const ios = h.store.docs.get(`purchaseBindings/${sha(iosKey)}`)!;
    expect(ios[DELIVERED_AT_FIELD]).toBeUndefined();
  });

  it('P03 owner re-verify: older snapshot adds no proof; newer active one upgrades a legacy binding; deliveredAtMs keeps the oldest', async () => {
    const h = setup();
    h.seed('p03', legacy(OWNER, { verifiedAtMs: NOW }));
    expect(await h.repo.claim(key('p03'), OWNER, meta(LIFETIME, entitlement('active', 'lifetime', NOW - 1)))).toBe('already_owned');
    expect(h.bindingDoc('p03')![DELIVERED_AT_FIELD]).toBeUndefined();
    expect(await h.repo.claim(key('p03'), OWNER, meta(LIFETIME, entitlement('active', 'lifetime', NOW + 1)))).toBe('already_owned');
    const first = h.bindingDoc('p03')![DELIVERED_AT_FIELD] as number;
    expect(typeof first).toBe('number');
    h.store.docs.set(bindingPath('p03'), { ...h.bindingDoc('p03')!, [DELIVERED_AT_FIELD]: 5 });
    await h.repo.claim(key('p03'), OWNER, meta(LIFETIME, entitlement('active', 'lifetime', NOW + 2)));
    expect(h.bindingDoc('p03')![DELIVERED_AT_FIELD]).toBe(5);
    expect(h.bindingDoc('p03')![DELIVERED_IDENTITIES_FIELD]).toEqual([sha(OWNER)]);
  });

  it('P04 recordStatus (reflection / RTDN) to inactive or expired never removes the proof', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('p04'), OWNER, meta(), ackWrite('p04', OWNER));
    const proof = { at: h.bindingDoc('p04')![DELIVERED_AT_FIELD], ids: h.bindingDoc('p04')![DELIVERED_IDENTITIES_FIELD] };
    expect(await h.repo.recordStatus(key('p04'), OWNER, entitlement('inactive', 'lifetime', NOW + 1))).toBe('recorded');
    expect(h.bindingDoc('p04')).toMatchObject({ status: 'inactive', [DELIVERED_AT_FIELD]: proof.at, [DELIVERED_IDENTITIES_FIELD]: proof.ids });
    expect(await h.repo.recordStatus(key('p04'), OWNER, entitlement('expired', 'lifetime', NOW + 2))).toBe('recorded');
    expect(h.bindingDoc('p04')).toMatchObject({ status: 'expired', [DELIVERED_AT_FIELD]: proof.at, [DELIVERED_IDENTITIES_FIELD]: proof.ids });
  });

  it('P05 rebind of an anonymized binding keeps the deleted identity proof and adds the new one; deliveredAtMs unchanged', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('p05'), OWNER, meta(), ackWrite('p05', OWNER));
    const at = h.bindingDoc('p05')![DELIVERED_AT_FIELD];
    await h.deletion.deleteForIdentity(OWNER);
    expect(await h.repo.claim(key('p05'), OTHER, meta())).toBe('claimed');
    expect(h.bindingDoc('p05')).toMatchObject({
      identityKey: OTHER,
      [DELIVERED_AT_FIELD]: at,
      [DELIVERED_IDENTITIES_FIELD]: [sha(OWNER), sha(OTHER)],
    });
    // The deleted identity's job is still acknowledged (history + proof).
    await h.sweep();
    expect(h.acks).toEqual(['p05']);
  });
});

// ---------------------------------------------------------------------------
// Gate decisions (sweep)
// ---------------------------------------------------------------------------

describe('D-207 — gate: delivered proof + current status', () => {
  it('G01 delivered (proof) + active → acknowledged once; ack path writes no binding', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('g01'), OWNER, meta(), ackWrite('g01', OWNER));
    const before = { ...h.bindingDoc('g01')! };
    await h.sweep();
    await h.sweep();
    expect(h.acks).toEqual(['g01']);
    expect(h.job('g01')).toMatchObject({ status: 'done' });
    expect(h.bindingDoc('g01')).toEqual(before);
  });

  it('G02 delivered (proof) + current status expired, fresh Play active → acknowledged (delivered purchase not pushed to refund)', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('g02'), OWNER, meta(MONTHLY, entitlement('active', 'subscription')), ackWrite('g02', OWNER, MONTHLY));
    await h.repo.recordStatus(key('g02'), OWNER, entitlement('expired', 'subscription', NOW + 1));
    await h.sweep();
    expect(h.acks).toEqual(['g02']);
  });

  it('G03 delivered (proof) + current status inactive (refund / cancel / revoke) → NO ack, closed stalled `delivery_revoked` (not like expired)', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('g03'), OWNER, meta(), ackWrite('g03', OWNER));
    await h.repo.recordStatus(key('g03'), OWNER, entitlement('inactive', 'lifetime', NOW + 1));
    const run = await h.sweep();
    expect(h.acks).toEqual([]);
    expect(run.tally).toMatchObject({ done: 0, closed: 1 });
    expect(h.job('g03')).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'delivery_unproven', lastFailure: 'delivery_revoked' });
    await h.sweep(NOW + DAY);
    expect(h.acks).toEqual([]);
  });

  it('G04 status absent → `missing_status`, NO ack (recoverable stall)', async () => {
    const h = setup();
    const { status: _s, ...noStatus } = legacy(OWNER, { [DELIVERED_AT_FIELD]: NOW, [DELIVERED_IDENTITIES_FIELD]: [sha(OWNER)] });
    h.seed('g04', noStatus);
    await h.outbox.enqueue(ackWrite('g04', OWNER) as AckJob);
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('g04')).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'delivery_missing_status' });
  });

  it('G05 pre-D-207 binding (active, owner, no proof) → `delivery_unproven`, NO ack, no assumption written', async () => {
    const h = setup();
    h.seed('g05', legacy(OWNER));
    await h.outbox.enqueue(ackWrite('g05', OWNER) as AckJob);
    const before = { ...h.bindingDoc('g05')! };
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('g05')).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'delivery_delivery_unproven' });
    expect(h.bindingDoc('g05')).toEqual(before);
  });

  it('G06 platform or productId absent → conflict, NO ack', async () => {
    const h = setup();
    const proof = { [DELIVERED_AT_FIELD]: NOW, [DELIVERED_IDENTITIES_FIELD]: [sha(OWNER)] };
    const { platform: _p, ...noPlatform } = legacy(OWNER, proof);
    const { productId: _q, ...noProduct } = legacy(OWNER, proof);
    h.seed('g06-p', noPlatform);
    h.seed('g06-q', noProduct);
    await h.outbox.enqueue(ackWrite('g06-p', OWNER) as AckJob);
    await h.outbox.enqueue(ackWrite('g06-q', OWNER) as AckJob);
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('g06-p')).toMatchObject({ status: 'closed', lastFailure: 'delivery_conflict' });
    expect(h.job('g06-q')).toMatchObject({ status: 'closed', lastFailure: 'delivery_conflict' });
  });

  it('G07 product / kind mismatch → conflict, NO ack', async () => {
    const h = setup();
    const proof = { [DELIVERED_AT_FIELD]: NOW, [DELIVERED_IDENTITIES_FIELD]: [sha(OWNER)] };
    h.seed('g07-k', legacy(OWNER, { ...proof, kind: 'subscription' }));
    h.seed('g07-p', legacy(OWNER, { ...proof, productId: MONTHLY }));
    await h.outbox.enqueue(ackWrite('g07-k', OWNER) as AckJob);
    await h.outbox.enqueue(ackWrite('g07-p', OWNER) as AckJob);
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('g07-k')).toMatchObject({ lastFailure: 'delivery_conflict' });
    expect(h.job('g07-p')).toMatchObject({ lastFailure: 'delivery_conflict' });
  });

  it('G08 proof of ANOTHER identity only → delivery_unproven, NO ack', async () => {
    const h = setup();
    h.seed('g08', legacy(OWNER, { [DELIVERED_AT_FIELD]: NOW, [DELIVERED_IDENTITIES_FIELD]: [sha(OTHER)] }));
    await h.outbox.enqueue(ackWrite('g08', OWNER) as AckJob);
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('g08')).toMatchObject({ lastFailure: 'delivery_delivery_unproven' });
  });

  it('G09 other current status (pending / error / unknown) → not_entitled, NO ack', async () => {
    const h = setup();
    h.seed('g09', legacy(OWNER, { status: 'pending', [DELIVERED_AT_FIELD]: NOW, [DELIVERED_IDENTITIES_FIELD]: [sha(OWNER)] }));
    await h.outbox.enqueue(ackWrite('g09', OWNER) as AckJob);
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('g09')).toMatchObject({ lastFailure: 'delivery_not_entitled' });
  });

  it('G10 binding read fails → NO ack, existing failure + backoff; next due sweep → acknowledged once', async () => {
    const failing = { on: false };
    const h = setup(failing);
    await h.repo.claimWithPlayAck(key('g10'), OWNER, meta(), ackWrite('g10', OWNER));
    failing.on = true;
    await h.sweep();
    expect(h.acks).toEqual([]);
    const job = h.job('g10') as unknown as AckJob;
    expect(job).toMatchObject({ status: 'pending', attempts: 1, lastReason: 'delivery_check_unavailable' });
    failing.on = false;
    await h.sweep(job.nextAttemptAtMs);
    expect(h.acks).toEqual(['g10']);
  });
});

// ---------------------------------------------------------------------------
// Account deletion (real FirestoreAccountDeletionRepository on the memory store)
// ---------------------------------------------------------------------------

describe('D-207 — deleted account', () => {
  it('D01 deletion anonymization keeps the proof; anonymized binding + proof + hash → acknowledged; owner never written back', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('d01'), OWNER, meta(), ackWrite('d01', OWNER));
    const proof = { at: h.bindingDoc('d01')![DELIVERED_AT_FIELD], ids: h.bindingDoc('d01')![DELIVERED_IDENTITIES_FIELD] };
    const receipt = await h.deletion.deleteForIdentity(OWNER);
    expect(receipt.status).toBe('accepted');
    expect(h.bindingDoc('d01')).toMatchObject({
      identityKey: null,
      rebindEligible: true,
      previousOwnerHash: sha(OWNER),
      [DELIVERED_AT_FIELD]: proof.at,
      [DELIVERED_IDENTITIES_FIELD]: proof.ids,
    });
    await h.sweep();
    expect(h.acks).toEqual(['d01']);
    expect(h.bindingDoc('d01')).toMatchObject({ identityKey: null, rebindEligible: true });
  });

  it('D02 anonymized pre-D-207 binding (no proof) → NO ack (delivery_unproven)', async () => {
    const h = setup();
    h.seed('d02', legacy(null, { rebindEligible: true, previousOwnerHash: sha(OWNER), ownerHistoryHashes: [sha(OWNER)] }));
    await h.outbox.enqueue(ackWrite('d02', OWNER) as AckJob);
    await h.sweep();
    expect(h.acks).toEqual([]);
    expect(h.job('d02')).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'delivery_delivery_unproven' });
  });
});

// ---------------------------------------------------------------------------
// Settle (verify route) and recover share the gate
// ---------------------------------------------------------------------------

describe('D-207 — settle and recover', () => {
  it('S01 settle right after the claim transaction (proof committed) → acknowledged', async () => {
    const h = setup();
    await h.repo.claimWithPlayAck(key('s01'), OWNER, meta(), ackWrite('s01', OWNER));
    const settled = await settlePremiumPlayAckDetailed({
      request: { platform: 'android', productId: LIFETIME, purchaseToken: 's01' },
      result: activePlay(),
      identityKey: OWNER,
      outbox: h.outbox,
      acknowledge: h.acknowledge,
      nowMs: NOW,
    });
    expect(settled.outcome).toBe('acknowledged');
    expect(h.acks).toEqual(['s01']);
  });

  it('R01 recover: revoked / unproven → stalled (released, recoverable), no ack; proven → done', async () => {
    const h = setup();
    const stall = (token: string) => {
      h.store.docs.set(jobPath(token), { ...(h.job(token) ?? ackWrite(token, OWNER)), status: 'closed', recoverable: true, lastReason: 'deadline' });
    };
    await h.repo.claimWithPlayAck(key('r01-rev'), OWNER, meta(), ackWrite('r01-rev', OWNER));
    await h.repo.recordStatus(key('r01-rev'), OWNER, entitlement('inactive', 'lifetime', NOW + 1));
    stall('r01-rev');
    expect((await h.recover('r01-rev')).outcome).toBe('stalled');
    expect(h.job('r01-rev')).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'recover_delivery_revoked' });

    h.seed('r01-old', legacy(OWNER));
    stall('r01-old');
    expect((await h.recover('r01-old')).outcome).toBe('stalled');
    expect(h.job('r01-old')).toMatchObject({ lastFailure: 'recover_delivery_delivery_unproven' });
    expect(h.acks).toEqual([]);

    await h.repo.claimWithPlayAck(key('r01-ok'), OWNER, meta(), ackWrite('r01-ok', OWNER));
    stall('r01-ok');
    expect((await h.recover('r01-ok')).outcome).toBe('done');
    expect(h.acks).toEqual(['r01-ok']);
  });
});

describe('D-207 — classification table', () => {
  it('C01 pure classification', () => {
    const job = { identityKey: OWNER, productId: LIFETIME };
    const proof = { [DELIVERED_AT_FIELD]: NOW, [DELIVERED_IDENTITIES_FIELD]: [sha(OWNER)] };
    expect(classifyPlayAckDelivery(legacy(OWNER, proof), job)).toBe('delivered');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, status: 'expired' }), job)).toBe('delivered');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, status: 'inactive' }), job)).toBe('revoked');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, status: 'error' }), job)).toBe('not_entitled');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, status: null }), job)).toBe('missing_status');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, kind: null }), job)).toBe('missing_status');
    expect(classifyPlayAckDelivery(legacy(OWNER), job)).toBe('delivery_unproven');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, [DELIVERED_AT_FIELD]: 'x' }), job)).toBe('delivery_unproven');
    expect(classifyPlayAckDelivery(legacy(OWNER, { ...proof, platform: null }), job)).toBe('conflict');
    expect(classifyPlayAckDelivery(legacy(OWNER, proof), { identityKey: OWNER, productId: 'app.oracly.unknown' })).toBe('conflict');
    // Conflict wins over status / proof (revoked binding of another owner is a conflict).
    expect(classifyPlayAckDelivery(legacy(OTHER, { ...proof, status: 'inactive' }), job)).toBe('conflict');
  });
});
