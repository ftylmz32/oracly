/**
 * G10 — BUG-PREM-SWEEP-CLOSE-ON-TRANSIENT.
 * A sweep re-verification that fails for a transient provider reason must not
 * close the acknowledgement job. Only a definitive Play purchase state closes it.
 * Fake Play client (scripted fetch) + in-memory/fake durable store. No live calls.
 */

import { describe, expect, it } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';
import { createGooglePlayVerifier } from '../src/billing/google-play.js';
import {
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  ackJobId,
  runPremiumAckSweep,
  settlePremiumPlayAck,
} from '../src/billing/premium-play-ack.js';
import { InMemoryEntitlementRepository, purchaseBindingKey } from '../src/billing/entitlement-repository.js';
import * as sweepRoutes from '../src/routes/premium-ack-sweep.js';
import type { AckJob, PremiumAckOutbox } from '../src/billing/premium-play-ack.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult } from '../src/billing/types.js';
import { verifyPurchase } from '../src/billing/verify.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';

const MONTHLY = 'app.oracly.premium.monthly';
const LIFETIME = 'app.oracly.premium.lifetime';
const T0 = 1_000_000;

type Step =
  | { kind: 'status'; status: number; body?: unknown }
  | { kind: 'throw'; error: Error };

/** Scripted fake Play. GET = verify, POST :acknowledge = ack. */
function fakePlay(options: {
  verify: Step[];
  ack?: Step[];
  token?: () => Promise<string>;
}) {
  const verifySteps = [...options.verify];
  const ackSteps = [...(options.ack ?? [])];
  const calls = { verify: 0, ack: 0 };
  const respond = async (step: Step | undefined): Promise<Response> => {
    if (!step) return new Response(null, { status: 204 });
    if (step.kind === 'throw') throw step.error;
    const body = step.body == null ? null : JSON.stringify(step.body);
    return new Response(body, { status: step.status });
  };
  const verifier = createGooglePlayVerifier({
    packageName: 'app.oracly',
    credentials: null,
    useApplicationDefaultCredentials: true,
    getAccessToken: options.token ?? (async () => 'fake-access-token'),
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes(':acknowledge')) {
        calls.ack += 1;
        return respond(ackSteps.shift() ?? { kind: 'status', status: 204 });
      }
      calls.verify += 1;
      return respond(verifySteps.length > 1 ? verifySteps.shift() : verifySteps[0]);
    },
  });
  return {
    calls,
    reverify: (job: AckJob) => verifier.verify({
      platform: 'android',
      productId: job.productId,
      purchaseToken: job.purchaseToken,
    }),
    acknowledge: verifier.acknowledge!.bind(verifier),
  };
}

function activeSub(): Step {
  return {
    kind: 'status',
    status: 200,
    body: {
      subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
    },
  };
}

function subState(state: string): Step {
  return {
    kind: 'status',
    status: 200,
    body: {
      subscriptionState: state,
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
      lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() - 86_400_000).toISOString() }],
    },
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
  await outbox.enqueue(entry);
  return { outbox, entry };
}

async function expectRetained(outbox: PremiumAckOutbox, id: string, now: number) {
  const stored = await outbox.get(id);
  expect(stored?.status).toBe('pending');
  expect(stored?.attempts).toBe(1);
  expect(stored!.nextAttemptAtMs).toBeGreaterThan(now);
  return stored!;
}

describe('G10 transient re-verification keeps the ack job', () => {
  it('provider_unavailable (access token failure) does not close the job', async () => {
    const { outbox, entry } = await seeded('token-fail');
    const play = fakePlay({
      verify: [activeSub()],
      token: async () => { throw new Error('token_endpoint_down'); },
    });
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.closed).toBe(0);
    expect(tally.pending).toBe(1);
    expect(play.calls.ack).toBe(0);
    await expectRetained(outbox, entry.id, T0);
  });

  it('HTTP 429 from Play does not close the job', async () => {
    const { outbox, entry } = await seeded('rate-limited');
    const play = fakePlay({ verify: [{ kind: 'status', status: 429 }] });
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.closed).toBe(0);
    expect(play.calls.ack).toBe(0);
    await expectRetained(outbox, entry.id, T0);
  });

  it('HTTP 5xx from Play does not close the job', async () => {
    for (const status of [500, 502, 503]) {
      const { outbox, entry } = await seeded(`server-${status}`);
      const play = fakePlay({ verify: [{ kind: 'status', status }] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally.closed).toBe(0);
      expect(play.calls.ack).toBe(0);
      await expectRetained(outbox, entry.id, T0);
    }
  });

  it('HTTP 401/403 (auth/permission) from Play does not close the job', async () => {
    for (const status of [401, 403]) {
      const { outbox, entry } = await seeded(`auth-${status}`);
      const play = fakePlay({ verify: [{ kind: 'status', status }] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally.closed).toBe(0);
      expect(play.calls.ack).toBe(0);
      await expectRetained(outbox, entry.id, T0);
    }
  });

  it('network outage and timeout do not close the job', async () => {
    const timeout = new Error('The operation was aborted due to timeout');
    timeout.name = 'TimeoutError';
    for (const error of [new TypeError('fetch failed'), timeout]) {
      const { outbox, entry } = await seeded(`net-${error.name}`);
      const play = fakePlay({ verify: [{ kind: 'throw', error }] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally.closed).toBe(0);
      expect(play.calls.ack).toBe(0);
      await expectRetained(outbox, entry.id, T0);
    }
  });

  it('a reverify that throws is treated as transient and does not abort the sweep', async () => {
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(job('throws'));
    await outbox.enqueue(job('healthy'));
    let acks = 0;
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      reverify: async (current) => {
        if (current.purchaseToken === 'throws') throw new Error('socket hang up');
        return { ...billingResult('active', 'subscription_active'), acknowledgementPending: true };
      },
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
    });
    expect(tally.done).toBe(1);
    expect(tally.closed).toBe(0);
    expect(acks).toBe(1);
    expect((await outbox.get(ackJobId('android', 'throws')))?.status).toBe('pending');
    expect((await outbox.get(ackJobId('android', 'healthy')))?.status).toBe('done');
  });

  it('after a transient failure the next sweep acknowledges and closes as acknowledged', async () => {
    const { outbox, entry } = await seeded('recover');
    const play = fakePlay({ verify: [{ kind: 'status', status: 503 }, activeSub()] });
    await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    const retained = await expectRetained(outbox, entry.id, T0);
    // Not due yet: nothing happens.
    const early = await runPremiumAckSweep({ outbox, nowMs: retained.nextAttemptAtMs - 1, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(early).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    const tally = await runPremiumAckSweep({ outbox, nowMs: retained.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.done).toBe(1);
    expect(play.calls.ack).toBe(1);
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('done');
    expect(stored?.lastReason).toBe('acknowledged');
  });
});

describe('G10 non-definitive Play states are retried, not closed', () => {
  it('subscription on hold / paused / pending keeps the job without acknowledging', async () => {
    for (const state of [
      'SUBSCRIPTION_STATE_ON_HOLD',
      'SUBSCRIPTION_STATE_PAUSED',
      'SUBSCRIPTION_STATE_PENDING',
    ]) {
      const { outbox, entry } = await seeded(`state-${state}`);
      const play = fakePlay({ verify: [subState(state)] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally.closed).toBe(0);
      expect(play.calls.ack).toBe(0);
      await expectRetained(outbox, entry.id, T0);
    }
  });
});

describe('G10 definitive Play states still close (existing behavior)', () => {
  it('canceled one-time purchase closes, no ack', async () => {
    const { outbox, entry } = await seeded('canceled', { productId: LIFETIME });
    const play = fakePlay({ verify: [{ kind: 'status', status: 200, body: { purchaseState: 1 } }] });
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.closed).toBe(1);
    expect(play.calls.ack).toBe(0);
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('closed');
    expect(stored?.lastReason).toBe('inactive');
  });

  it('refunded/revoked (Play 410 Gone, not_found) closes, no ack', async () => {
    const { outbox, entry } = await seeded('refunded-410');
    const play = fakePlay({ verify: [{ kind: 'status', status: 410 }] });
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.closed).toBe(1);
    expect(play.calls.ack).toBe(0);
    expect((await outbox.get(entry.id))?.status).toBe('closed');
  });

  it('D-209 R1: a single Play 404 is not definitive — kept pending with backoff, no ack, no close', async () => {
    const { outbox, entry } = await seeded('unconfirmed-404');
    const play = fakePlay({ verify: [{ kind: 'status', status: 404 }] });
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.closed).toBe(0);
    expect(tally.pending).toBe(1);
    expect(play.calls.ack).toBe(0);
    await expectRetained(outbox, entry.id, T0);
  });

  it('expired subscription and canceled pending purchase close, no ack', async () => {
    for (const [state, reason] of [
      ['SUBSCRIPTION_STATE_EXPIRED', 'expired'],
      ['SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED', 'inactive'],
      ['SUBSCRIPTION_STATE_CANCELED', 'expired'],
    ] as const) {
      const { outbox, entry } = await seeded(`final-${state}`);
      const play = fakePlay({ verify: [subState(state)] });
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
      expect(tally.closed).toBe(1);
      expect(play.calls.ack).toBe(0);
      const stored = await outbox.get(entry.id);
      expect(stored?.status).toBe('closed');
      expect(stored?.lastReason).toBe(reason);
    }
  });

  it('a deterministic product mismatch closes, no ack', async () => {
    const { outbox, entry } = await seeded('mismatch');
    const play = fakePlay({
      verify: [{
        kind: 'status',
        status: 200,
        body: { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: 'app.oracly.premium.yearly' }] },
      }],
    });
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally.closed).toBe(1);
    expect(play.calls.ack).toBe(0);
    expect((await outbox.get(entry.id))?.status).toBe('closed');
  });
});

describe('G10 repeated, concurrent and restarted sweeps', () => {
  it('a repeated sweep after acknowledgement sends no second ack', async () => {
    const { outbox, entry } = await seeded('repeat');
    const play = fakePlay({ verify: [activeSub()] });
    const first = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    const second = await runPremiumAckSweep({ outbox, nowMs: T0 + 60 * 60 * 1000, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(first.done).toBe(1);
    expect(second).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(play.calls.ack).toBe(1);
    expect((await outbox.get(entry.id))?.status).toBe('done');
  });

  it('in-memory concurrent sweeps after a transient failure end in one done state, never closed (lease: one worker settles)', async () => {
    const { outbox, entry } = await seeded('concurrent');
    const failing = fakePlay({ verify: [{ kind: 'status', status: 503 }] });
    await runPremiumAckSweep({ outbox, nowMs: T0, reverify: failing.reverify, acknowledge: failing.acknowledge });
    const retained = await expectRetained(outbox, entry.id, T0);
    // Second ack, if it races in, is answered by Play as already acknowledged.
    const play = fakePlay({
      verify: [activeSub()],
      ack: [
        { kind: 'status', status: 204 },
        { kind: 'status', status: 400, body: { error: { message: 'The purchase is already acknowledged.' } } },
      ],
    });
    const raced = await Promise.all([
      runPremiumAckSweep({ outbox, nowMs: retained.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge }),
      runPremiumAckSweep({ outbox, nowMs: retained.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge }),
    ]);
    expect(raced.reduce((sum, t) => sum + t.closed, 0)).toBe(0);
    // G10A lease: both sweeps list the job, only the lease holder settles it.
    expect(raced.reduce((sum, t) => sum + t.done, 0)).toBe(1);
    expect(raced.reduce((sum, t) => sum + t.pending, 0)).toBe(0);
    expect(play.calls.verify).toBe(1);
    expect(play.calls.ack).toBe(1);
    expect((await outbox.get(entry.id))?.attempts).toBe(1);
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('done');
    expect(stored?.lastReason).toBe('acknowledged');
    // A later sweep never acknowledges again.
    const before = play.calls.ack;
    await runPremiumAckSweep({ outbox, nowMs: retained.nextAttemptAtMs + 1, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(play.calls.ack).toBe(before);
  });

  it('a transient failure survives a service restart (new outbox instance, same durable store)', async () => {
    const store = fakeFirestore();
    const before = new FirestorePlayAckOutbox(store);
    const entry = job('restart');
    expect(await before.enqueue(entry)).toBe('enqueued');
    const failing = fakePlay({ verify: [{ kind: 'status', status: 503 }] });
    const t1 = await runPremiumAckSweep({ outbox: before, nowMs: T0, reverify: failing.reverify, acknowledge: failing.acknowledge });
    expect(t1.closed).toBe(0);

    const after = new FirestorePlayAckOutbox(store);
    const stored = await after.get(entry.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.attempts).toBe(1);
    const healthy = fakePlay({ verify: [activeSub()] });
    const t2 = await runPremiumAckSweep({ outbox: after, nowMs: stored!.nextAttemptAtMs, reverify: healthy.reverify, acknowledge: healthy.acknowledge });
    expect(t2.done).toBe(1);
    expect(healthy.calls.ack).toBe(1);
    expect((await after.get(entry.id))?.status).toBe('done');
    expect(await after.enqueue({ ...entry, identityKey: 'user-b' })).toBe('duplicate');
    // D-216 (P-2) — expectation tightened: the done job keeps no owner and
    // no token; the duplicate never wrote 'user-b' into it.
    const done = await after.get(entry.id);
    expect(done?.status).toBe('done');
    expect(done?.identityKey).toBeUndefined();
    expect(done?.purchaseToken).toBeUndefined();
    expect(done?.leaseOwner).toBeUndefined();
    expect(JSON.stringify(done)).not.toContain('user-b');
  });
});

describe('G10 bounded retry and visibility', () => {
  it('transient failures stop at the time budget: closed + recoverable (stalled), flagged for attention, never acknowledged', async () => {
    // G10A: the budget is the Play window (createdAtMs + 72 h - 1 h safety),
    // not 8 attempts. 19 backoff slots + 1 final slot = 20 reverifies, then
    // the next due sweep stalls the job without calling Play.
    const { outbox, entry } = await seeded('budget');
    const play = fakePlay({ verify: [{ kind: 'status', status: 503 }] });
    let now = T0;
    let attention = 0;
    let closed = 0;
    let sweeps = 0;
    for (let i = 0; i < 40; i += 1) {
      const current = await outbox.get(entry.id);
      if (current?.status !== 'pending') break;
      now = Math.max(now, current.nextAttemptAtMs);
      const tally = await runPremiumAckSweep({ outbox, nowMs: now, reverify: play.reverify, acknowledge: play.acknowledge });
      sweeps += 1;
      attention += tally.attention;
      closed += tally.closed;
    }
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('closed');
    expect(stored?.lastReason).toBe('deadline');
    expect(stored?.recoverable).toBe(true);
    expect(stored?.lastFailure).toBe('reverify_play_http_503');
    expect(stored?.attempts).toBe(20);
    expect(play.calls.verify).toBe(20);
    expect(sweeps).toBe(21);
    expect(play.calls.ack).toBe(0);
    expect(closed).toBe(1);
    // 503 is not config: flagged on sweeps 5..20 (attempts >= 4) = 16, plus the stall = 17.
    expect(attention).toBe(17);
    // Stalls exactly at the budget end, inside the Play acknowledgement window.
    expect(now - T0).toBe(3 * 24 * 60 * 60 * 1000 - 60 * 60 * 1000);
    expect(now - T0).toBeLessThan(3 * 24 * 60 * 60 * 1000);
    // Never retried automatically again.
    const later = await runPremiumAckSweep({ outbox, nowMs: now + 24 * 60 * 60 * 1000, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(later).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(play.calls.verify).toBe(20);
  });

  it('provider_not_configured keeps the job and is flagged for attention on every sweep', async () => {
    const { outbox, entry } = await seeded('unconfigured');
    const unconfigured = createGooglePlayVerifier({
      packageName: 'app.oracly',
      credentials: null,
      useApplicationDefaultCredentials: false,
    });
    const providers = { google: unconfigured, apple: unconfigured };
    let acks = 0;
    const reverify = (current: AckJob): Promise<BillingVerifyResult> => verifyPurchase({
      platform: 'android',
      productId: current.productId,
      purchaseToken: current.purchaseToken,
    }, providers);
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      reverify,
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
    });
    expect(tally.closed).toBe(0);
    expect(tally.attention).toBe(1);
    expect(acks).toBe(0);
    const stored = await expectRetained(outbox, entry.id, T0);
    expect(stored.lastReason).toContain('provider_not_configured');
  });
});

describe('G10 no entitlement writes from settle or sweep', () => {
  // Call-level proof (spy on the verify route repository): tests/premium-ack-g10a.test.ts.
  it('signature-level: sweep/settle inputs carry no entitlement repository', async () => {
    const real = new InMemoryEntitlementRepository();
    const bindingKey = purchaseBindingKey('android', 'granted');
    const entitlement = { status: 'active' as const, expiryAtMs: T0 + 86_400_000, verifiedAtMs: T0, kind: 'subscription' as const };
    expect(await real.claim(bindingKey, 'user-a', { platform: 'android', productId: MONTHLY, entitlement })).toBe('claimed');
    const calls: string[] = [];
    const spy = new Proxy(real, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          calls.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });

    // The sweep/settle inputs carry no entitlement dependency (no repository key).
    const sweepKeys = ['outbox', 'nowMs', 'reverify', 'acknowledge'];
    const outbox = new MemoryPlayAckOutbox();
    const failing = fakePlay({ verify: [{ kind: 'status', status: 503 }], ack: [{ kind: 'status', status: 503 }] });
    const settleInput = {
      request: { platform: 'android' as const, productId: MONTHLY, purchaseToken: 'granted' },
      result: { ...billingResult('active', 'subscription_active'), acknowledgementPending: true },
      identityKey: 'user-a',
      outbox,
      acknowledge: failing.acknowledge,
      nowMs: T0,
    };
    expect(Object.keys(settleInput).sort()).toEqual(['acknowledge', 'identityKey', 'nowMs', 'outbox', 'request', 'result']);
    expect(await settlePremiumPlayAck(settleInput)).toBe('pending');
    const id = ackJobId('android', 'granted');
    const retry = await outbox.get(id);

    const failSweep = { outbox, nowMs: retry!.nextAttemptAtMs, reverify: failing.reverify, acknowledge: failing.acknowledge };
    expect(Object.keys(failSweep).sort()).toEqual([...sweepKeys].sort());
    await runPremiumAckSweep(failSweep);
    const again = await outbox.get(id);
    expect(again?.status).toBe('pending');

    const play = fakePlay({ verify: [activeSub()] });
    await Promise.all([
      runPremiumAckSweep({ outbox, nowMs: again!.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge }),
      runPremiumAckSweep({ outbox, nowMs: again!.nextAttemptAtMs, reverify: play.reverify, acknowledge: play.acknowledge }),
    ]);
    await runPremiumAckSweep({ outbox, nowMs: again!.nextAttemptAtMs + 1, reverify: play.reverify, acknowledge: play.acknowledge });
    expect((await outbox.get(id))?.status).toBe('done');

    expect(calls).toEqual([]);
    expect(await spy.peekOwner(bindingKey)).toBe('user-a');
    expect(await spy.claim(bindingKey, 'user-b', { platform: 'android', productId: MONTHLY })).toBe('owned_by_other');
    expect(calls.filter((c) => c === 'claim' || c === 'recordStatus')).toEqual(['claim']);
  });
});

describe('G10 in-process timer visibility', () => {
  function fakeLog() {
    const entries: Array<{ level: string; fields: unknown; message: unknown }> = [];
    const record = (level: string) => (fields: unknown, message?: unknown) => {
      entries.push({ level, fields, message });
    };
    const log = {
      warn: record('warn'),
      info: record('info'),
      error: record('error'),
      debug: record('debug'),
      trace: record('trace'),
      fatal: record('fatal'),
    } as unknown as FastifyBaseLogger;
    return { log, entries };
  }

  it('exports the timer tick', () => {
    expect(typeof sweepRoutes.runPremiumAckTimerSweep).toBe('function');
  });

  it('warns with counts only when a job needs attention; no token or identity in the log', async () => {
    const secretToken = 'purchase-token-SECRET-g10-xyz';
    // G10A: closing is time-based; a job past its budget is stalled (closed + recoverable).
    const { outbox, entry } = await seeded(secretToken, {
      attempts: 7,
      identityKey: 'uid-SECRET-g10',
      createdAtMs: T0 - 3 * 24 * 60 * 60 * 1000,
    });
    const play = fakePlay({ verify: [{ kind: 'status', status: 503 }] });
    const { log, entries } = fakeLog();
    await sweepRoutes.runPremiumAckTimerSweep(log, { outbox, reverify: play.reverify as never, acknowledge: play.acknowledge }, T0);
    expect((await outbox.get(entry.id))?.status).toBe('closed');
    expect((await outbox.get(entry.id))?.recoverable).toBe(true);
    const warns = entries.filter((e) => e.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0].message).toBe('premium_ack_sweep');
    expect(warns[0].fields).toMatchObject({ ackClosed: 1, ackAttention: 1, ackDone: 0, ackPending: 0 });
    const text = JSON.stringify(entries);
    expect(text).not.toContain(secretToken);
    expect(text).not.toContain('purchaseToken');
    expect(text).not.toContain('uid-SECRET-g10');
    expect(text).not.toContain(entry.id);
  });

  it('stays quiet when nothing was closed or flagged', async () => {
    const { outbox } = await seeded('quiet');
    const play = fakePlay({ verify: [activeSub()] });
    const { log, entries } = fakeLog();
    await sweepRoutes.runPremiumAckTimerSweep(log, { outbox, reverify: play.reverify as never, acknowledge: play.acknowledge }, T0);
    expect(entries).toEqual([]);
  });

  it('a sweep exception is warned with the error class only, never the message', async () => {
    const outbox: PremiumAckOutbox = {
      ...new MemoryPlayAckOutbox(),
      enqueue: async () => 'enqueued',
      claim: async () => null,
      markDone: async () => false,
      close: async () => false,
      recordFailure: async () => false,
      release: async () => false,
      listRecoverable: async () => [],
      get: async () => null,
      listDue: async () => { throw new TypeError('store down for purchase-token-SECRET-g10'); },
    };
    const { log, entries } = fakeLog();
    await expect(sweepRoutes.runPremiumAckTimerSweep(log, { outbox, reverify: async () => billingResult('error') }, T0)).resolves.toBeUndefined();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'warn', message: 'premium_ack_sweep_failed', fields: { errorCode: 'TypeError' } });
    expect(JSON.stringify(entries)).not.toContain('SECRET');
  });
});

function fakeFirestore(): FirestoreLike {
  const docs = new Map<string, Record<string, unknown>>();
  const ids = new WeakMap<object, string>();
  const ref = (id: string) => {
    const doc = {
      async get() {
        const data = docs.get(id);
        return { exists: data != null, data: () => (data == null ? undefined : { ...data }) };
      },
    };
    ids.set(doc, id);
    return doc;
  };
  const idOf = (docRef: object) => ids.get(docRef) ?? '';
  return {
    collection() {
      return { doc: (id: string) => ref(id) };
    },
    async runTransaction(fn) {
      return fn({
        async get(docRef) {
          return docRef.get();
        },
        set(docRef, data) {
          docs.set(idOf(docRef), { ...data });
        },
        update(docRef, data) {
          const id = idOf(docRef);
          docs.set(id, { ...(docs.get(id) ?? {}), ...data });
        },
        delete(docRef) {
          docs.delete(idOf(docRef));
        },
      });
    },
  };
}
