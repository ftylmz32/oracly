/**
 * G10A — Play acknowledge outbox: time budget, stalled + recovery, lease,
 * 401/403 as auth/config (never permanent), uncertain ack, and no second
 * entitlement. Fake Play (scripted fetch) and fake stores only. No live calls.
 * Not production evidence; Firestore atomicity is proven only by the
 * emulator file `emulator/premium-ack-lease.test.ts`.
 */

import { describe, expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../src/config.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';

/**
 * Test-only: the verify route builds its ack outbox with `new Firestore()`
 * (createPremiumAckOutbox). While `injected.firestore` is set, that
 * constructor returns the same fake store the entitlement repository uses,
 * so settle, sweep and claimWithPlayAck share ONE store as in production.
 * Otherwise the real class is used unchanged. No production code flag.
 */
const injected = vi.hoisted(() => ({ firestore: null as unknown }));
vi.mock('@google-cloud/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google-cloud/firestore')>();
  function Firestore(this: unknown, ...args: unknown[]) {
    if (injected.firestore) return injected.firestore;
    return new (actual.Firestore as unknown as new (...a: unknown[]) => object)(...args);
  }
  return { ...actual, Firestore };
});
import { runPremiumAckTimerSweep } from '../src/routes/premium-ack-sweep.js';
import { createGooglePlayVerifier } from '../src/billing/google-play.js';
import {
  PLAY_ACK_DEADLINE_MS,
  PLAY_ACK_REQUEST_TIMEOUT_MS,
  classifyAckHttp,
} from '../src/billing/google-play-acknowledge.js';
import {
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  PLAY_ACK_LEASE_MS,
  PLAY_ACK_SAFETY_MS,
  ackBudgetEndMs,
  ackJobId,
  nextAckAttemptAtMs,
  recoverPremiumAck,
  runPremiumAckRecovery,
  runPremiumAckSweep,
  settlePremiumPlayAck,
} from '../src/billing/premium-play-ack.js';
import type { AckJob, PremiumAckOutbox } from '../src/billing/premium-play-ack.js';
import {
  FirestoreEntitlementRepository,
  purchaseBindingKey,
} from '../src/billing/entitlement-repository.js';
import type {
  EntitlementBindingRepository,
  FirestoreDocRefLike,
  FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, StoreVerifier } from '../src/billing/types.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { signHs256, testApp, testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';
/** Realistic epoch so purchase times before T0 stay positive. */
const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

type Step =
  | { kind: 'status'; status: number; body?: unknown }
  | { kind: 'throw'; error: Error }
  | { kind: 'ack-then-throw'; error: Error };

function timeoutError(): Error {
  const error = new Error('The operation was aborted due to timeout');
  error.name = 'TimeoutError';
  return error;
}

/** Scripted fake Play with its own acknowledgement state. */
function fakePlay(options: { verify?: Step[]; ack?: Step[] } = {}) {
  const verifySteps = [...(options.verify ?? [])];
  const ackSteps = [...(options.ack ?? [])];
  const state = { acknowledged: false };
  const calls = { verify: 0, ack: 0 };
  const subscription = () => ({
    kind: 'status' as const,
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      acknowledgementState: state.acknowledged
        ? 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED'
        : 'ACKNOWLEDGEMENT_STATE_PENDING',
      lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
    },
  });
  const respond = async (step: Step): Promise<Response> => {
    if (step.kind === 'throw') throw step.error;
    if (step.kind === 'ack-then-throw') {
      state.acknowledged = true;
      throw step.error;
    }
    return new Response(step.body == null ? null : JSON.stringify(step.body), { status: step.status });
  };
  const verifier = createGooglePlayVerifier({
    packageName: 'app.oracly',
    credentials: null,
    useApplicationDefaultCredentials: true,
    getAccessToken: async () => 'fake-access-token',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes(':acknowledge')) {
        calls.ack += 1;
        const step = ackSteps.length > 1 ? ackSteps.shift()! : ackSteps[0];
        if (!step) {
          state.acknowledged = true;
          return new Response(null, { status: 204 });
        }
        const response = await respond(step);
        if (response.status === 204) state.acknowledged = true;
        return response;
      }
      calls.verify += 1;
      const step = verifySteps.length > 1 ? verifySteps.shift()! : verifySteps[0];
      return respond(step ?? subscription());
    },
  });
  return {
    calls,
    state,
    reverify: (job: AckJob) => verifier.verify({ platform: 'android', productId: job.productId, purchaseToken: job.purchaseToken }),
    acknowledge: verifier.acknowledge!.bind(verifier),
  };
}

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: 'user-a',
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

async function seeded(token: string, overrides: Partial<AckJob> = {}, outbox: PremiumAckOutbox = new MemoryPlayAckOutbox()) {
  const entry = job(token, overrides);
  expect(await outbox.enqueue(entry)).toBe('enqueued');
  return { outbox, entry };
}

/** Runs the 5-minute in-process timer from `from` to `to` (inclusive). */
async function runTimer(
  outbox: PremiumAckOutbox,
  from: number,
  to: number,
  deps: { reverify: (job: AckJob) => Promise<BillingVerifyResult>; acknowledge?: StoreVerifier['acknowledge'] },
  onTick?: (now: number) => Promise<void>,
) {
  const sum = { done: 0, closed: 0, pending: 0, attention: 0, ticks: 0 };
  for (let now = from; now <= to; now += 5 * MIN) {
    const tally = await runPremiumAckSweep({ outbox, nowMs: now, reverify: deps.reverify, acknowledge: deps.acknowledge });
    sum.done += tally.done;
    sum.closed += tally.closed;
    sum.pending += tally.pending;
    sum.attention += tally.attention;
    sum.ticks += 1;
    if (onTick) await onTick(now);
  }
  return sum;
}

const active = (pending: boolean): BillingVerifyResult => ({
  ...billingResult('active', 'subscription_active'),
  acknowledgementPending: pending,
});

describe('G10A time budget', () => {
  it('budget end is createdAt + 72 h - 1 h, and the schedule allows exactly 20 automatic attempts', () => {
    expect(PLAY_ACK_SAFETY_MS).toBe(HOUR);
    expect(ackBudgetEndMs({ createdAtMs: T0 })).toBe(T0 + PLAY_ACK_DEADLINE_MS - HOUR);
    const offsets: number[] = [];
    let now = T0;
    let attempts = 0;
    while (now < ackBudgetEndMs({ createdAtMs: T0 })) {
      offsets.push((now - T0) / MIN);
      now = nextAckAttemptAtMs({ createdAtMs: T0, attempts }, now);
      attempts += 1;
    }
    expect(offsets.length).toBe(20);
    expect(offsets.slice(0, 9)).toEqual([0, 5, 15, 35, 75, 155, 315, 635, 955]);
    expect(offsets[18]).toBe(4155);
    expect(offsets[19]).toBe(4245);
    expect(now).toBe(ackBudgetEndMs({ createdAtMs: T0 }));
  });

  it('the lease is longer than one acknowledge request', () => {
    expect(PLAY_ACK_LEASE_MS).toBeGreaterThan(PLAY_ACK_REQUEST_TIMEOUT_MS);
  });
});

describe('G10A acknowledge status-code classification', () => {
  it('401/403 are auth (never permanent); 408/429 rate limited; 5xx server; other 4xx rejected', () => {
    expect(classifyAckHttp(401)).toEqual({ permanent: false, failure: 'auth' });
    expect(classifyAckHttp(403)).toEqual({ permanent: false, failure: 'auth' });
    expect(classifyAckHttp(408)).toEqual({ permanent: false, failure: 'rate_limited' });
    expect(classifyAckHttp(429)).toEqual({ permanent: false, failure: 'rate_limited' });
    expect(classifyAckHttp(500)).toEqual({ permanent: false, failure: 'server' });
    expect(classifyAckHttp(503)).toEqual({ permanent: false, failure: 'server' });
    expect(classifyAckHttp(400)).toEqual({ permanent: true, failure: 'rejected' });
    expect(classifyAckHttp(404)).toEqual({ permanent: true, failure: 'rejected' });
  });

  it('ack 401/403 keeps the job pending, flagged, with a visible reason', async () => {
    for (const status of [401, 403]) {
      const { outbox, entry } = await seeded(`ack-auth-${status}`);
      const play = fakePlay({ ack: [{ kind: 'status', status }] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally).toEqual({ done: 0, closed: 0, pending: 1, attention: 1 });
      const stored = await outbox.get(entry.id);
      expect(stored?.status).toBe('pending');
      expect(stored?.attempts).toBe(1);
      expect(stored?.lastReason).toBe(`ack_auth_${status}`);
      expect(stored?.leaseOwner).toBeNull();
      expect(stored!.nextAttemptAtMs).toBe(T0 + 5 * MIN);
    }
  });

  it('ack 429 / 5xx / network / timeout keep the job pending with their reason', async () => {
    const cases: Array<[Step, string]> = [
      [{ kind: 'status', status: 429 }, 'ack_rate_limited'],
      [{ kind: 'status', status: 500 }, 'ack_server_500'],
      [{ kind: 'status', status: 503 }, 'ack_server_503'],
      [{ kind: 'throw', error: new TypeError('fetch failed') }, 'ack_uncertain'],
      [{ kind: 'throw', error: timeoutError() }, 'ack_uncertain'],
    ];
    for (const [step, reason] of cases) {
      const { outbox, entry } = await seeded(`ack-${reason}-${step.kind}`);
      const play = fakePlay({ ack: [step] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally.closed).toBe(0);
      expect(tally.pending).toBe(1);
      const stored = await outbox.get(entry.id);
      expect(stored?.status).toBe('pending');
      expect(stored?.attempts).toBe(1);
      expect(stored?.lastReason).toBe(reason);
    }
  });

  it('ack 400/404 early: no stall — kept pending, flagged; the next reverify decides (refunded → terminal)', async () => {
    for (const status of [400, 404]) {
      const { outbox, entry } = await seeded(`ack-rejected-${status}`);
      const play = fakePlay({
        verify: [
          { kind: 'status', status: 200, body: { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING', lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }] } },
          { kind: 'status', status: 410 },
        ],
        ack: [{ kind: 'status', status, body: { error: { message: 'Invalid token' } } }],
      });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally).toEqual({ done: 0, closed: 0, pending: 1, attention: 1 });
      const stored = await outbox.get(entry.id);
      expect(stored).toMatchObject({ status: 'pending', attempts: 1, lastReason: `ack_rejected_${status}`, leaseOwner: null });
      expect(stored!.nextAttemptAtMs).toBe(T0 + 5 * MIN);
      // Play now reports the token gone (refund): definitive terminal close, no second ack.
      const next = await runPremiumAckSweep({ outbox, nowMs: stored!.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(next).toEqual({ done: 0, closed: 1, pending: 0, attention: 0 });
      expect(await outbox.get(entry.id)).toMatchObject({ status: 'closed', recoverable: false, lastReason: 'inactive' });
      expect(play.calls).toEqual({ verify: 2, ack: 1 });
    }
  });

  it('ack 400 while Play keeps saying active+pending: bounded retry, stalled at the budget end with attention and a timer warn', async () => {
    const { outbox, entry } = await seeded('ack-rejected-active');
    const play = fakePlay({ ack: [{ kind: 'status', status: 400 }] });
    const sum = await runTimer(outbox, T0, ackBudgetEndMs(entry) - 5 * MIN, play);
    expect(play.calls).toEqual({ verify: 20, ack: 20 });
    expect(sum).toMatchObject({ done: 0, closed: 0, pending: 20, attention: 20 });
    expect((await outbox.get(entry.id))?.status).toBe('pending');
    // The stalling tick goes through the in-process timer: one warn, counts only.
    const entries: Array<{ level: string; fields: unknown; message: unknown }> = [];
    const record = (level: string) => (fields: unknown, message?: unknown) => entries.push({ level, fields, message });
    const log = { warn: record('warn'), info: record('info'), error: record('error'), debug: record('debug'), trace: record('trace'), fatal: record('fatal') } as unknown as FastifyBaseLogger;
    await runPremiumAckTimerSweep(log, { outbox, reverify: play.reverify as never, acknowledge: play.acknowledge }, ackBudgetEndMs(entry));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'warn', message: 'premium_ack_sweep', fields: { ackClosed: 1, ackAttention: 1, ackDone: 0, ackPending: 0 } });
    expect(JSON.stringify(entries)).not.toContain('ack-rejected-active');
    expect(await outbox.get(entry.id)).toMatchObject({
      status: 'closed',
      recoverable: true,
      lastReason: 'deadline',
      lastFailure: 'ack_rejected_400',
    });
    expect(play.calls).toEqual({ verify: 20, ack: 20 });
  });
});

describe('G10A reverify 401/403/429/5xx/network/timeout', () => {
  it('never closes; 401/403 are flagged as config every sweep', async () => {
    const cases: Array<[Step, string, number]> = [
      [{ kind: 'status', status: 401 }, 'reverify_play_http_401', 1],
      [{ kind: 'status', status: 403 }, 'reverify_play_http_403', 1],
      [{ kind: 'status', status: 429 }, 'reverify_play_http_429', 0],
      [{ kind: 'status', status: 503 }, 'reverify_play_http_503', 0],
      [{ kind: 'throw', error: new TypeError('fetch failed') }, 'reverify_provider_unavailable', 0],
      [{ kind: 'throw', error: timeoutError() }, 'reverify_provider_unavailable', 0],
    ];
    for (const [step, reason, attention] of cases) {
      const { outbox, entry } = await seeded(`rv-${reason}-${step.kind}`);
      const play = fakePlay({ verify: [step] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally).toEqual({ done: 0, closed: 0, pending: 1, attention });
      expect(play.calls.ack).toBe(0);
      const stored = await outbox.get(entry.id);
      expect(stored?.status).toBe('pending');
      expect(stored?.lastReason).toBe(reason);
    }
  });
});

describe('G10A long configuration outage', () => {
  it('provider_not_configured for hours: kept, flagged, stalled at the budget end, then recovered', async () => {
    const { outbox, entry } = await seeded('outage-config');
    let reverifies = 0;
    const down = async (): Promise<BillingVerifyResult> => {
      reverifies += 1;
      return billingResult('unverified', 'provider_not_configured');
    };
    let acks = 0;
    const acknowledge = async () => {
      acks += 1;
      return { ok: true, permanent: false, already: false };
    };
    let pendingAt12h: string | undefined;
    const sum = await runTimer(outbox, T0, T0 + 80 * HOUR, { reverify: down, acknowledge }, async (now) => {
      if (now === T0 + 12 * HOUR) pendingAt12h = (await outbox.get(entry.id))?.status;
    });
    expect(pendingAt12h).toBe('pending');
    expect(reverifies).toBe(20);
    expect(acks).toBe(0);
    expect(sum.pending).toBe(20);
    expect(sum.attention).toBe(21);
    expect(sum.closed).toBe(1);
    const stalled = await outbox.get(entry.id);
    expect(stalled).toMatchObject({
      status: 'closed',
      recoverable: true,
      lastReason: 'deadline',
      lastFailure: 'reverify_provider_not_configured',
      attempts: 20,
    });
    expect((await outbox.listRecoverable()).map((item) => item.id)).toEqual([entry.id]);

    // Recovery while still unconfigured: stays stalled, nothing acknowledged.
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + 81 * HOUR, reverify: down, acknowledge })).toBe('stalled');
    expect((await outbox.get(entry.id))?.lastFailure).toBe('recover_reverify_provider_not_configured');
    expect(acks).toBe(0);

    // Configuration fixed: recovery reverifies (active, pending) and acks once.
    const recovered = await runPremiumAckRecovery({
      outbox,
      nowMs: T0 + 82 * HOUR,
      reverify: async () => active(true),
      acknowledge,
    });
    expect(recovered).toEqual({ done: 1, terminal: 0, stalled: 0, skipped: 0 });
    expect(acks).toBe(1);
    expect((await outbox.get(entry.id))).toMatchObject({ status: 'done', lastReason: 'acknowledged', recoverable: false });
    expect(await outbox.listRecoverable()).toEqual([]);
  });

  it('ack 403 for the whole window never loses the job; recovery after the fix acknowledges', async () => {
    const { outbox, entry } = await seeded('outage-403');
    const play = fakePlay({ ack: [{ kind: 'status', status: 403 }] });
    const sum = await runTimer(outbox, T0, T0 + 75 * HOUR, play);
    expect(play.calls.verify).toBe(20);
    expect(play.calls.ack).toBe(20);
    expect(sum.attention).toBe(21);
    expect(await outbox.get(entry.id)).toMatchObject({
      status: 'closed',
      recoverable: true,
      lastReason: 'deadline',
      lastFailure: 'ack_auth_403',
    });
    const fixed = fakePlay();
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + 76 * HOUR, ...fixed })).toBe('done');
    expect(fixed.calls.ack).toBe(1);
    expect(fixed.state.acknowledged).toBe(true);
  });
});

describe('G10A recovery after the budget', () => {
  async function stalledJob(token: string, outbox: PremiumAckOutbox = new MemoryPlayAckOutbox()) {
    const { entry } = await seeded(token, { createdAtMs: T0 - PLAY_ACK_DEADLINE_MS }, outbox);
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      reverify: async () => { throw new Error('must not reverify past the budget'); },
    });
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline' });
    return { outbox, entry };
  }

  it('refunded / canceled on Play → definitive terminal close, no ack, not recoverable again', async () => {
    for (const [step, expectedReason] of [
      [{ kind: 'status', status: 410 }, 'inactive'],
      [{ kind: 'status', status: 200, body: { subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED', lineItems: [{ productId: MONTHLY }] } }, 'expired'],
    ] as Array<[Step, string]>) {
      const { outbox, entry } = await stalledJob(`refunded-${JSON.stringify(step)}`);
      const play = fakePlay({ verify: [step] });
      expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + HOUR, ...play })).toBe('terminal');
      expect(play.calls.ack).toBe(0);
      const stored = await outbox.get(entry.id);
      expect(stored?.status).toBe('closed');
      expect(stored?.recoverable).toBe(false);
      expect(stored?.lastReason).toBe(expectedReason);
      expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + 2 * HOUR, ...play })).toBe('skipped');
      expect(play.calls.verify).toBe(1);
    }
  });

  it('D-209 R1: a single Play 404 on recovery is not definitive → stalled, still recoverable, no ack', async () => {
    const { outbox, entry } = await stalledJob('unconfirmed-404');
    const play = fakePlay({ verify: [{ kind: 'status', status: 404 }] });
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + HOUR, ...play })).toBe('stalled');
    expect(play.calls.ack).toBe(0);
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('closed');
    expect(stored?.recoverable).toBe(true);
  });

  it('still active and pending on Play → one ack → done', async () => {
    const { outbox, entry } = await stalledJob('still-active');
    const play = fakePlay();
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + HOUR, ...play })).toBe('done');
    expect(play.calls).toEqual({ verify: 1, ack: 1 });
    expect((await outbox.get(entry.id))?.status).toBe('done');
  });

  it('already acknowledged on Play → done without an ack call', async () => {
    const { outbox, entry } = await stalledJob('already-on-play');
    const play = fakePlay();
    play.state.acknowledged = true;
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + HOUR, ...play })).toBe('done');
    expect(play.calls).toEqual({ verify: 1, ack: 0 });
  });

  it('a transient reverify or a failed ack leaves it stalled, never pending, never deleted', async () => {
    const { outbox, entry } = await stalledJob('stays-stalled');
    const flaky = fakePlay({ verify: [{ kind: 'status', status: 503 }] });
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + HOUR, ...flaky })).toBe('stalled');
    const failingAck = fakePlay({ ack: [{ kind: 'status', status: 503 }] });
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: T0 + 2 * HOUR, ...failingAck })).toBe('stalled');
    expect(await outbox.get(entry.id)).toMatchObject({
      status: 'closed',
      recoverable: true,
      lastFailure: 'recover_ack_server_503',
      leaseOwner: null,
    });
    expect(await outbox.listDue(T0 + 100 * HOUR)).toEqual([]);
  });

  it('a fresh client verify re-enqueues a stalled job as pending (existing recovery path)', async () => {
    const { outbox, entry } = await stalledJob('re-enqueue');
    let acks = 0;
    const settled = await settlePremiumPlayAck({
      request: { platform: 'android', productId: MONTHLY, purchaseToken: 're-enqueue' },
      result: active(true),
      identityKey: 'user-a',
      outbox,
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      nowMs: T0 + HOUR,
    });
    expect(settled).toBe('acknowledged');
    expect(acks).toBe(1);
    expect((await outbox.get(entry.id))?.status).toBe('done');
  });

  it('recovery works the same on the durable outbox after a restart', async () => {
    const store = fakeFirestore();
    const { entry } = await stalledJob('durable-stalled', new FirestorePlayAckOutbox(store.firestore));
    const restarted = new FirestorePlayAckOutbox(store.firestore);
    expect((await restarted.listRecoverable()).map((item) => item.id)).toEqual([entry.id]);
    const play = fakePlay();
    expect(await recoverPremiumAck({ outbox: restarted, id: entry.id, nowMs: T0 + HOUR, ...play })).toBe('done');
    expect((await restarted.get(entry.id))?.status).toBe('done');
  });
});

describe('G10A uncertain acknowledge', () => {
  it('ack reached Play but timed out: retry finds it acknowledged → one done, no second ack', async () => {
    const { outbox, entry } = await seeded('uncertain-landed');
    const play = fakePlay({ ack: [{ kind: 'ack-then-throw', error: timeoutError() }] });
    const first = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(first).toEqual({ done: 0, closed: 0, pending: 1, attention: 0 });
    expect(play.state.acknowledged).toBe(true);
    const retained = await outbox.get(entry.id);
    expect(retained?.lastReason).toBe('ack_uncertain');
    const second = await runPremiumAckSweep({ outbox, nowMs: retained!.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(second).toEqual({ done: 1, closed: 0, pending: 0, attention: 0 });
    expect(play.calls.ack).toBe(1);
    expect((await outbox.get(entry.id))?.status).toBe('done');
  });

  it('Play lags (reverify still pending): the second ack is answered "already acknowledged" → done', async () => {
    const { outbox, entry } = await seeded('uncertain-lag');
    const play = fakePlay({
      verify: [{
        kind: 'status',
        status: 200,
        body: {
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
          lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
        },
      }],
      ack: [
        { kind: 'ack-then-throw', error: new TypeError('fetch failed') },
        { kind: 'status', status: 400, body: { error: { message: 'The purchase is already acknowledged.' } } },
      ],
    });
    await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    const retained = await outbox.get(entry.id);
    const second = await runPremiumAckSweep({ outbox, nowMs: retained!.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(second.done).toBe(1);
    expect(play.calls.ack).toBe(2);
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'done', attempts: 1 });
    const third = await runPremiumAckSweep({ outbox, nowMs: retained!.nextAttemptAtMs + HOUR, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(third).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(play.calls.ack).toBe(2);
  });
});

describe('G10A lease semantics (memory and fake durable outbox)', () => {
  for (const [name, make] of [
    ['memory', () => new MemoryPlayAckOutbox()],
    ['firestore-fake', () => new FirestorePlayAckOutbox(fakeFirestore().firestore)],
  ] as const) {
    it(`${name}: one holder, expiry takeover, stale writer fenced, attempts never doubled`, async () => {
      const outbox: PremiumAckOutbox = make();
      const { entry } = await seeded(`lease-${name}`, {}, outbox);
      const a = await outbox.claim(entry.id, { nowMs: T0, mode: 'due' });
      expect(a).not.toBeNull();
      expect(await outbox.claim(entry.id, { nowMs: T0 + 1, mode: 'due' })).toBeNull();
      expect(await outbox.claim(entry.id, { nowMs: T0 + PLAY_ACK_LEASE_MS - 1, mode: 'pending' })).toBeNull();
      // Worker A "crashes": its lease expires, B takes over.
      const b = await outbox.claim(entry.id, { nowMs: T0 + PLAY_ACK_LEASE_MS, mode: 'due' });
      expect(b).not.toBeNull();
      expect(b!.lease).not.toBe(a!.lease);
      expect(await outbox.recordFailure(entry.id, 'transient', T0 + HOUR, a!.lease)).toBe(false);
      expect(await outbox.markDone(entry.id, a!.lease)).toBe(false);
      expect(await outbox.close(entry.id, 'deadline', a!.lease, { recoverable: true })).toBe(false);
      expect(await outbox.release(entry.id, a!.lease)).toBe(false);
      expect(await outbox.recordFailure(entry.id, 'transient', T0 + HOUR, b!.lease)).toBe(true);
      // B released by writing; its token is spent too.
      expect(await outbox.recordFailure(entry.id, 'transient', T0 + 2 * HOUR, b!.lease)).toBe(false);
      const stored = await outbox.get(entry.id);
      expect(stored).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAtMs: T0 + HOUR, leaseOwner: null });
      // Not due yet → no due claim; recover mode never takes a pending job.
      expect(await outbox.claim(entry.id, { nowMs: T0 + HOUR - 1, mode: 'due' })).toBeNull();
      expect(await outbox.claim(entry.id, { nowMs: T0 + HOUR, mode: 'recover' })).toBeNull();
      expect(await outbox.claim('missing', { nowMs: T0, mode: 'due' })).toBeNull();
    });
  }

  it('memory: concurrent claims on one job yield exactly one lease', async () => {
    const { outbox, entry } = await seeded('lease-race');
    const claims = await Promise.all(Array.from({ length: 8 }, () => outbox.claim(entry.id, { nowMs: T0, mode: 'due' })));
    expect(claims.filter(Boolean)).toHaveLength(1);
  });

  it('settle does not acknowledge a job a sweep is holding', async () => {
    const { outbox, entry } = await seeded('held-by-sweep');
    expect(await outbox.claim(entry.id, { nowMs: T0, mode: 'due' })).not.toBeNull();
    let acks = 0;
    const settled = await settlePremiumPlayAck({
      request: { platform: 'android', productId: MONTHLY, purchaseToken: 'held-by-sweep' },
      result: active(true),
      identityKey: 'user-a',
      outbox,
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      nowMs: T0 + 1,
    });
    expect(settled).toBe('pending');
    expect(acks).toBe(0);
    expect((await outbox.get(entry.id))?.attempts).toBe(0);
  });

  it('a sweep that loses its lease mid-call does not count or write (no double attempt)', async () => {
    const { outbox, entry } = await seeded('lost-mid-call');
    let stolen: string | null = null;
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      reverify: async () => {
        // Reverify hangs past the lease; another worker takes over.
        stolen = (await outbox.claim(entry.id, { nowMs: T0 + PLAY_ACK_LEASE_MS, mode: 'due' }))?.lease ?? null;
        return billingResult('error', 'play_http_503');
      },
    });
    expect(stolen).not.toBeNull();
    expect(tally).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'pending', attempts: 0, leaseOwner: stolen });
  });
});

describe('G10A no second entitlement (call-level spy on the route repository)', () => {
  const authed = () => testConfig({
    AI_DEV_AUTH_BYPASS: 'false',
    AI_AUTH_REQUIRED: 'true',
    AI_JWT_SECRET: 'billing-test-secret',
    AI_JWT_ISSUER: 'https://issuer.example',
    AI_JWT_AUDIENCE: 'oracly-ai',
    FIREBASE_PROJECT_ID: '',
    AI_JWKS_URL: '',
  });
  const bearer = (sub: string) => `Bearer ${signHs256('billing-test-secret', { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

  /** Verify route with the durable outbox on the SAME fake store as the repository. */
  async function durableBillingApp(firestore: FirestoreLike, repository: EntitlementBindingRepository, google: StoreVerifier) {
    const config = { ...authed(), entitlementDurableRequired: true, firebaseProjectId: 'demo-oracly', readingTaskQueue: null } as AppConfig;
    const app = Fastify();
    injected.firestore = firestore;
    try {
      await registerBillingRoutes(app, config, { google }, repository, new MemorySharedWindowStore());
    } finally {
      injected.firestore = null;
    }
    await app.ready();
    return app;
  }

  function spied(repository: EntitlementBindingRepository) {
    const calls: Array<{ method: string; identity?: unknown }> = [];
    const spy = new Proxy(repository, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls.push({ method: String(prop), identity: args[1] });
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    return { spy, calls };
  }

  it('verify → claim once per request; failed ack + retry + sweep + recovery on ONE store: no second grant', async () => {
    const store = fakeFirestore();
    const { spy, calls } = spied(new FirestoreEntitlementRepository(store.firestore));
    let acks = 0;
    const google: StoreVerifier = {
      get configured() { return true; },
      verify: async () => active(true),
      acknowledge: async () => {
        acks += 1;
        return acks === 1
          ? { ok: false, permanent: false, already: false }
          : { ok: true, permanent: false, already: false };
      },
    };
    const app = await durableBillingApp(store.firestore, spy, google);
    const body = { platform: 'android', productId: MONTHLY, purchaseToken: 'spy-token' };
    const post = (sub: string) => app.inject({ method: 'POST', url: '/v1/billing/verify', headers: { authorization: bearer(sub) }, payload: body });

    const jobId = ackJobId('android', 'spy-token');
    expect((await post('user-a')).json()).toMatchObject({ status: 'active' });
    // One store: the job written with the claim is the job settle retried.
    expect(store.doc('billingAckOutbox', jobId)).toMatchObject({ status: 'pending', attempts: 1, lastReason: 'transient', leaseOwner: null });
    const retryAt = Number(store.doc('billingAckOutbox', jobId)?.nextAttemptAtMs);
    expect(retryAt).toBeGreaterThan(Date.now());
    expect((await post('user-a')).json()).toMatchObject({ status: 'active' });
    // G10C — settle has a due check: the second verify is inside the backoff
    // window → no ack attempt, the job is unchanged (still pending).
    expect(acks).toBe(1);
    expect(store.doc('billingAckOutbox', jobId)).toMatchObject({ status: 'pending', attempts: 1, lastReason: 'transient', nextAttemptAtMs: retryAt, leaseOwner: null });
    // The sweep at nextAttemptAtMs acknowledges it: 1 failed + 1 ok.
    const dueSweep = await runPremiumAckSweep({
      outbox: new FirestorePlayAckOutbox(store.firestore),
      nowMs: retryAt,
      reverify: async () => active(true),
      acknowledge: google.acknowledge,
    });
    expect(dueSweep).toEqual({ done: 1, closed: 0, pending: 0, attention: 0 });
    expect(store.doc('billingAckOutbox', jobId)).toMatchObject({ status: 'done', attempts: 1, lastReason: 'acknowledged' });
    expect((await post('user-b')).json()).toMatchObject({ status: 'unverified', reason: 'purchase_bound_to_other_account' });
    expect(acks).toBe(2);

    const writes = calls.filter((c) => c.method === 'claim' || c.method === 'claimWithPlayAck' || c.method === 'recordStatus');
    expect(writes).toEqual([
      { method: 'claimWithPlayAck', identity: keyOf('user-a') },
      { method: 'claimWithPlayAck', identity: keyOf('user-a') },
    ]);
    expect(calls.filter((c) => c.method === 'peekOwner')).toHaveLength(3);

    // Data: exactly one binding document, owned by user-a; one ack job.
    expect(store.ids('purchaseBindings')).toHaveLength(1);
    expect(store.doc('purchaseBindings', store.ids('purchaseBindings')[0])?.identityKey).toBe(keyOf('user-a'));
    expect(store.ids('billingAckOutbox').sort()).toEqual([jobId, 'index'].sort());

    // Sweep and recovery on the same store: the job is already done, nothing to do, no repository call.
    const before = calls.length;
    const outbox = new FirestorePlayAckOutbox(store.firestore);
    const sweep = await runPremiumAckSweep({ outbox, nowMs: Date.now() + HOUR, reverify: async () => active(true), acknowledge: google.acknowledge });
    expect(sweep).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    const recovery = await runPremiumAckRecovery({ outbox, nowMs: Date.now() + 2 * HOUR, reverify: async () => active(true), acknowledge: google.acknowledge });
    expect(recovery).toEqual({ done: 0, terminal: 0, stalled: 0, skipped: 0 });
    expect(acks).toBe(2);
    expect(calls.length).toBe(before);
    expect(await spy.peekOwner(purchaseBindingKey('android', 'spy-token'))).toBe(keyOf('user-a'));
    expect(store.ids('purchaseBindings')).toHaveLength(1);
    await app.close();
  });

  it('concurrent verifies by two accounts: one claim wins, one binding, owner never changes', async () => {
    const store = fakeFirestore();
    const { spy, calls } = spied(new FirestoreEntitlementRepository(store.firestore));
    // Barrier: every request has passed the owner pre-check (peekOwner → null)
    // before any verify returns, so all four reach the atomic claim.
    let arrived = 0;
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    let acks = 0;
    const google: StoreVerifier = {
      get configured() { return true; },
      verify: async () => {
        arrived += 1;
        if (arrived === 4) open();
        await gate;
        return active(true);
      },
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: acks > 1 };
      },
    };
    const app = await durableBillingApp(store.firestore, spy, google);
    const body = { platform: 'android', productId: MONTHLY, purchaseToken: 'race-token' };
    const post = (sub: string) => app.inject({ method: 'POST', url: '/v1/billing/verify', headers: { authorization: bearer(sub) }, payload: body });
    const responses = await Promise.all([post('user-a'), post('user-b'), post('user-a'), post('user-b')]);
    const statuses = responses.map((r) => r.json().status as string);
    expect(statuses).toContain('active');
    expect(store.ids('purchaseBindings')).toHaveLength(1);
    const owner = store.doc('purchaseBindings', store.ids('purchaseBindings')[0])?.identityKey as string;
    expect([keyOf('user-a'), keyOf('user-b')]).toContain(owner);
    // Every active answer belongs to the owner; every other answer is "bound to other".
    responses.forEach((r, i) => {
      const sub = i % 2 === 0 ? 'user-a' : 'user-b';
      expect(statuses[i]).toBe(keyOf(sub) === owner ? 'active' : 'unverified');
    });
    const claimWrites = calls.filter((c) => c.method === 'claimWithPlayAck' || c.method === 'claim');
    expect(calls.filter((c) => c.method === 'peekOwner')).toHaveLength(4);
    expect(claimWrites.map((c) => c.method)).toEqual(Array(4).fill('claimWithPlayAck'));
    expect(statuses.filter((s) => s === 'active')).toHaveLength(2);
    expect(statuses.filter((s) => s === 'unverified')).toHaveLength(2);
    // Only the owner's two requests reach settle on the shared store; the lease lets exactly one ack.
    expect(acks).toBe(1);
    expect(store.doc('billingAckOutbox', ackJobId('android', 'race-token'))).toMatchObject({ status: 'done', attempts: 0 });
    expect(store.ids('billingAckOutbox').sort()).toEqual([ackJobId('android', 'race-token'), 'index'].sort());
    // D-216 (P-2) — tightened: the done job holds no lease, owner or token
    // (was `leaseOwner: null` and `identityKey: owner`); no other owner either.
    const doneJob = store.doc('billingAckOutbox', ackJobId('android', 'race-token'));
    expect(doneJob?.leaseOwner).toBeUndefined();
    expect(doneJob?.identityKey).toBeUndefined();
    expect(doneJob?.purchaseToken).toBeUndefined();
    expect(calls.filter((c) => c.method === 'recordStatus')).toEqual([]);
    expect(await spy.peekOwner(purchaseBindingKey('android', 'race-token'))).toBe(owner);
    await app.close();
  });
});

describe('G10A K1 purchase-time budget and reopen', () => {
  const LIFETIME = 'app.oracly.premium.lifetime';
  const P = T0 - 10 * HOUR;

  function playWith(body: Record<string, unknown>) {
    return createGooglePlayVerifier({
      packageName: 'app.oracly',
      credentials: null,
      useApplicationDefaultCredentials: true,
      getAccessToken: async () => 'fake-access-token',
      fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }),
    });
  }

  it('verify carries purchaseTimeMillis (one-time) / startTime (subscription v2) as internal purchaseTimeMs', async () => {
    const product = await playWith({ purchaseState: 0, acknowledgementState: 0, purchaseTimeMillis: String(P) })
      .verify({ platform: 'android', productId: LIFETIME, purchaseToken: 'p1' });
    expect(product).toMatchObject({ status: 'active', acknowledgementPending: true, purchaseTimeMs: P });
    const sub = await playWith({
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      startTime: new Date(P).toISOString(),
      lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
    }).verify({ platform: 'android', productId: MONTHLY, purchaseToken: 's1' });
    expect(sub).toMatchObject({ status: 'active', purchaseTimeMs: P });
    const none = await playWith({ purchaseState: 0, acknowledgementState: 0 })
      .verify({ platform: 'android', productId: LIFETIME, purchaseToken: 'p2' });
    expect('purchaseTimeMs' in none).toBe(false);
  });

  it('budget end = min(createdAtMs, purchaseTimeMs) + 72 h - 1 h; a later purchase time never extends it', () => {
    expect(ackBudgetEndMs({ createdAtMs: T0, purchaseTimeMs: P })).toBe(P + PLAY_ACK_DEADLINE_MS - HOUR);
    expect(ackBudgetEndMs({ createdAtMs: T0, purchaseTimeMs: T0 + HOUR })).toBe(T0 + PLAY_ACK_DEADLINE_MS - HOUR);
    expect(ackBudgetEndMs({ createdAtMs: T0 })).toBe(T0 + PLAY_ACK_DEADLINE_MS - HOUR);
  });

  it('attention "near deadline" is measured from the budget start (purchase time), not the verify time', async () => {
    const reverify = async () => billingResult('error', 'play_http_503');
    const early = await seeded('near-purchase', { purchaseTimeMs: T0 - 50 * HOUR });
    const withPurchase = await runPremiumAckSweep({ outbox: early.outbox, nowMs: T0 + 11 * HOUR, reverify });
    expect(withPurchase).toEqual({ done: 0, closed: 0, pending: 1, attention: 1 });
    const control = await seeded('near-verify-only');
    const withoutPurchase = await runPremiumAckSweep({ outbox: control.outbox, nowMs: T0 + 11 * HOUR, reverify });
    expect(withoutPurchase).toEqual({ done: 0, closed: 0, pending: 1, attention: 0 });
  });

  it('settle stores purchaseTimeMs; the sweep stalls at purchase + 71 h, not verify + 71 h', async () => {
    const outbox = new MemoryPlayAckOutbox();
    await settlePremiumPlayAck({
      request: { platform: 'android', productId: MONTHLY, purchaseToken: 'timed' },
      result: { ...active(true), purchaseTimeMs: P } as BillingVerifyResult,
      identityKey: 'user-a',
      outbox,
      acknowledge: async () => ({ ok: false, permanent: false, already: false }),
      nowMs: T0,
    });
    const id = ackJobId('android', 'timed');
    expect(await outbox.get(id)).toMatchObject({ createdAtMs: T0, purchaseTimeMs: P, attempts: 1 });
    const end = P + PLAY_ACK_DEADLINE_MS - HOUR;
    const tally = await runPremiumAckSweep({ outbox, nowMs: end, reverify: async () => active(true) });
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
    expect((await outbox.get(id))?.lastReason).toBe('deadline');
  });

  it('verify route writes purchaseTimeMs into the durable job and never on the wire', async () => {
    const store = fakeFirestore();
    const google: StoreVerifier = {
      get configured() { return true; },
      verify: async () => ({ ...active(true), purchaseTimeMs: P }) as BillingVerifyResult,
      acknowledge: async () => ({ ok: false, permanent: false, already: false }),
    };
    const config = {
      ...testConfig({
        AI_DEV_AUTH_BYPASS: 'false', AI_AUTH_REQUIRED: 'true', AI_JWT_SECRET: 'billing-test-secret',
        AI_JWT_ISSUER: 'https://issuer.example', AI_JWT_AUDIENCE: 'oracly-ai', FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '',
      }),
      entitlementDurableRequired: true,
      firebaseProjectId: 'demo-oracly',
      readingTaskQueue: null,
    } as AppConfig;
    const app = Fastify();
    injected.firestore = store.firestore;
    try {
      await registerBillingRoutes(app, config, { google }, new FirestoreEntitlementRepository(store.firestore), new MemorySharedWindowStore());
    } finally {
      injected.firestore = null;
    }
    const res = await app.inject({
      method: 'POST',
      url: '/v1/billing/verify',
      headers: { authorization: `Bearer ${signHs256('billing-test-secret', { sub: 'user-a', iss: 'https://issuer.example', aud: 'oracly-ai' })}` },
      payload: { platform: 'android', productId: MONTHLY, purchaseToken: 'wire-token' },
    });
    expect(res.json()).toEqual({ status: 'active', reason: 'subscription_active' });
    expect(res.body).not.toContain('purchaseTime');
    // Same store: settle's failed ack is recorded on the job the claim wrote.
    expect(store.doc('billingAckOutbox', ackJobId('android', 'wire-token'))).toMatchObject({ purchaseTimeMs: P, status: 'pending', attempts: 1, lastReason: 'transient' });
    await app.close();
  });

  for (const [name, make] of [
    ['memory enqueue', () => {
      const outbox = new MemoryPlayAckOutbox();
      return { outbox, reopen: (job: AckJob) => outbox.enqueue(job).then(() => undefined) };
    }],
    ['durable claimWithPlayAck', () => {
      const store = fakeFirestore();
      const repo = new FirestoreEntitlementRepository(store.firestore);
      const meta = { platform: 'android' as const, productId: MONTHLY };
      return {
        outbox: new FirestorePlayAckOutbox(store.firestore) as PremiumAckOutbox,
        reopen: async (job: AckJob) => {
          await repo.claimWithPlayAck(purchaseBindingKey('android', job.purchaseToken), 'user-a', meta, { ...job, status: 'pending' });
        },
      };
    }],
  ] as const) {
    it(`${name}: reopening keeps the oldest createdAtMs/purchaseTimeMs, resets attempts, counts reopens, never extends the budget`, async () => {
      const { outbox, reopen } = make();
      const token = `reopen-${name}`;
      const first = job(token, { purchaseTimeMs: P });
      await reopen(first);
      const id = first.id;
      const end = P + PLAY_ACK_DEADLINE_MS - HOUR;
      expect(ackBudgetEndMs((await outbox.get(id))!)).toBe(end);
      // Budget spent → stalled.
      expect((await runPremiumAckSweep({ outbox, nowMs: end, reverify: async () => active(true) })).closed).toBe(1);
      for (let n = 1; n <= 3; n += 1) {
        const later = T0 + (80 + n) * HOUR;
        // A later verify (later purchase time reading, or none) reopens it.
        await reopen(job(token, {
          createdAtMs: later,
          nextAttemptAtMs: later,
          ...(n === 2 ? { purchaseTimeMs: later - HOUR } : {}),
        }));
        const reopened = await outbox.get(id);
        expect(reopened).toMatchObject({ status: 'pending', createdAtMs: T0, purchaseTimeMs: P, attempts: 0, reopenCount: n });
        expect(ackBudgetEndMs(reopened!)).toBe(end);
        // Past the budget: the next sweep stalls it again without calling Play.
        let reverified = 0;
        const tally = await runPremiumAckSweep({ outbox, nowMs: later, reverify: async () => { reverified += 1; return active(true); } });
        expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
        expect(reverified).toBe(0);
      }
      // An older purchase time read later still moves the start earlier.
      await reopen(job(token, { createdAtMs: T0 + 90 * HOUR, purchaseTimeMs: P - HOUR }));
      expect(await outbox.get(id)).toMatchObject({ createdAtMs: T0, purchaseTimeMs: P - HOUR, reopenCount: 4 });
    });
  }
});

describe('G10A K2 reopen while recovery holds the lease', () => {
  it('claimWithPlayAck keeps a held lease: settle cannot ack, recovery finishes with one ack', async () => {
    const store = fakeFirestore();
    const repo = new FirestoreEntitlementRepository(store.firestore);
    const outbox = new FirestorePlayAckOutbox(store.firestore);
    const token = 'k2-held';
    const key = purchaseBindingKey('android', token);
    const meta = { platform: 'android' as const, productId: MONTHLY };
    expect(await repo.claimWithPlayAck(key, 'user-a', meta, { ...job(token, { createdAtMs: T0 - PLAY_ACK_DEADLINE_MS }), status: 'pending' })).toBe('claimed');
    expect((await runPremiumAckSweep({ outbox, nowMs: T0, reverify: async () => active(true) })).closed).toBe(1);
    const nowR = T0 + HOUR;
    let acks = 0;
    const acknowledge = async () => {
      acks += 1;
      return { ok: true, permanent: false, already: acks > 1 };
    };
    let leaseDuring: unknown;
    let settledDuring: string | undefined;
    const outcome = await recoverPremiumAck({
      outbox,
      id: ackJobId('android', token),
      nowMs: nowR,
      reverify: async () => {
        // A fresh client verify lands while recovery holds the lease.
        expect(await repo.claimWithPlayAck(key, 'user-a', meta, { ...job(token, { createdAtMs: nowR + 1, nextAttemptAtMs: nowR + 1 }), status: 'pending' })).toBe('already_owned');
        leaseDuring = (await outbox.get(ackJobId('android', token)))?.leaseOwner;
        settledDuring = await settlePremiumPlayAck({
          request: { platform: 'android', productId: MONTHLY, purchaseToken: token },
          result: active(true),
          identityKey: 'user-a',
          outbox,
          acknowledge,
          nowMs: nowR + 2,
        });
        return active(true);
      },
      acknowledge,
    });
    expect(typeof leaseDuring).toBe('string');
    expect(settledDuring).toBe('pending');
    expect(outcome).toBe('done');
    expect(acks).toBe(1);
    const doneJob = await outbox.get(ackJobId('android', token));
    expect(doneJob).toMatchObject({ status: 'done', reopenCount: 1, createdAtMs: T0 - PLAY_ACK_DEADLINE_MS });
    // D-216 (P-2) — tightened (was `leaseOwner: null`): lease and token removed.
    expect(doneJob?.leaseOwner).toBeUndefined();
    expect(doneJob?.purchaseToken).toBeUndefined();
    expect(await repo.peekOwner(key)).toBe('user-a');
  });

  it('an expired lease is not carried over by a reopen', async () => {
    const store = fakeFirestore();
    const repo = new FirestoreEntitlementRepository(store.firestore);
    const outbox = new FirestorePlayAckOutbox(store.firestore);
    const token = 'k2-expired';
    const key = purchaseBindingKey('android', token);
    const meta = { platform: 'android' as const, productId: MONTHLY };
    await repo.claimWithPlayAck(key, 'user-a', meta, { ...job(token, { createdAtMs: T0 - PLAY_ACK_DEADLINE_MS }), status: 'pending' });
    await runPremiumAckSweep({ outbox, nowMs: T0, reverify: async () => active(true) });
    const held = await outbox.claim(ackJobId('android', token), { nowMs: T0, mode: 'recover' });
    expect(held).not.toBeNull();
    await repo.claimWithPlayAck(key, 'user-a', meta, { ...job(token, { createdAtMs: T0 + PLAY_ACK_LEASE_MS }), status: 'pending' });
    const stored = await outbox.get(ackJobId('android', token));
    expect(stored?.status).toBe('pending');
    expect(stored?.leaseOwner).toBeUndefined();
    expect(await outbox.markDone(ackJobId('android', token), held!.lease)).toBe(false);
  });
});

/**
 * Multi-collection fake Firestore. Transactions run one at a time and commit
 * their writes only at the end, so a callback never sees a half-written peer.
 */
function fakeFirestore() {
  const docs = new Map<string, Record<string, unknown>>();
  const keys = new WeakMap<object, string>();
  let chain: Promise<unknown> = Promise.resolve();
  const ref = (collection: string, id: string): FirestoreDocRefLike => {
    const key = `${collection}/${id}`;
    const doc: FirestoreDocRefLike = {
      async get() {
        const data = docs.get(key);
        return { exists: data != null, data: () => (data == null ? undefined : structuredClone(data)) };
      },
    };
    keys.set(doc, key);
    return doc;
  };
  const firestore: FirestoreLike = {
    collection(name: string) {
      return { doc: (id: string) => ref(name, id) };
    },
    async runTransaction(fn) {
      const run = chain.then(async () => {
        const writes: Array<() => void> = [];
        const result = await fn({
          get: (docRef) => docRef.get(),
          set(docRef, data) {
            const key = keys.get(docRef)!;
            writes.push(() => docs.set(key, structuredClone(data)));
          },
          update(docRef, data) {
            const key = keys.get(docRef)!;
            writes.push(() => docs.set(key, { ...(docs.get(key) ?? {}), ...structuredClone(data) }));
          },
          delete(docRef) {
            const key = keys.get(docRef)!;
            writes.push(() => docs.delete(key));
          },
        });
        for (const write of writes) write();
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
  };
  return {
    firestore,
    ids: (collection: string) => [...docs.keys()].filter((k) => k.startsWith(`${collection}/`)).map((k) => k.slice(collection.length + 1)),
    doc: (collection: string, id: string) => docs.get(`${collection}/${id}`),
  };
}
