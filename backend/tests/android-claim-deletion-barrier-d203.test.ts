/**
 * D-203 (RISK-CLAIM-NO-DELETION-BARRIER) — the Android purchase claim honours
 * the account-deletion barrier exactly like the iOS claim: the CLAIMING
 * identity's barrier (`accountDeletionReceipts/<id>`) is read inside the claim
 * transaction, before any write; a deleted / being-deleted identity gets a
 * permanent refusal that writes nothing (no binding, no rebind, no ack job).
 *
 * In-memory only (MemoryDocumentStore and a small optimistic-transaction
 * fake). The race test SIMULATES Firestore's optimistic retry; it is a mock
 * and NOT evidence of real concurrent Firestore behaviour. No Play, no
 * Firestore, no network.
 */
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { ACCOUNT_DELETED_REASON, billingResult, type StoreVerifier } from '../src/billing/types.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { recoverUncommittedPremiumPurchase } from '../src/billing/premium-purchase-recovery.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { signHs256, testConfig } from './helpers.js';
import {
  FirestoreEntitlementRepository,
  purchaseBindingKey,
  type FirestoreLike,
  type PlayAckWrite,
} from '../src/billing/entitlement-repository.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { ackJobId, FirestorePlayAckOutbox } from '../src/billing/premium-play-ack.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';

const LIFETIME = 'app.oracly.premium.lifetime';
const META = { platform: 'android' as const, productId: LIFETIME };
const NOW = 1_800_000_000_000;

function ack(token: string, owner: string): PlayAckWrite {
  return {
    id: ackJobId('android', token), identityKey: owner, platform: 'android', productId: LIFETIME, purchaseToken: token,
    attempts: 0, createdAtMs: NOW, nextAttemptAtMs: NOW, status: 'pending', lastReason: 'awaiting_ack',
  } as PlayAckWrite;
}
const barrierPath = (identity: string) => `${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(identity)}`;
const bindings = (store: MemoryDocumentStore) => [...store.docs.entries()].filter(([p]) => p.startsWith('purchaseBindings/'));
const ackJobs = (store: MemoryDocumentStore) => [...store.docs.keys()].filter((p) => p.startsWith('billingAckOutbox/') && !p.endsWith('/index'));

describe('D-203 — Android claim and the deletion barrier', () => {
  it('A01 deleted / being-deleted identity: claim and claimWithPlayAck refused permanently; no binding, no ack job', async () => {
    for (const status of ['deleting', 'accepted']) {
      const store = new MemoryDocumentStore();
      const repo = new FirestoreEntitlementRepository(store);
      const owner = keyOf('a01-deleted');
      store.docs.set(barrierPath(owner), { status });
      expect(await repo.claim(purchaseBindingKey('android', 'a01-t1'), owner, META)).toBe('account_deleted');
      expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'a01-t2'), owner, META, ack('a01-t2', owner))).toBe('account_deleted');
      expect(bindings(store)).toEqual([]);
      expect(ackJobs(store)).toEqual([]);
    }
  });

  it('A02 active identity (another identity deleted): valid claim with the acknowledge job, unchanged', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    store.docs.set(barrierPath(keyOf('a02-someone-else')), { status: 'accepted' });
    const owner = keyOf('a02-active');
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'a02-t'), owner, META, ack('a02-t', owner))).toBe('claimed');
    expect(bindings(store)).toHaveLength(1);
    expect(bindings(store)[0][1]).toMatchObject({ identityKey: owner, platform: 'android' });
    expect(ackJobs(store)).toEqual([`billingAckOutbox/${ackJobId('android', 'a02-t')}`]);
  });

  it('A03 late claim after deletion: the anonymised binding is NOT rebound to the deleted identity; another identity keeps the existing Android rebind', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    const owner = keyOf('a03-owner');
    const key = purchaseBindingKey('android', 'a03-t');
    expect(await repo.claim(key, owner, META)).toBe('claimed');
    // What account deletion leaves behind (account-deletion.ts): anonymised binding + barrier.
    const [path, data] = bindings(store)[0];
    store.docs.set(path, { ...data, identityKey: null, rebindEligible: true, previousOwnerHash: 'hash' });
    store.docs.set(barrierPath(owner), { status: 'accepted' });
    expect(await repo.claimWithPlayAck(key, owner, META, ack('a03-t', owner))).toBe('account_deleted');
    expect(store.docs.get(path)).toMatchObject({ identityKey: null, rebindEligible: true });
    expect(ackJobs(store)).toEqual([]);
    const other = keyOf('a03-new-owner');
    expect(await repo.claim(key, other, META)).toBe('claimed');
    expect(store.docs.get(path)).toMatchObject({ identityKey: other, rebindEligible: false });
  });

  it('A04 purchase owned by another (live) identity: unchanged refusal, binding untouched, no ack job', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    const key = purchaseBindingKey('android', 'a04-t');
    expect(await repo.claim(key, keyOf('a04-first'), META)).toBe('claimed');
    const before = JSON.stringify(bindings(store));
    expect(await repo.claimWithPlayAck(key, keyOf('a04-second'), META, ack('a04-t', keyOf('a04-second')))).toBe('owned_by_other');
    expect(JSON.stringify(bindings(store))).toBe(before);
    expect(ackJobs(store)).toEqual([]);
  });

  it('A05 idempotency / retry: the same token and identity → claimed then already_owned; one ack job (pending job not rewritten)', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    const owner = keyOf('a05-owner');
    const key = purchaseBindingKey('android', 'a05-t');
    expect(await repo.claimWithPlayAck(key, owner, META, ack('a05-t', owner))).toBe('claimed');
    const job = store.docs.get(`billingAckOutbox/${ackJobId('android', 'a05-t')}`);
    expect(await repo.claimWithPlayAck(key, owner, META, ack('a05-t', owner))).toBe('already_owned');
    expect(store.docs.get(`billingAckOutbox/${ackJobId('android', 'a05-t')}`)).toEqual(job);
    expect(bindings(store)).toHaveLength(1);
    expect(ackJobs(store)).toHaveLength(1);
  });

  it('A06 barrier read failure → transient error (retryable), nothing written', async () => {
    const store = new MemoryDocumentStore();
    const failing: FirestoreLike = {
      collection: (name: string) => store.collection(name),
      runTransaction: (fn) => store.runTransaction((tx) => fn({
        ...tx,
        get: (ref) => ((ref as { path?: string }).path ?? '').startsWith(`${ACCOUNT_DELETION_RECEIPTS}/`)
          ? Promise.reject(Object.assign(new Error('unavailable'), { code: 14 }))
          : tx.get(ref),
        set: tx.set.bind(tx), update: tx.update.bind(tx), delete: tx.delete.bind(tx),
      })),
    } as FirestoreLike;
    const repo = new FirestoreEntitlementRepository(failing);
    const owner = keyOf('a06-owner');
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'a06-t'), owner, META, ack('a06-t', owner))).toBe('error');
    expect(bindings(store)).toEqual([]);
    expect(ackJobs(store)).toEqual([]);
  });

  it('A07 deletion ↔ claim race (MOCK of Firestore optimistic retry, not real concurrency evidence): a barrier committed after the claim read it conflicts; the retry sees it and writes nothing', async () => {
    const store = new OptimisticStore();
    const repo = new FirestoreEntitlementRepository(store);
    const owner = keyOf('a07-owner');
    // The deletion commits its barrier between the claim's barrier read and its commit.
    store.beforeFirstCommit = () => store.commitOutside(barrierPath(owner), { status: 'deleting' });
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'a07-t'), owner, META, ack('a07-t', owner))).toBe('account_deleted');
    expect(store.attempts).toBe(2);
    expect(store.readsOfAttempt(1)).toContain(barrierPath(owner));
    expect(store.paths().filter((p) => p.startsWith('purchaseBindings/') || (p.startsWith('billingAckOutbox/') && !p.endsWith('/index')))).toEqual([]);
    expect(store.paths()).toEqual([barrierPath(owner)]);
  });

  it('A08 route: Android verify by a deleted account → unverified + account_deleted (same as iOS), no binding, no ack job, no Play acknowledge; a live account still gets active + ack', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    const google = scriptedPlay();
    const app = await billingApp(store, repo, google.verifier);
    store.docs.set(barrierPath(keyOf('a08-deleted')), { status: 'accepted' });
    const refused = await verify(app, 'a08-deleted', 'a08-t1');
    expect(refused.json()).toEqual({ status: 'unverified', reason: ACCOUNT_DELETED_REASON });
    expect(bindings(store)).toEqual([]);
    expect(ackJobs(store)).toEqual([]);
    expect(google.acks).toBe(0);
    const live = await verify(app, 'a08-live', 'a08-t2');
    expect(live.json()).toMatchObject({ status: 'active' });
    expect(google.acks).toBe(1);
    expect(bindings(store)).toHaveLength(1);
    expect(ackJobs(store)).toHaveLength(1);
    await app.close();
  });

  it('A09 uncommitted-purchase recovery: account_deleted → rejected (no sweep, no claimed)', async () => {
    let sweeps = 0;
    const outcome = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'a09-t',
      productId: LIFETIME,
      peekOwner: async () => null,
      tags: { lookup: async () => ({ identityKey: keyOf('a09-deleted') }) } as never,
      verify: async () => ({ ...billingResult('active', 'product_purchased'), playAccountTag: 'a09-tag', acknowledgementPending: true }),
      claim: async () => 'account_deleted',
      claimWithPlayAck: async () => 'account_deleted',
      sweep: async () => { sweeps += 1; },
      nowMs: NOW,
    });
    expect(outcome).toBe('rejected');
    expect(sweeps).toBe(0);
  });
});

const SECRET = 'd203-test-secret';
const ISSUER = 'https://issuer.example';
const AUDIENCE = 'd203-aud';

function scriptedPlay() {
  const play = { acks: 0, verifier: null as unknown as StoreVerifier };
  play.verifier = {
    configured: true,
    verify: async () => ({ ...billingResult('active', 'product_purchased'), acknowledgementPending: true }),
    acknowledge: async () => { play.acks += 1; return { ok: true, permanent: false, already: false }; },
  };
  return play;
}

async function billingApp(store: MemoryDocumentStore, repository: FirestoreEntitlementRepository, google: StoreVerifier) {
  const config = {
    ...testConfig({
      AI_DEV_AUTH_BYPASS: 'false', AI_AUTH_REQUIRED: 'true', AI_JWT_SECRET: SECRET,
      AI_JWT_ISSUER: ISSUER, AI_JWT_AUDIENCE: AUDIENCE, FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '',
    }),
    entitlementDurableRequired: true,
    readingTaskQueue: null,
  } as AppConfig;
  const app = Fastify();
  await registerBillingRoutes(app, config, { google }, repository, new MemorySharedWindowStore(), undefined, {
    ackTasks: { wake: async () => 'scheduled', recover: async () => 'scheduled' },
    // The app's one shared durable outbox, over the same in-memory store.
    ackOutbox: new FirestorePlayAckOutbox(store),
  });
  await app.ready();
  return app;
}

function verify(app: Awaited<ReturnType<typeof billingApp>>, sub: string, token: string) {
  return app.inject({
    method: 'POST',
    url: '/v1/billing/verify',
    headers: { authorization: `Bearer ${signHs256(SECRET, { sub, iss: ISSUER, aud: AUDIENCE })}` },
    payload: { platform: 'android', productId: LIFETIME, purchaseToken: token },
  });
}

/**
 * Tiny optimistic-transaction store: reads are tracked per attempt, writes
 * are buffered and committed only if no document read by the attempt changed
 * meanwhile; otherwise the function is re-run (Firestore's retry model).
 */
class OptimisticStore implements FirestoreLike {
  private readonly data = new Map<string, Record<string, unknown>>();
  private readonly versions = new Map<string, number>();
  private readonly reads: string[][] = [];
  attempts = 0;
  beforeFirstCommit: (() => void) | null = null;

  paths(): string[] { return [...this.data.keys()].sort(); }
  readsOfAttempt(n: number): string[] { return this.reads[n - 1] ?? []; }
  commitOutside(path: string, value: Record<string, unknown>) {
    this.data.set(path, value);
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  collection(name: string) {
    const ref = (id: string) => {
      const path = `${name}/${id}`;
      return {
        path,
        get: async () => this.snap(path),
        set: async (v: Record<string, unknown>) => this.commitOutside(path, v),
      };
    };
    return { doc: ref } as unknown as ReturnType<FirestoreLike['collection']>;
  }

  private snap(path: string) {
    const value = this.data.get(path);
    return { exists: value !== undefined, data: () => (value ? { ...value } : undefined) };
  }

  async runTransaction<T>(fn: (tx: Parameters<Parameters<FirestoreLike['runTransaction']>[0]>[0]) => Promise<T>): Promise<T> {
    for (;;) {
      this.attempts += 1;
      const read = new Map<string, number>();
      this.reads.push([]);
      const writes: Array<() => void> = [];
      const pathOf = (ref: unknown) => (ref as { path: string }).path;
      const tx = {
        get: async (ref: unknown) => {
          const path = pathOf(ref);
          read.set(path, this.versions.get(path) ?? 0);
          this.reads[this.reads.length - 1].push(path);
          return this.snap(path);
        },
        set: (ref: unknown, value: Record<string, unknown>) => { writes.push(() => this.commitOutside(pathOf(ref), { ...value })); },
        update: (ref: unknown, value: Record<string, unknown>) => {
          writes.push(() => this.commitOutside(pathOf(ref), { ...(this.data.get(pathOf(ref)) ?? {}), ...value }));
        },
        delete: (ref: unknown) => { writes.push(() => { this.data.delete(pathOf(ref)); }); },
      };
      const result = await fn(tx as never);
      if (this.attempts === 1 && this.beforeFirstCommit) this.beforeFirstCommit();
      const conflict = [...read.entries()].some(([path, version]) => (this.versions.get(path) ?? 0) !== version);
      if (conflict) continue;
      for (const w of writes) w();
      return result;
    }
  }
}
