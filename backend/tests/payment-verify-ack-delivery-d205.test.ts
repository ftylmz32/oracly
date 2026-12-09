/**
 * D-205 — Play payment fixes.
 *  §3 RECOVERY-PLAY-VERIFY-TRANSIENT: a failed / non-definitive Play verify in
 *     the RTDN uncommitted-purchase recovery is `retryable` (G10B 503), never
 *     `unowned`; a definitive Play answer keeps the existing `unowned`.
 *  §2 delivery gate: a Play acknowledge is sent only for a purchase whose
 *     delivery is proven by its committed binding (active owner, or the job
 *     identity's binding anonymized by account deletion). No / conflicting
 *     binding → no acknowledge, job stalled; a failed binding read →
 *     existing failure + backoff. The ack path never writes a binding.
 *
 * In-memory only (MemoryDocumentStore, scripted Play verifier and
 * acknowledge). No Play, no Firestore, no network. Not production evidence.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import type { AppConfig } from '../src/config.js';
import { billingResult, type BillingVerifyResult, type PlayAcknowledgeResult } from '../src/billing/types.js';
import { MemoryBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import {
  PremiumRecoveryRetryableError,
  recoverUncommittedPremiumPurchase,
} from '../src/billing/premium-purchase-recovery.js';
import {
  FirestoreEntitlementRepository,
  classifyPlayAckDelivery,
  purchaseBindingKey,
  type FirestoreLike,
  type PlayAckWrite,
} from '../src/billing/entitlement-repository.js';
import {
  FailClosedPremiumAckOutbox,
  MemoryPlayAckOutbox,
  ackJobId,
  createPremiumAckOutbox,
  recoverPremiumAckDetailed,
  runPremiumAckSweepDetailed,
  settlePremiumPlayAckDetailed,
  type AckJob,
  type PremiumAckOutbox,
} from '../src/billing/premium-play-ack.js';
import { handlePlayNotification, type FortuneNotificationDeps } from '../src/billing/fortune-pack-notifications.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { testConfig } from './helpers-core.js';

const LIFETIME = 'app.oracly.premium.lifetime';
const NOW = 1_800_000_000_000;
const SUBJECT = 'd205-firebase-user';
const TAG = createHash('sha256').update(SUBJECT).digest('hex');
const OWNER = keyOf(SUBJECT);
const OTHER = keyOf('d205-other-user');
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const bindingPath = (token: string) => `purchaseBindings/${sha(`android:${token}`)}`;
const jobPath = (token: string) => `billingAckOutbox/${ackJobId('android', token)}`;
const bindingDocs = (store: MemoryDocumentStore) =>
  [...store.docs.entries()].filter(([p]) => p.startsWith('purchaseBindings/')).map(([p, d]) => [p, { ...d }]);

function activePlay(): BillingVerifyResult {
  return { ...billingResult('active', 'product_purchased'), acknowledgementPending: true, playAccountTag: TAG };
}

function durableConfig(): AppConfig {
  return {
    ...testConfig({ FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '', AI_JWT_SECRET: 'd205-secret' }),
    entitlementDurableRequired: true,
    firebaseProjectId: 'd205-project',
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

const meta = (productId = LIFETIME) => ({
  platform: 'android' as const,
  productId,
  entitlement: { status: 'active' as const, expiryAtMs: null, verifiedAtMs: NOW, kind: 'lifetime' as const },
});

/** Binding reads (`doc().get()` on purchaseBindings) fail while `failing.on`. */
function bindingReadFlaky(store: MemoryDocumentStore, failing: { on: boolean }): FirestoreLike {
  return {
    collection: (name: string) => {
      const inner = store.collection(name);
      if (name !== 'purchaseBindings') return inner;
      return {
        doc: (id: string) => {
          const ref = inner.doc(id) as { path: string; get: () => Promise<never> };
          return {
            path: ref.path,
            get: () => (failing.on
              ? Promise.reject(Object.assign(new Error('unavailable'), { code: 14 }))
              : ref.get()),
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
  return { store, repo, outbox, acks, acknowledge, sweep };
}

/** Same fields account-deletion.ts writes on an owned binding (anonymization). */
function anonymize(store: MemoryDocumentStore, token: string, identityKey: string) {
  const path = bindingPath(token);
  const current = store.docs.get(path)!;
  store.docs.set(path, {
    ...current,
    identityKey: null,
    rebindEligible: true,
    previousOwnerHash: sha(identityKey),
    ownerHistoryHashes: [sha(identityKey)],
  });
}

async function tagsFor(identityKey: string) {
  const tags = new MemoryBillingAccountTagStore();
  await tags.remember({ tag: TAG, subject: SUBJECT, identityKey, atMs: 1 });
  return tags;
}

// ---------------------------------------------------------------------------
// §3 RECOVERY-PLAY-VERIFY-TRANSIENT
// ---------------------------------------------------------------------------

describe('D-205 §3 — recovery: transient Play verify is retryable, never unowned', () => {
  async function recover(verify: () => Promise<BillingVerifyResult>) {
    const claims: string[] = [];
    let sweeps = 0;
    const outcome = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'v-t',
      productId: LIFETIME,
      peekOwner: async () => null,
      tags: await tagsFor(OWNER),
      verify,
      claim: async (key) => { claims.push(key); return 'claimed'; },
      claimWithPlayAck: async (key) => { claims.push(key); return 'claimed'; },
      sweep: async () => { sweeps += 1; },
      nowMs: NOW,
    });
    return { outcome, claims, sweeps };
  }

  it('V01 verify throws → retryable; nothing claimed or swept', async () => {
    const r = await recover(async () => { throw new Error('socket hang up'); });
    expect(r).toEqual({ outcome: 'retryable', claims: [], sweeps: 0 });
  });

  it('V02 verify `error` (provider / 5xx / 429 / 401 / 403) → retryable; nothing claimed', async () => {
    for (const reason of ['provider_unavailable', 'play_http_503', 'play_http_429', 'play_http_401', 'play_http_403', 'play_http_400']) {
      const r = await recover(async () => billingResult('error', reason));
      expect(r, reason).toEqual({ outcome: 'retryable', claims: [], sweeps: 0 });
    }
  });

  it('V03 non-definitive `unverified` (not configured / unknown state / missing expiry) → retryable', async () => {
    for (const reason of ['provider_not_configured', 'unknown_purchase_state', 'unknown_subscription_state', 'missing_expiry']) {
      const r = await recover(async () => billingResult('unverified', reason));
      expect(r, reason).toEqual({ outcome: 'retryable', claims: [], sweeps: 0 });
    }
  });

  it('V04 definitive Play answers keep the existing `unowned` (no claim, no sweep)', async () => {
    const definitive: BillingVerifyResult[] = [
      billingResult('inactive', 'not_found'),
      billingResult('inactive', 'product_canceled'),
      billingResult('inactive', 'subscription_state_pending_purchase_canceled'),
      billingResult('inactive', 'subscription_state_on_hold'),
      billingResult('expired', 'subscription_expired'),
      billingResult('unverified', 'product_mismatch'),
      billingResult('unverified', 'unknown_product'),
    ];
    for (const result of definitive) {
      const r = await recover(async () => result);
      expect(r, result.reason).toEqual({ outcome: 'unowned', claims: [], sweeps: 0 });
    }
  });

  it('V05 pending and active are unchanged', async () => {
    expect((await recover(async () => billingResult('pending', 'product_pending'))).outcome).toBe('pending');
    const active = await recover(async () => activePlay());
    expect(active.outcome).toBe('claimed');
    expect(active.claims).toEqual([purchaseBindingKey('android', 'v-t')]);
    expect(active.sweeps).toBe(1);
  });

  it('V06 RTDN handler: transient verify → 503 (reflect not called); redelivery with Play healthy → 2xx, ONE binding, ONE ack job', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    const tags = await tagsFor(OWNER);
    let play: BillingVerifyResult = billingResult('error', 'play_http_503');
    let reflects = 0;
    const deps = {
      enabled: false,
      ledger: null,
      verifier: { verify: async () => ({ kind: 'unavailable', reason: 'unused' }) },
      playPackageName: 'app.oracly',
      appleBundleId: null,
      appleEnvironment: null,
      premiumProductIds: new Set([LIFETIME]),
      fortuneProductIds: new Set<string>(),
      authorizePlayPush: async () => true,
      verifyAppleNotification: async () => ({ ok: false as const, reason: 'signature_invalid' as const }),
      // Same mapping as server.ts onPremiumPurchase.
      onPremiumPurchase: async (token: string) => {
        const outcome = await recoverUncommittedPremiumPurchase({
          purchaseToken: token,
          productId: LIFETIME,
          peekOwner: (key) => repo.peekOwner(key),
          tags,
          verify: async () => play,
          claim: (key, identity, m) => repo.claim(key, identity, m),
          claimWithPlayAck: repo.claimWithPlayAck.bind(repo),
          sweep: async () => undefined,
          nowMs: NOW,
        });
        if (outcome === 'retryable') throw new PremiumRecoveryRetryableError();
      },
      reflectPremium: async () => { reflects += 1; return { result: 'unowned' } as never; },
    } as unknown as FortuneNotificationDeps;
    const notice = () => ({
      message: {
        messageId: `d205-${Math.random()}`,
        data: Buffer.from(JSON.stringify({
          packageName: 'app.oracly',
          eventTimeMillis: String(NOW),
          oneTimeProductNotification: { version: '1.0', notificationType: 1, purchaseToken: 'v06-t', sku: LIFETIME },
        })).toString('base64'),
      },
    });
    const first = await handlePlayNotification(deps, 'Bearer t', notice());
    expect(first.http).toBe(503);
    expect(first.body).toEqual({ status: 'pending', reason: 'premium_retry_recovery_unavailable' });
    expect(reflects).toBe(0);
    expect(store.docs.has(bindingPath('v06-t'))).toBe(false);
    expect(store.docs.has(jobPath('v06-t'))).toBe(false);
    play = activePlay();
    const second = await handlePlayNotification(deps, 'Bearer t', notice());
    expect(second.http).toBe(200);
    expect(store.docs.get(bindingPath('v06-t'))).toMatchObject({ identityKey: OWNER });
    expect(store.docs.get(jobPath('v06-t'))).toMatchObject({ identityKey: OWNER, status: 'pending' });
  });
});

// ---------------------------------------------------------------------------
// §2 delivery gate before Play acknowledge
// ---------------------------------------------------------------------------

describe('D-205 §2 — sweep: acknowledge only a delivered purchase', () => {
  it('A01 binding of the job identity (claim transaction) → acknowledged once', async () => {
    const { repo, store, acks, sweep } = setup();
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'a01-t'), OWNER, meta(), ackWrite('a01-t', OWNER))).toBe('claimed');
    const before = bindingDocs(store);
    const run = await sweep();
    expect(acks).toEqual(['a01-t']);
    expect(run.tally).toMatchObject({ done: 1, closed: 0 });
    expect(store.docs.get(jobPath('a01-t'))).toMatchObject({ status: 'done', lastReason: 'acknowledged' });
    expect(bindingDocs(store)).toEqual(before); // the ack path writes no binding
  });

  it('A02 binding anonymized by account deletion (delivered before deletion) → acknowledged; binding stays ownerless', async () => {
    const { repo, store, acks, sweep } = setup();
    await repo.claimWithPlayAck(purchaseBindingKey('android', 'a02-t'), OWNER, meta(), ackWrite('a02-t', OWNER));
    anonymize(store, 'a02-t', OWNER);
    const before = bindingDocs(store);
    await sweep();
    expect(acks).toEqual(['a02-t']);
    expect(store.docs.get(jobPath('a02-t'))).toMatchObject({ status: 'done' });
    // (c) the deleted account regains nothing: no owner written back.
    expect(store.docs.get(bindingPath('a02-t'))).toMatchObject({ identityKey: null, rebindEligible: true });
    expect(bindingDocs(store)).toEqual(before);
  });

  it('A03 anonymized binding rebound to a new account after the job identity was deleted → acknowledged (history proof)', async () => {
    const { repo, store, acks, sweep } = setup();
    await repo.claimWithPlayAck(purchaseBindingKey('android', 'a03-t'), OWNER, meta(), ackWrite('a03-t', OWNER));
    anonymize(store, 'a03-t', OWNER);
    expect(await repo.claim(purchaseBindingKey('android', 'a03-t'), OTHER, meta())).toBe('claimed');
    expect(store.docs.get(jobPath('a03-t'))).toMatchObject({ identityKey: OWNER, status: 'pending' });
    await sweep();
    expect(acks).toEqual(['a03-t']);
  });

  it('A04 no binding → NO acknowledge; job closed as stalled (recoverable, visible), attention counted', async () => {
    const { outbox, store, acks, sweep } = setup();
    await outbox.enqueue(ackWrite('a04-t', OWNER) as AckJob);
    const run = await sweep();
    expect(acks).toEqual([]);
    expect(run.tally).toMatchObject({ done: 0, closed: 1, attention: 1 });
    expect(store.docs.get(jobPath('a04-t'))).toMatchObject({
      status: 'closed', recoverable: true, lastReason: 'delivery_unproven', lastFailure: 'delivery_missing', leaseOwner: null,
    });
    expect(store.docs.has(bindingPath('a04-t'))).toBe(false); // nothing written
    // A later sweep never retries a stalled job automatically.
    await sweep(NOW + 24 * 60 * 60 * 1000);
    expect(acks).toEqual([]);
  });

  it('A05 binding read fails → NO acknowledge; existing failure + backoff; next due sweep with storage back → acknowledged once', async () => {
    const failing = { on: false };
    const { repo, store, acks, sweep } = setup(failing);
    await repo.claimWithPlayAck(purchaseBindingKey('android', 'a05-t'), OWNER, meta(), ackWrite('a05-t', OWNER));
    failing.on = true;
    const run = await sweep();
    expect(acks).toEqual([]);
    expect(run.tally).toMatchObject({ done: 0, closed: 0, pending: 1 });
    const job = store.docs.get(jobPath('a05-t')) as AckJob;
    expect(job).toMatchObject({ status: 'pending', attempts: 1, lastReason: 'delivery_check_unavailable' });
    expect(job.nextAttemptAtMs).toBeGreaterThan(NOW);
    failing.on = false;
    await sweep(job.nextAttemptAtMs);
    expect(acks).toEqual(['a05-t']);
    expect(store.docs.get(jobPath('a05-t'))).toMatchObject({ status: 'done' });
  });

  it('A06 binding owned by another live identity without history → NO acknowledge (conflict)', async () => {
    const { repo, outbox, store, acks, sweep } = setup();
    expect(await repo.claim(purchaseBindingKey('android', 'a06-t'), OTHER, meta())).toBe('claimed');
    await outbox.enqueue(ackWrite('a06-t', OWNER) as AckJob);
    await sweep();
    expect(acks).toEqual([]);
    expect(store.docs.get(jobPath('a06-t'))).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'delivery_conflict' });
  });

  it('A07 job / binding token conflict (job id names another token) → NO acknowledge', async () => {
    const { repo, outbox, store, acks, sweep } = setup();
    await repo.claim(purchaseBindingKey('android', 'a07-x'), OWNER, meta());
    await repo.claim(purchaseBindingKey('android', 'a07-y'), OWNER, meta());
    // Job document of token X carrying token Y.
    await outbox.enqueue({ ...ackWrite('a07-x', OWNER), purchaseToken: 'a07-y' } as AckJob);
    await sweep();
    expect(acks).toEqual([]);
    expect(store.docs.get(jobPath('a07-x'))).toMatchObject({ status: 'closed', lastFailure: 'delivery_conflict' });
  });

  it('A08 product conflict and anonymized binding of a DIFFERENT deleted identity → NO acknowledge', async () => {
    const { repo, outbox, store, acks, sweep } = setup();
    await repo.claim(purchaseBindingKey('android', 'a08-p'), OWNER, meta());
    await outbox.enqueue(ackWrite('a08-p', OWNER, 'app.oracly.premium.monthly') as AckJob);
    await repo.claim(purchaseBindingKey('android', 'a08-h'), OTHER, meta());
    anonymize(store, 'a08-h', OTHER);
    await outbox.enqueue(ackWrite('a08-h', OWNER) as AckJob);
    await sweep();
    expect(acks).toEqual([]);
    expect(store.docs.get(jobPath('a08-p'))).toMatchObject({ status: 'closed', lastFailure: 'delivery_conflict' });
    expect(store.docs.get(jobPath('a08-h'))).toMatchObject({ status: 'closed', lastFailure: 'delivery_conflict' });
  });

  it('A09 idempotency: two concurrent sweeps then a third → exactly one acknowledge', async () => {
    const { repo, acks, sweep } = setup();
    await repo.claimWithPlayAck(purchaseBindingKey('android', 'a09-t'), OWNER, meta(), ackWrite('a09-t', OWNER));
    await Promise.all([sweep(), sweep()]);
    await sweep();
    expect(acks).toEqual(['a09-t']);
  });
});

describe('D-205 §2 — settle (verify route) and recover use the same gate', () => {
  it('S01 settle without a binding → no acknowledge, attention + errorCode undelivered; with a binding → acknowledged', async () => {
    const { repo, outbox, acks, acknowledge } = setup();
    const settle = (token: string) => settlePremiumPlayAckDetailed({
      request: { platform: 'android', productId: LIFETIME, purchaseToken: token },
      result: activePlay(),
      identityKey: OWNER,
      outbox,
      acknowledge,
      nowMs: NOW,
    });
    const missing = await settle('s01-none');
    expect(missing).toMatchObject({ outcome: 'pending', attention: 1, errorCode: 'undelivered' });
    expect(acks).toEqual([]);
    await repo.claim(purchaseBindingKey('android', 's01-ok'), OWNER, meta());
    expect((await settle('s01-ok')).outcome).toBe('acknowledged');
    expect(acks).toEqual(['s01-ok']);
  });

  async function stalled(store: MemoryDocumentStore, token: string) {
    const path = jobPath(token);
    store.docs.set(path, { ...(store.docs.get(path) ?? ackWrite(token, OWNER)), status: 'closed', recoverable: true, lastReason: 'deadline' });
  }

  it('R01 recover: binding missing / read failure → stalled, no acknowledge; anonymized binding → done', async () => {
    const failing = { on: false };
    const { repo, outbox, store, acks, acknowledge } = setup(failing);
    const recover = (token: string) => recoverPremiumAckDetailed({
      outbox, id: ackJobId('android', token), nowMs: NOW, reverify: async () => activePlay(), acknowledge,
    });
    await stalled(store, 'r01-none');
    expect((await recover('r01-none')).outcome).toBe('stalled');
    expect(store.docs.get(jobPath('r01-none'))).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'recover_delivery_missing' });

    await repo.claimWithPlayAck(purchaseBindingKey('android', 'r01-flaky'), OWNER, meta(), ackWrite('r01-flaky', OWNER));
    await stalled(store, 'r01-flaky');
    failing.on = true;
    expect((await recover('r01-flaky')).outcome).toBe('stalled');
    expect(store.docs.get(jobPath('r01-flaky'))).toMatchObject({ status: 'closed', lastFailure: 'recover_delivery_unavailable' });
    failing.on = false;
    expect(acks).toEqual([]);

    await repo.claimWithPlayAck(purchaseBindingKey('android', 'r01-anon'), OWNER, meta(), ackWrite('r01-anon', OWNER));
    anonymize(store, 'r01-anon', OWNER);
    await stalled(store, 'r01-anon');
    expect((await recover('r01-anon')).outcome).toBe('done');
    expect(acks).toEqual(['r01-anon']);
  });
});

describe('D-205 §2 — wiring and classification', () => {
  it('W01 production factory outbox has the gate; fail-closed outbox rejects it; dev memory outbox is unchecked unless given one', async () => {
    const { outbox } = setup();
    expect(typeof outbox.deliveryEvidence).toBe('function');
    await expect(new FailClosedPremiumAckOutbox().deliveryEvidence()).rejects.toThrow('premium_ack_storage_unavailable');
    expect(new MemoryPlayAckOutbox().deliveryEvidence).toBeUndefined();
    const gated: PremiumAckOutbox = new MemoryPlayAckOutbox(async () => 'missing');
    await gated.enqueue(ackWrite('w01-t', OWNER) as AckJob);
    const acks: string[] = [];
    await runPremiumAckSweepDetailed({
      outbox: gated, nowMs: NOW, reverify: async () => activePlay(),
      acknowledge: async (r) => { acks.push(r.purchaseToken); return { ok: true, permanent: false, already: false }; },
    });
    expect(acks).toEqual([]);
  });

  it('W02 classification table (D-207 tightened: platform / product / kind / status / delivery proof required)', () => {
    const job = { identityKey: OWNER, productId: LIFETIME };
    // D-207 — a complete, proven binding of the job identity.
    const proven = {
      platform: 'android', productId: LIFETIME, status: 'active', kind: 'lifetime',
      deliveredAtMs: NOW, deliveredIdentityHashes: [sha(OWNER)],
    };
    expect(classifyPlayAckDelivery(undefined, job)).toBe('missing');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: OWNER }, job)).toBe('delivered');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: null, rebindEligible: true, previousOwnerHash: sha(OWNER) }, job)).toBe('delivered');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: OTHER, ownerHistoryHashes: [sha(OWNER)] }, job)).toBe('delivered');
    // D-205 rows that were `delivered` without proof / platform / product are no longer.
    expect(classifyPlayAckDelivery({ identityKey: OWNER, platform: 'android', productId: LIFETIME }, job)).toBe('missing_status');
    expect(classifyPlayAckDelivery({ identityKey: null, rebindEligible: true, previousOwnerHash: sha(OWNER) }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ identityKey: OTHER, ownerHistoryHashes: [sha(OWNER)] }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: null, rebindEligible: false, previousOwnerHash: sha(OWNER) }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: null, rebindEligible: true }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: OTHER }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: OWNER, platform: 'ios' }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: OWNER, productId: 'other' }, job)).toBe('conflict');
    expect(classifyPlayAckDelivery({ ...proven, identityKey: OWNER }, { identityKey: '', productId: LIFETIME })).toBe('conflict');
  });
});
