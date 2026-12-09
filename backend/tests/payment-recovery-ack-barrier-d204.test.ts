/**
 * D-204 §2 — Play RTDN uncommitted-purchase recovery: a TRANSIENT storage /
 * deletion-barrier failure is `retryable` (the notice answers the existing
 * G10B 503 so Pub/Sub redelivers), never the permanent `rejected` used for a
 * deleted account or another live owner. Nothing is granted or acknowledged
 * on a failed attempt; a redelivery after recovery claims once (idempotent,
 * one ack job).
 *
 * In-memory only (MemoryDocumentStore, scripted Play verifier, mocked OIDC).
 * No Play, no Firestore, no network. Not production evidence.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';

const OIDC = vi.hoisted(() => ({
  rtdnToken: 'd204-rtdn-oidc-good',
  rtdnAudience: 'https://rtdn.example/push',
  rtdnAccount: 'rtdn-push@example.test',
}));
vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  class OAuth2Client {
    async verifyIdToken(input: { idToken: string; audience: string }) {
      if (input.idToken === OIDC.rtdnToken && input.audience === OIDC.rtdnAudience) {
        return { getPayload: () => ({ email: OIDC.rtdnAccount, email_verified: true }) };
      }
      throw new Error('invalid_token');
    }
  }
  return { ...actual, OAuth2Client };
});

import type { AppConfig } from '../src/config.js';
import { billingResult, type BillingVerifyResult } from '../src/billing/types.js';
import { MemoryBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import {
  PremiumRecoveryRetryableError,
  recoverUncommittedPremiumPurchase,
} from '../src/billing/premium-purchase-recovery.js';
import {
  FirestoreEntitlementRepository,
  InMemoryEntitlementRepository,
  purchaseBindingKey,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { ackJobId } from '../src/billing/premium-play-ack.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { handlePlayNotification, type FortuneNotificationDeps } from '../src/billing/fortune-pack-notifications.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { testApp, testConfig } from './helpers.js';

const LIFETIME = 'app.oracly.premium.lifetime';
const NOW = 1_800_000_000_000;
const SUBJECT = 'd204-firebase-user';
const TAG = createHash('sha256').update(SUBJECT).digest('hex');
const RTDN_URL = '/v1/billing/fortune-packs/notifications/google';

const barrierPath = (identity: string) => `${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(identity)}`;
const bindings = (store: MemoryDocumentStore) => [...store.docs.keys()].filter((p) => p.startsWith('purchaseBindings/'));
const ackJobs = (store: MemoryDocumentStore) =>
  [...store.docs.keys()].filter((p) => p.startsWith('billingAckOutbox/') && !p.endsWith('/index'));

function activePlay(): BillingVerifyResult {
  return { ...billingResult('active', 'product_purchased'), acknowledgementPending: true, playAccountTag: TAG };
}

async function tagsFor(identityKey: string) {
  const tags = new MemoryBillingAccountTagStore();
  await tags.remember({ tag: TAG, subject: SUBJECT, identityKey, atMs: 1 });
  return tags;
}

/** A store whose deletion-barrier reads fail while `failing.on` is true (transient). */
function barrierFlakyStore(store: MemoryDocumentStore, failing: { on: boolean }): FirestoreLike {
  return {
    collection: (name: string) => store.collection(name),
    runTransaction: (fn) => store.runTransaction((tx) => fn({
      ...tx,
      get: (ref) => failing.on && ((ref as { path?: string }).path ?? '').startsWith(`${ACCOUNT_DELETION_RECEIPTS}/`)
        ? Promise.reject(Object.assign(new Error('unavailable'), { code: 14 }))
        : tx.get(ref),
      set: tx.set.bind(tx), update: tx.update.bind(tx), delete: tx.delete.bind(tx),
    })),
  } as FirestoreLike;
}

function recoverWith(repo: FirestoreEntitlementRepository, tags: MemoryBillingAccountTagStore, token: string, sweeps: { n: number }) {
  return recoverUncommittedPremiumPurchase({
    purchaseToken: token,
    productId: LIFETIME,
    peekOwner: (key) => repo.peekOwner(key),
    tags,
    verify: async () => activePlay(),
    claim: (key, identity, meta) => repo.claim(key, identity, meta),
    claimWithPlayAck: repo.claimWithPlayAck.bind(repo),
    sweep: async () => { sweeps.n += 1; },
    nowMs: NOW,
  });
}

function premiumNotice(token: string) {
  return {
    message: {
      messageId: `d204-${token}-${Math.random()}`,
      data: Buffer.from(JSON.stringify({
        packageName: 'app.oracly',
        eventTimeMillis: String(NOW),
        oneTimeProductNotification: { version: '1.0', notificationType: 1, purchaseToken: token, sku: LIFETIME },
      })).toString('base64'),
    },
  };
}

function handlerDeps(overrides: Partial<FortuneNotificationDeps>): FortuneNotificationDeps {
  return {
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
    ...overrides,
  } as FortuneNotificationDeps;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('D-204 §2 — recovery outcome: transient vs permanent', () => {
  it('R01 claim `error` (transaction / barrier read failed) → retryable, NOT rejected; no sweep', async () => {
    let sweeps = 0;
    const outcome = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'r01-t', productId: LIFETIME,
      peekOwner: async () => null,
      tags: await tagsFor(keyOf(SUBJECT)),
      verify: async () => activePlay(),
      claim: async () => 'error',
      claimWithPlayAck: async () => 'error',
      sweep: async () => { sweeps += 1; },
      nowMs: NOW,
    });
    expect(outcome).toBe('retryable');
    expect(sweeps).toBe(0);
  });

  it('R02 permanent refusals stay rejected: account_deleted and owned_by_other; no sweep', async () => {
    for (const refusal of ['account_deleted', 'owned_by_other'] as const) {
      let sweeps = 0;
      const outcome = await recoverUncommittedPremiumPurchase({
        purchaseToken: `r02-${refusal}`, productId: LIFETIME,
        peekOwner: async () => null,
        tags: await tagsFor(keyOf(SUBJECT)),
        verify: async () => activePlay(),
        claim: async () => refusal,
        claimWithPlayAck: async () => refusal,
        sweep: async () => { sweeps += 1; },
        nowMs: NOW,
      });
      expect(outcome).toBe('rejected');
      expect(sweeps).toBe(0);
    }
  });

  it('R03 storage reads that throw (owner pre-check, account tag, claim) → retryable; nothing claimed or swept', async () => {
    const claims: string[] = [];
    let sweeps = 0;
    const base = {
      productId: LIFETIME,
      verify: async () => activePlay(),
      sweep: async () => { sweeps += 1; },
      nowMs: NOW,
    };
    const tags = await tagsFor(keyOf(SUBJECT));
    expect(await recoverUncommittedPremiumPurchase({
      ...base, purchaseToken: 'r03-a', tags,
      peekOwner: async () => { throw new Error('unavailable'); },
      claim: async (k) => { claims.push(k); return 'claimed'; },
    })).toBe('retryable');
    expect(await recoverUncommittedPremiumPurchase({
      ...base, purchaseToken: 'r03-b',
      tags: { lookup: async () => { throw new Error('unavailable'); }, remember: async () => undefined },
      peekOwner: async () => null,
      claim: async (k) => { claims.push(k); return 'claimed'; },
    })).toBe('retryable');
    expect(await recoverUncommittedPremiumPurchase({
      ...base, purchaseToken: 'r03-c', tags,
      peekOwner: async () => null,
      claim: async () => { throw new Error('unavailable'); },
      claimWithPlayAck: async () => { throw new Error('unavailable'); },
    })).toBe('retryable');
    expect(claims).toEqual([]);
    expect(sweeps).toBe(0);
  });

  it('R04 unchanged non-claim outcomes: pending / untagged / no tag store', async () => {
    const tags = await tagsFor(keyOf(SUBJECT));
    const common = { peekOwner: async () => null, claim: async () => 'claimed' as const, sweep: async () => undefined, nowMs: NOW };
    expect(await recoverUncommittedPremiumPurchase({
      ...common, purchaseToken: 'r04-a', productId: LIFETIME, tags, verify: async () => billingResult('pending', 'product_pending'),
    })).toBe('pending');
    expect(await recoverUncommittedPremiumPurchase({
      ...common, purchaseToken: 'r04-b', productId: LIFETIME, tags, verify: async () => ({ ...activePlay(), playAccountTag: undefined }),
    })).toBe('unowned');
    expect(await recoverUncommittedPremiumPurchase({
      ...common, purchaseToken: 'r04-c', productId: LIFETIME, tags: null, verify: async () => activePlay(),
    })).toBe('unowned');
  });
});

describe('D-204 §2 — real repository: barrier read failure, then redelivery', () => {
  it('R05 barrier read fails → retryable, no binding, no ack job; redelivery → claimed with ONE ack job; another redelivery → swept, still one job', async () => {
    const store = new MemoryDocumentStore();
    const failing = { on: true };
    const repo = new FirestoreEntitlementRepository(barrierFlakyStore(store, failing));
    const owner = keyOf(SUBJECT);
    const tags = await tagsFor(owner);
    const sweeps = { n: 0 };
    expect(await recoverWith(repo, tags, 'r05-t', sweeps)).toBe('retryable');
    expect(bindings(store)).toEqual([]);
    expect(ackJobs(store)).toEqual([]);
    expect(sweeps.n).toBe(0);
    failing.on = false; // storage recovered; Pub/Sub redelivers the same notice
    expect(await recoverWith(repo, tags, 'r05-t', sweeps)).toBe('claimed');
    expect(bindings(store)).toHaveLength(1);
    expect(ackJobs(store)).toEqual([`billingAckOutbox/${ackJobId('android', 'r05-t')}`]);
    const job = store.docs.get(`billingAckOutbox/${ackJobId('android', 'r05-t')}`);
    expect(job).toMatchObject({ identityKey: owner, status: 'pending' });
    expect(await recoverWith(repo, tags, 'r05-t', sweeps)).toBe('swept');
    expect(ackJobs(store)).toHaveLength(1);
    expect(store.docs.get(`billingAckOutbox/${ackJobId('android', 'r05-t')}`)).toEqual(job);
    expect(sweeps.n).toBe(2);
  });

  it('R06 deleted / being-deleted account (barrier present) → rejected permanently; no binding, no ack job, no sweep', async () => {
    for (const status of ['deleting', 'accepted']) {
      const store = new MemoryDocumentStore();
      const owner = keyOf(SUBJECT);
      store.docs.set(barrierPath(owner), { status });
      const repo = new FirestoreEntitlementRepository(store);
      const sweeps = { n: 0 };
      expect(await recoverWith(repo, await tagsFor(owner), `r06-${status}`, sweeps)).toBe('rejected');
      expect(bindings(store)).toEqual([]);
      expect(ackJobs(store)).toEqual([]);
      expect(sweeps.n).toBe(0);
    }
  });
});

describe('D-204 §2 — RTDN handler reply', () => {
  it('H01 retryable recovery → 503 (G10B retry shape), reflect NOT called; Pub/Sub redelivers', async () => {
    let reflects = 0;
    const reply = await handlePlayNotification(handlerDeps({
      onPremiumPurchase: async () => { throw new PremiumRecoveryRetryableError(); },
      reflectPremium: async () => { reflects += 1; return { result: 'unowned' } as never; },
    }), 'Bearer t', premiumNotice('h01-t'));
    expect(reply.http).toBe(503);
    expect(reply.body).toEqual({ status: 'pending', reason: 'premium_retry_recovery_unavailable' });
    expect(reflects).toBe(0);
  });

  it('H02 any other recovery throw keeps the pre-D-204 handling (swallowed, then reflect)', async () => {
    let reflects = 0;
    const reply = await handlePlayNotification(handlerDeps({
      onPremiumPurchase: async () => { throw new Error('sweep_failed'); },
      reflectPremium: async () => { reflects += 1; return { result: 'unowned' } as never; },
    }), 'Bearer t', premiumNotice('h02-t'));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(reflects).toBe(1);
  });

  it('H03 permanent refusal (account deleted) closes the notice with 2xx; nothing written', async () => {
    const store = new MemoryDocumentStore();
    const owner = keyOf(SUBJECT);
    store.docs.set(barrierPath(owner), { status: 'accepted' });
    const repo = new FirestoreEntitlementRepository(store);
    const tags = await tagsFor(owner);
    const reply = await handlePlayNotification(handlerDeps({
      // Same mapping as server.ts onPremiumPurchase.
      onPremiumPurchase: async (token) => {
        const outcome = await recoverWith(repo, tags, token, { n: 0 });
        if (outcome === 'retryable') throw new PremiumRecoveryRetryableError();
      },
      reflectPremium: async () => ({ result: 'unowned' } as never),
    }), 'Bearer t', premiumNotice('h03-t'));
    expect(reply.http).toBe(200);
    expect(bindings(store)).toEqual([]);
    expect(ackJobs(store)).toEqual([]);
  });

  it('H04 handler with a barrier-read failure → 503; after recovery the redelivery → 2xx with one binding and one ack job', async () => {
    const store = new MemoryDocumentStore();
    const failing = { on: true };
    const repo = new FirestoreEntitlementRepository(barrierFlakyStore(store, failing));
    const tags = await tagsFor(keyOf(SUBJECT));
    const deps = handlerDeps({
      onPremiumPurchase: async (token) => {
        const outcome = await recoverWith(repo, tags, token, { n: 0 });
        if (outcome === 'retryable') throw new PremiumRecoveryRetryableError();
      },
      reflectPremium: async () => ({ result: 'unowned' } as never),
    });
    const first = await handlePlayNotification(deps, 'Bearer t', premiumNotice('h04-t'));
    expect(first.http).toBe(503);
    expect(bindings(store)).toEqual([]);
    expect(ackJobs(store)).toEqual([]);
    failing.on = false;
    const second = await handlePlayNotification(deps, 'Bearer t', premiumNotice('h04-t'));
    expect(second.http).toBe(200);
    expect(bindings(store)).toHaveLength(1);
    expect(ackJobs(store)).toHaveLength(1);
  });
});

describe('D-204 §2 — real server.ts wiring (RTDN route)', () => {
  function wiredConfig(): AppConfig {
    return {
      ...testConfig({ FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '', AI_JWT_SECRET: 'd204-secret' }),
      playRtdnAudience: OIDC.rtdnAudience,
      playRtdnPushServiceAccount: OIDC.rtdnAccount,
      readingTaskQueue: null,
    } as AppConfig;
  }

  async function post(app: Awaited<ReturnType<typeof testApp>>, token: string) {
    return app.inject({
      method: 'POST',
      url: RTDN_URL,
      headers: { authorization: `Bearer ${OIDC.rtdnToken}` },
      payload: premiumNotice(token),
    });
  }

  it('W01 owner pre-check storage failure → 503 through the real route; a healthy store → 200 (unowned, closed)', async () => {
    class FlakyRepo extends InMemoryEntitlementRepository {
      failing = true;
      override async peekOwner(key: string) {
        if (this.failing) throw new Error('unavailable');
        return super.peekOwner(key);
      }
    }
    const repo = new FlakyRepo();
    const app = await testApp(wiredConfig(), undefined, { entitlementRepository: repo });
    const first = await post(app, 'w01-t');
    expect(first.statusCode).toBe(503);
    expect(first.json()).toEqual({ status: 'pending', reason: 'premium_retry_recovery_unavailable' });
    repo.failing = false;
    const second = await post(app, 'w01-t');
    expect(second.statusCode).toBe(200);
    expect(await repo.peekBinding(purchaseBindingKey('android', 'w01-t'))).toBeNull();
    await app.close();
  });
});
