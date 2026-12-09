/**
 * G10A — Play acknowledge outbox lease on the REAL Firestore emulator.
 *
 * PROVES (emulator only): with the real `FirestorePlayAckOutbox` and separate
 * Firestore clients (one per worker), the transactional claim hands one job to
 * exactly one lease holder; concurrent sweeps settle it once and never double
 * the attempt counter; an expired lease (injected clock) is taken over and the
 * stale holder's writes are rejected; a crashed worker (lease taken, client
 * terminated, nothing written) is taken over after expiry by a new client on
 * the same data; concurrent entitlement claims leave one binding and the ack
 * path never changes its owner; a reopen through the real
 * `claimWithPlayAck` keeps the oldest createdAtMs/purchaseTimeMs (K1) and a
 * lease held by recovery (K2: settle skips, one ack).
 * DOES NOT PROVE: production Firestore behaviour, Cloud Tasks delivery,
 * Play's real acknowledge semantics (Play is a scripted fake here).
 * Emulator only (FIRESTORE_EMULATOR_HOST on loopback, project demo-oracly);
 * per-run collections and fake identities. Not production evidence.
 * Every worker outcome is printed as `G10A_LEASE_RUN <worker> <outcome>`.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEntitlementRepository, purchaseBindingKey } from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  PLAY_ACK_LEASE_MS,
  ackBudgetEndMs,
  ackJobId,
  recoverPremiumAck,
  runPremiumAckSweep,
  settlePremiumPlayAck,
} from '../src/billing/premium-play-ack.js';
import type { AckJob } from '../src/billing/premium-play-ack.js';
import type { BillingVerifyRequest, BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/;
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!LOOPBACK.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';

const run = `g10a-${Date.now().toString(36)}`;
const h = (v: string) => createHash('sha256').update(`${run}-${v}`).digest('hex');
const MONTHLY = 'app.oracly.premium.monthly';
const WORKERS = 5;
const T0 = Date.now();

const clients: Firestore[] = [];
function client(): Firestore {
  const firestore = new Firestore({ projectId, host, ssl: false });
  clients.push(firestore);
  return firestore;
}
const raw = (firestore: Firestore) => firestore as unknown as FirestoreLike;
const collectionFor = (name: string) => `${run}-${name}-billingAckOutbox`;

function mark(worker: string, outcome: string) {
  console.log(`G10A_LEASE_RUN ${worker} ${outcome}`);
}

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: `sub:${h('owner').slice(0, 24)}`,
    platform: 'android',
    productId: MONTHLY,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: T0,
    nextAttemptAtMs: T0,
    status: 'pending',
    lastReason: 'awaiting_ack',
    ...overrides,
  };
}

const activePending = async (): Promise<BillingVerifyResult> => ({
  status: 'active',
  reason: 'subscription_active',
  acknowledgementPending: true,
});

beforeAll(() => {
  console.log(`G10A_LEASE_WINDOW start ${new Date().toISOString()} run=${run}`);
});

afterAll(async () => {
  console.log(`G10A_LEASE_WINDOW end ${new Date().toISOString()} run=${run}`);
  await Promise.all(clients.map((c) => c.terminate().catch(() => undefined)));
});

describe('G10A emulator: lease on the real FirestorePlayAckOutbox', () => {
  it(`${WORKERS} workers claim one job concurrently: exactly one lease holder`, async () => {
    const collection = collectionFor('claim');
    const token = `tok-${h('claim')}`;
    const seed = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await seed.enqueue(job(token))).toBe('enqueued');
    const workers = Array.from({ length: WORKERS }, () => new FirestorePlayAckOutbox(raw(client()), collection));
    const claims = await Promise.all(workers.map((w) => w.claim(ackJobId('android', token), { nowMs: T0, mode: 'due' })));
    claims.forEach((c, i) => mark(`claim-w${i}`, c ? 'lease' : 'skipped'));
    expect(claims.filter(Boolean)).toHaveLength(1);
    const stored = await seed.get(ackJobId('android', token));
    expect(stored?.leaseOwner).toBe(claims.find(Boolean)!.lease);
    expect(stored?.leaseUntilMs).toBe(T0 + PLAY_ACK_LEASE_MS);
  });

  it(`${WORKERS} concurrent sweeps (separate clients): one done, one ack call, attempts unchanged`, async () => {
    const collection = collectionFor('sweep-ok');
    const token = `tok-${h('sweep-ok')}`;
    const seed = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await seed.enqueue(job(token))).toBe('enqueued');
    let acks = 0;
    const acknowledge = async (request: BillingVerifyRequest): Promise<PlayAcknowledgeResult> => {
      if (request.purchaseToken === token) acks += 1;
      return { ok: true, permanent: false, already: acks > 1 };
    };
    const tallies = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const outbox = new FirestorePlayAckOutbox(raw(client()), collection);
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: activePending, acknowledge });
      mark(`sweep-ok-w${i}`, JSON.stringify(tally));
      return tally;
    }));
    expect(tallies.reduce((s, t) => s + t.done, 0)).toBe(1);
    expect(tallies.reduce((s, t) => s + t.pending + t.closed, 0)).toBe(0);
    expect(acks).toBe(1);
    const stored = await seed.get(ackJobId('android', token));
    expect(stored).toMatchObject({ status: 'done', attempts: 0, lastReason: 'acknowledged', leaseOwner: null });
  });

  it(`${WORKERS} concurrent sweeps with a failing ack: attempts incremented exactly once`, async () => {
    const collection = collectionFor('sweep-fail');
    const token = `tok-${h('sweep-fail')}`;
    const seed = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await seed.enqueue(job(token))).toBe('enqueued');
    let acks = 0;
    const tallies = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const outbox = new FirestorePlayAckOutbox(raw(client()), collection);
      const tally = await runPremiumAckSweep({
        outbox,
        nowMs: T0,
        reverify: activePending,
        acknowledge: async () => {
          acks += 1;
          return { ok: false, permanent: false, already: false };
        },
      });
      mark(`sweep-fail-w${i}`, JSON.stringify(tally));
      return tally;
    }));
    expect(tallies.reduce((s, t) => s + t.pending, 0)).toBe(1);
    expect(acks).toBe(1);
    const stored = await seed.get(ackJobId('android', token));
    expect(stored).toMatchObject({ status: 'pending', attempts: 1, lastReason: 'transient', leaseOwner: null });
    expect(stored!.nextAttemptAtMs).toBe(T0 + 5 * 60 * 1000);
  });

  it('lease expiry (injected clock): takeover, stale writer rejected, counter not doubled', async () => {
    const collection = collectionFor('expiry');
    const token = `tok-${h('expiry')}`;
    const id = ackJobId('android', token);
    const a = new FirestorePlayAckOutbox(raw(client()), collection);
    const b = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await a.enqueue(job(token))).toBe('enqueued');
    const leaseA = await a.claim(id, { nowMs: T0, mode: 'due' });
    mark('expiry-a', leaseA ? 'lease' : 'skipped');
    expect(leaseA).not.toBeNull();
    const early = await b.claim(id, { nowMs: T0 + PLAY_ACK_LEASE_MS - 1, mode: 'due' });
    mark('expiry-b-early', early ? 'lease' : 'skipped');
    expect(early).toBeNull();
    const leaseB = await b.claim(id, { nowMs: T0 + PLAY_ACK_LEASE_MS, mode: 'due' });
    mark('expiry-b-late', leaseB ? 'lease' : 'skipped');
    expect(leaseB).not.toBeNull();
    expect(await a.recordFailure(id, 'transient', T0 + 60_000, leaseA!.lease)).toBe(false);
    expect(await a.markDone(id, leaseA!.lease)).toBe(false);
    expect(await b.recordFailure(id, 'transient', T0 + 60_000, leaseB!.lease)).toBe(true);
    expect(await a.close(id, 'deadline', leaseA!.lease, { recoverable: true })).toBe(false);
    mark('expiry-a-stale-writes', 'rejected');
    expect(await b.get(id)).toMatchObject({ status: 'pending', attempts: 1, leaseOwner: null });
  });

  it('worker crash (lease taken, client terminated) → after expiry a restarted client finishes the job', async () => {
    const collection = collectionFor('crash');
    const token = `tok-${h('crash')}`;
    const id = ackJobId('android', token);
    const crashedClient = client();
    const crashed = new FirestorePlayAckOutbox(raw(crashedClient), collection);
    expect(await crashed.enqueue(job(token))).toBe('enqueued');
    expect(await crashed.claim(id, { nowMs: T0, mode: 'due' })).not.toBeNull();
    await crashedClient.terminate();
    mark('crash-w0', 'lease-then-terminated');

    const restarted = new FirestorePlayAckOutbox(raw(client()), collection);
    expect((await restarted.get(id))?.status).toBe('pending');
    let acks = 0;
    const acknowledge = async (): Promise<PlayAcknowledgeResult> => {
      acks += 1;
      return { ok: true, permanent: false, already: false };
    };
    const blocked = await runPremiumAckSweep({ outbox: restarted, nowMs: T0 + 1_000, reverify: activePending, acknowledge });
    mark('crash-w1-before-expiry', JSON.stringify(blocked));
    expect(blocked).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(acks).toBe(0);
    const taken = await runPremiumAckSweep({ outbox: restarted, nowMs: T0 + PLAY_ACK_LEASE_MS, reverify: activePending, acknowledge });
    mark('crash-w1-after-expiry', JSON.stringify(taken));
    expect(taken.done).toBe(1);
    expect(acks).toBe(1);
    const again = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await again.get(id)).toMatchObject({ status: 'done', attempts: 0, leaseOwner: null });
  });

  it('concurrent entitlement claims: one binding, one owner; the ack path never changes it', async () => {
    const bindings = `${run}-purchaseBindings`;
    const token = `tok-${h('grant')}`;
    const key = purchaseBindingKey('android', token);
    const userA = `sub:${h('user-a').slice(0, 24)}`;
    const userB = `sub:${h('user-b').slice(0, 24)}`;
    const meta = {
      platform: 'android' as const,
      productId: MONTHLY,
      entitlement: { status: 'active' as const, expiryAtMs: T0 + 86_400_000, verifiedAtMs: T0, kind: 'subscription' as const },
    };
    // claimWithPlayAck writes the job into the default ack collection (production layout).
    const outcomes = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const identity = i % 2 === 0 ? userA : userB;
      const repo = new FirestoreEntitlementRepository(raw(client()), bindings);
      const outcome = await repo.claimWithPlayAck(key, identity, meta, { ...job(token, { identityKey: identity }), status: 'pending' });
      mark(`grant-w${i}`, outcome);
      return { identity, outcome };
    }));
    const winners = outcomes.filter((o) => o.outcome === 'claimed');
    expect(winners).toHaveLength(1);
    const owner = winners[0].identity;
    for (const o of outcomes) {
      expect(o.outcome).toBe(o.identity === owner ? (o === winners[0] ? 'claimed' : 'already_owned') : 'owned_by_other');
    }
    const repo = new FirestoreEntitlementRepository(raw(client()), bindings);
    expect(await repo.peekOwner(key)).toBe(owner);
    const outbox = new FirestorePlayAckOutbox(raw(client()));
    expect((await outbox.get(ackJobId('android', token)))?.identityKey).toBe(owner);

    // Settle (the verify route's ack step) from several clients: one ack, owner unchanged.
    let acks = 0;
    const settled = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const result = await settlePremiumPlayAck({
        request: { platform: 'android', productId: MONTHLY, purchaseToken: token },
        result: { status: 'active', reason: 'subscription_active', acknowledgementPending: true },
        identityKey: owner,
        outbox: new FirestorePlayAckOutbox(raw(client())),
        acknowledge: async () => {
          acks += 1;
          return { ok: true, permanent: false, already: acks > 1 };
        },
        nowMs: T0,
      });
      mark(`grant-settle-w${i}`, result);
      return result;
    }));
    expect(settled.filter((s) => s === 'acknowledged')).toHaveLength(1);
    expect(acks).toBe(1);
    expect(await repo.peekOwner(key)).toBe(owner);
    const docs = await (client().collection(bindings).get());
    expect(docs.size).toBe(1);
  });

  /** Real claimWithPlayAck job (default ack collection), then stalled through a real lease. */
  async function stalledByClaim(name: string, createdAtMs: number, purchaseTimeMs: number) {
    const bindings = `${run}-${name}-purchaseBindings`;
    const token = `tok-${h(name)}`;
    const key = purchaseBindingKey('android', token);
    const identity = `sub:${h(`${name}-owner`).slice(0, 24)}`;
    const meta = { platform: 'android' as const, productId: MONTHLY };
    const repo = new FirestoreEntitlementRepository(raw(client()), bindings);
    const first = { ...job(token, { identityKey: identity, createdAtMs, nextAttemptAtMs: createdAtMs, purchaseTimeMs }), status: 'pending' as const };
    expect(await repo.claimWithPlayAck(key, identity, meta, first)).toBe('claimed');
    const outbox = new FirestorePlayAckOutbox(raw(client()));
    const id = ackJobId('android', token);
    const held = await outbox.claim(id, { nowMs: T0, mode: 'due' });
    expect(held).not.toBeNull();
    expect(await outbox.close(id, 'deadline', held!.lease, { recoverable: true })).toBe(true);
    return { token, key, identity, meta, repo, outbox, id };
  }

  it('K1 reopen via real claimWithPlayAck keeps the oldest createdAtMs/purchaseTimeMs; budget not extended', async () => {
    const created = T0 - 80 * 60 * 60 * 1000;
    const purchase = created - 60 * 60 * 1000;
    const s = await stalledByClaim('k1', created, purchase);
    const endBefore = ackBudgetEndMs((await s.outbox.get(s.id))!);
    for (let n = 1; n <= 2; n += 1) {
      const later = T0 + n * 60_000;
      const again = { ...job(s.token, { identityKey: s.identity, createdAtMs: later, nextAttemptAtMs: later, purchaseTimeMs: later - 1 }), status: 'pending' as const };
      expect(await s.repo.claimWithPlayAck(s.key, s.identity, s.meta, again)).toBe('already_owned');
      const reopened = await new FirestorePlayAckOutbox(raw(client())).get(s.id);
      mark(`k1-reopen-${n}`, JSON.stringify({ status: reopened?.status, reopenCount: reopened?.reopenCount }));
      expect(reopened).toMatchObject({ status: 'pending', createdAtMs: created, purchaseTimeMs: purchase, attempts: 0, reopenCount: n });
      expect(ackBudgetEndMs(reopened!)).toBe(endBefore);
      if (n === 1) {
        const held = await s.outbox.claim(s.id, { nowMs: later, mode: 'due' });
        expect(await s.outbox.close(s.id, 'deadline', held!.lease, { recoverable: true })).toBe(true);
      }
    }
  });

  it('K2 recovery holds the lease while a real claimWithPlayAck reopens: fence kept, settle skips, one ack', async () => {
    const s = await stalledByClaim('k2', T0 - 80 * 60 * 60 * 1000, T0 - 81 * 60 * 60 * 1000);
    const nowR = T0 + 60_000;
    let acks = 0;
    const acknowledge = async (): Promise<PlayAcknowledgeResult> => {
      acks += 1;
      return { ok: true, permanent: false, already: acks > 1 };
    };
    let settled: string | undefined;
    let leaseDuring: unknown;
    const outcome = await recoverPremiumAck({
      outbox: new FirestorePlayAckOutbox(raw(client())),
      id: s.id,
      nowMs: nowR,
      reverify: async () => {
        const fresh = { ...job(s.token, { identityKey: s.identity, createdAtMs: nowR + 1, nextAttemptAtMs: nowR + 1 }), status: 'pending' as const };
        const claimed = await new FirestoreEntitlementRepository(raw(client()), `${run}-k2-purchaseBindings`)
          .claimWithPlayAck(s.key, s.identity, s.meta, fresh);
        mark('k2-claim-during-recover', claimed);
        leaseDuring = (await s.outbox.get(s.id))?.leaseOwner;
        settled = await settlePremiumPlayAck({
          request: { platform: 'android', productId: MONTHLY, purchaseToken: s.token },
          result: { status: 'active', reason: 'subscription_active', acknowledgementPending: true },
          identityKey: s.identity,
          outbox: new FirestorePlayAckOutbox(raw(client())),
          acknowledge,
          nowMs: nowR + 2,
        });
        mark('k2-settle-during-recover', settled);
        return { status: 'active', reason: 'subscription_active', acknowledgementPending: true };
      },
      acknowledge,
    });
    mark('k2-recover', outcome);
    expect(typeof leaseDuring).toBe('string');
    expect(settled).toBe('pending');
    expect(outcome).toBe('done');
    expect(acks).toBe(1);
    expect(await s.outbox.get(s.id)).toMatchObject({ status: 'done', leaseOwner: null, reopenCount: 1 });
    expect(await s.repo.peekOwner(s.key)).toBe(s.identity);
  });
});
