/**
 * G10C — Premium acknowledge scheduling on the REAL Firestore emulator.
 *
 * PROVES (emulator only): with the real `FirestorePlayAckOutbox` and separate
 * Firestore clients (one per worker / delivery), (1) concurrent sweeps that
 * represent repeated deliveries of the same wake task acknowledge once, never
 * double the attempt counter and request one wake name per backoff slot;
 * (2) a recover task racing a fresh client verify (settle) yields exactly one
 * acknowledge call and a done job; (3) after a restart (client terminated)
 * a new client finishes the job on the scheduled delivery without any timer;
 * (4) settle's due check (backoff) holds in real transactions: concurrent
 * verifies inside the backoff window make no acknowledge call, and at the
 * slot exactly one does.
 * DOES NOT PROVE: production Firestore behaviour, Cloud Tasks delivery,
 * scheduleTime accuracy, 409 de-duplication by the real queue (a fake
 * scheduler with the same deterministic names stands in), OIDC, or Play's
 * real acknowledge semantics (Play is a scripted fake here).
 * Emulator only (FIRESTORE_EMULATOR_HOST on loopback, project demo-oracly);
 * per-run collections and fake identities. No network request is made.
 * Not production evidence.
 * Every worker outcome is printed as `G10C_SCHED_RUN <worker> <outcome>`.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  ackJobId,
  recoverPremiumAck,
  runPremiumAckSweep,
  settlePremiumPlayAck,
} from '../src/billing/premium-play-ack.js';
import type { AckJob } from '../src/billing/premium-play-ack.js';
import {
  premiumAckRecoverTaskId,
  premiumAckWakeTaskId,
} from '../src/billing/premium-ack-wake.js';
import type { AckTaskResult, PremiumAckTaskScheduler } from '../src/billing/premium-ack-wake.js';
import type { BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/;
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!LOOPBACK.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';

const run = `g10c-${Date.now().toString(36)}`;
const h = (v: string) => createHash('sha256').update(`${run}-${v}`).digest('hex');
const MONTHLY = 'app.oracly.premium.monthly';
const WORKERS = 5;
const T0 = Date.now();
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const clients: Firestore[] = [];
function client(): Firestore {
  const firestore = new Firestore({ projectId, host, ssl: false });
  clients.push(firestore);
  return firestore;
}
const raw = (firestore: Firestore) => firestore as unknown as FirestoreLike;
const collectionFor = (name: string) => `${run}-${name}-billingAckOutbox`;

function mark(worker: string, outcome: string) {
  console.log(`G10C_SCHED_RUN ${worker} ${outcome}`);
}

/** In-process stand-in for Cloud Tasks: same deterministic names, duplicate = 409. */
function fakeScheduler() {
  const names = new Set<string>();
  let duplicates = 0;
  const add = (name: string): AckTaskResult => {
    if (names.has(name)) {
      duplicates += 1;
      return 'duplicate';
    }
    names.add(name);
    return 'scheduled';
  };
  const scheduler: PremiumAckTaskScheduler = {
    wake: async (jobId, atMs) => add(premiumAckWakeTaskId(jobId, atMs)),
    recover: async (jobId, n) => add(premiumAckRecoverTaskId(jobId, n)),
  };
  return { scheduler, names, get duplicates() { return duplicates; } };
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

function settleInput(token: string, outbox: FirestorePlayAckOutbox, nowMs: number, extra: Record<string, unknown> = {}) {
  return {
    request: { platform: 'android' as const, productId: MONTHLY, purchaseToken: token },
    result: { status: 'active' as const, reason: 'subscription_active', acknowledgementPending: true },
    identityKey: `sub:${h('owner').slice(0, 24)}`,
    outbox,
    nowMs,
    ...extra,
  };
}

const failAck = async (): Promise<PlayAcknowledgeResult> => ({ ok: false, permanent: false, already: false });

beforeAll(() => {
  console.log(`G10C_SCHED_WINDOW start ${new Date().toISOString()} run=${run}`);
});

afterAll(async () => {
  console.log(`G10C_SCHED_WINDOW end ${new Date().toISOString()} run=${run}`);
  await Promise.all(clients.map((c) => c.terminate().catch(() => undefined)));
});

describe('G10C emulator: scheduling on the real FirestorePlayAckOutbox', () => {
  it(`repeated delivery: ${WORKERS} concurrent sweeps at the wake slot → one ack, attempts unchanged`, async () => {
    const collection = collectionFor('redeliver-ok');
    const token = `tok-${h('redeliver-ok')}`;
    const id = ackJobId('android', token);
    const tasks = fakeScheduler();
    const first = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await settlePremiumPlayAck(settleInput(token, first, T0, { acknowledge: failAck, schedule: tasks.scheduler }))).toBe('pending');
    const slot = (await first.get(id))!.nextAttemptAtMs;
    expect([...tasks.names]).toEqual([premiumAckWakeTaskId(id, slot)]);
    let acks = 0;
    const tallies = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const tally = await runPremiumAckSweep({
        outbox: new FirestorePlayAckOutbox(raw(client()), collection),
        nowMs: slot,
        reverify: activePending,
        acknowledge: async () => {
          acks += 1;
          return { ok: true, permanent: false, already: acks > 1 };
        },
        schedule: tasks.scheduler,
      });
      mark(`redeliver-ok-w${i}`, JSON.stringify(tally));
      return tally;
    }));
    expect(tallies.reduce((s, t) => s + t.done, 0)).toBe(1);
    expect(acks).toBe(1);
    expect(tasks.names.size).toBe(1);
    expect(await new FirestorePlayAckOutbox(raw(client()), collection).get(id))
      .toMatchObject({ status: 'done', attempts: 1, leaseOwner: null });
  });

  it(`repeated delivery with a failing ack: attempts +1 exactly once, one new wake name`, async () => {
    const collection = collectionFor('redeliver-fail');
    const token = `tok-${h('redeliver-fail')}`;
    const id = ackJobId('android', token);
    const tasks = fakeScheduler();
    const first = new FirestorePlayAckOutbox(raw(client()), collection);
    await settlePremiumPlayAck(settleInput(token, first, T0, { acknowledge: failAck, schedule: tasks.scheduler }));
    const slot = (await first.get(id))!.nextAttemptAtMs;
    let acks = 0;
    await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const tally = await runPremiumAckSweep({
        outbox: new FirestorePlayAckOutbox(raw(client()), collection),
        nowMs: slot,
        reverify: activePending,
        acknowledge: async () => {
          acks += 1;
          return { ok: false, permanent: false, already: false };
        },
        schedule: tasks.scheduler,
      });
      mark(`redeliver-fail-w${i}`, JSON.stringify(tally));
    }));
    expect(acks).toBe(1);
    const stored = await new FirestorePlayAckOutbox(raw(client()), collection).get(id);
    expect(stored).toMatchObject({ status: 'pending', attempts: 2, leaseOwner: null });
    expect([...tasks.names]).toEqual([premiumAckWakeTaskId(id, slot), premiumAckWakeTaskId(id, stored!.nextAttemptAtMs)]);
  });

  it('recover task races a fresh verify (settle) on separate clients: one ack, done, no extra recover task', async () => {
    const collection = collectionFor('recover-race');
    const token = `tok-${h('recover-race')}`;
    const id = ackJobId('android', token);
    const tasks = fakeScheduler();
    const seed = new FirestorePlayAckOutbox(raw(client()), collection);
    expect(await seed.enqueue(job(token, { createdAtMs: T0 - 80 * HOUR, nextAttemptAtMs: T0 - 80 * HOUR }))).toBe('enqueued');
    const stall = await runPremiumAckSweep({ outbox: seed, nowMs: T0, reverify: activePending, schedule: tasks.scheduler });
    mark('recover-race-stall', JSON.stringify(stall));
    expect(stall).toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
    expect([...tasks.names]).toEqual([premiumAckRecoverTaskId(id, 1), premiumAckRecoverTaskId(id, 2)]);
    let acks = 0;
    const acknowledge = async (): Promise<PlayAcknowledgeResult> => {
      acks += 1;
      return { ok: true, permanent: false, already: acks > 1 };
    };
    const [recovered, settled] = await Promise.all([
      recoverPremiumAck({
        outbox: new FirestorePlayAckOutbox(raw(client()), collection),
        id,
        nowMs: T0 + MIN,
        reverify: activePending,
        acknowledge,
      }),
      settlePremiumPlayAck(settleInput(token, new FirestorePlayAckOutbox(raw(client()), collection), T0 + MIN, {
        acknowledge,
        schedule: tasks.scheduler,
      })),
    ]);
    mark('recover-race-recover', recovered);
    mark('recover-race-settle', settled);
    expect(acks).toBe(1);
    // Order-independent, exhaustive: either recovery held the lease (the
    // reopen keeps a live lease → settle cannot claim) and finished, or the
    // reopen landed first (job pending → recovery claim refused) and settle
    // acknowledged. No other pair is allowed.
    expect([['done', 'pending'], ['skipped', 'acknowledged']]).toContainEqual([recovered, settled]);
    expect(await new FirestorePlayAckOutbox(raw(client()), collection).get(id)).toMatchObject({ status: 'done', leaseOwner: null });
    expect(tasks.names.size).toBe(2);
  });

  it('restart: the scheduling client is terminated; a new client finishes on the scheduled delivery (no timer)', async () => {
    const collection = collectionFor('restart');
    const token = `tok-${h('restart')}`;
    const id = ackJobId('android', token);
    const tasks = fakeScheduler();
    const firstClient = client();
    await settlePremiumPlayAck(settleInput(token, new FirestorePlayAckOutbox(raw(firstClient), collection), T0, {
      acknowledge: failAck,
      schedule: tasks.scheduler,
    }));
    await firstClient.terminate();
    mark('restart-w0', 'scheduled-then-terminated');
    const restarted = new FirestorePlayAckOutbox(raw(client()), collection);
    const slot = (await restarted.get(id))!.nextAttemptAtMs;
    expect([...tasks.names]).toEqual([premiumAckWakeTaskId(id, slot)]);
    let acks = 0;
    const early = await runPremiumAckSweep({ outbox: restarted, nowMs: slot - 1, reverify: activePending, acknowledge: async () => {
      acks += 1;
      return { ok: true, permanent: false, already: false };
    } });
    mark('restart-w1-early', JSON.stringify(early));
    expect(early).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    const delivered = await runPremiumAckSweep({ outbox: restarted, nowMs: slot, reverify: activePending, acknowledge: async () => {
      acks += 1;
      return { ok: true, permanent: false, already: false };
    } });
    mark('restart-w1-delivered', JSON.stringify(delivered));
    expect(delivered.done).toBe(1);
    expect(acks).toBe(1);
    expect(await new FirestorePlayAckOutbox(raw(client()), collection).get(id)).toMatchObject({ status: 'done', attempts: 1 });
  });

  it(`settle backoff in real transactions: ${WORKERS} verifies in the window → 0 acks, one slot; at the slot → one ack`, async () => {
    const collection = collectionFor('backoff');
    const token = `tok-${h('backoff')}`;
    const id = ackJobId('android', token);
    const tasks = fakeScheduler();
    await settlePremiumPlayAck(settleInput(token, new FirestorePlayAckOutbox(raw(client()), collection), T0, {
      acknowledge: failAck,
      schedule: tasks.scheduler,
    }));
    const slot = (await new FirestorePlayAckOutbox(raw(client()), collection).get(id))!.nextAttemptAtMs;
    let acks = 0;
    const acknowledge = async (): Promise<PlayAcknowledgeResult> => {
      acks += 1;
      return { ok: true, permanent: false, already: acks > 1 };
    };
    const inWindow = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const result = await settlePremiumPlayAck(settleInput(token, new FirestorePlayAckOutbox(raw(client()), collection), T0 + 1_000 + i, {
        acknowledge,
        schedule: tasks.scheduler,
      }));
      mark(`backoff-window-w${i}`, result);
      return result;
    }));
    expect(inWindow.every((r) => r === 'pending')).toBe(true);
    expect(acks).toBe(0);
    expect([...tasks.names]).toEqual([premiumAckWakeTaskId(id, slot)]);
    expect(tasks.duplicates).toBe(WORKERS);
    expect(await new FirestorePlayAckOutbox(raw(client()), collection).get(id)).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAtMs: slot });
    const atSlot = await Promise.all(Array.from({ length: WORKERS }, async (_, i) => {
      const result = await settlePremiumPlayAck(settleInput(token, new FirestorePlayAckOutbox(raw(client()), collection), slot, {
        acknowledge,
        schedule: tasks.scheduler,
      }));
      mark(`backoff-slot-w${i}`, result);
      return result;
    }));
    expect(atSlot.filter((r) => r === 'acknowledged')).toHaveLength(1);
    expect(acks).toBe(1);
    expect(await new FirestorePlayAckOutbox(raw(client()), collection).get(id)).toMatchObject({ status: 'done', attempts: 1 });
  });
});
