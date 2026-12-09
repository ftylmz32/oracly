/**
 * G10C — durable scheduling of Premium Play acknowledgement: scheduled wake
 * tasks (deterministic names, scheduleTime = nextAttemptAtMs, 409 dedupe),
 * bounded automatic recovery (two tasks per stall, recovery never schedules
 * itself), call/token/verify timeouts, sweep time budget, settle backoff,
 * alert severity, and no sensitive data in logs.
 *
 * Fake Cloud Tasks (`auth.request`), fake Play, in-memory / fake Firestore
 * only. No network, no credentials, no production. Not production evidence;
 * real Firestore transactions: `emulator/premium-ack-schedule.test.ts`.
 */
import Fastify from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import {
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  PLAY_ACK_CALL_TIMEOUT_MS,
  PLAY_ACK_FINAL_ATTEMPT_LEAD_MS,
  PLAY_ACK_LEASE_MS,
  PLAY_ACK_ROUTE_LIMIT_MS,
  PLAY_ACK_SWEEP_BUDGET_MS,
  ackBudgetEndMs,
  ackJobId,
  nextAckAttemptAfterSlotMs,
  nextAckAttemptAtMs,
  recoverPremiumAck,
  runPremiumAckSweep,
  runPremiumAckSweepDetailed,
  settlePremiumPlayAck,
} from '../src/billing/premium-play-ack.js';
import type { AckJob, AckTerminalHook, PremiumAckOutbox } from '../src/billing/premium-play-ack.js';
import {
  createPremiumAckTaskScheduler,
  premiumAckRecoverTaskId,
  premiumAckWakeTaskId,
} from '../src/billing/premium-ack-wake.js';
import { registerPremiumAckSweepRoute, runPremiumAckTimerSweep } from '../src/routes/premium-ack-sweep.js';
import { premiumTerminalReflect, registerBillingRoutes } from '../src/routes/billing.js';
import {
  PLAY_TOKEN_TIMEOUT_MS,
  PLAY_VERIFY_REQUEST_TIMEOUT_MS,
  createGooglePlayVerifier,
} from '../src/billing/google-play.js';
import { PLAY_ACK_REQUEST_TIMEOUT_MS } from '../src/billing/google-play-acknowledge.js';
import { InMemoryEntitlementRepository, purchaseBindingKey } from '../src/billing/entitlement-repository.js';
import type { FirestoreDocRefLike, FirestoreLike } from '../src/billing/entitlement-repository.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, PlayAcknowledgeResult, StoreVerifier } from '../src/billing/types.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { signHs256, testConfig } from './helpers-core.js';

/**
 * D-219 D — D-216 (P-2) definitive close contract, written out literally (not imported from src, so
 * a change of the production list cannot silently weaken this test): every field below is removed,
 * `terminalAtMs` is set and `expireAt` (TTL field) is exactly terminalAtMs + 7 days.
 */
const D216_TERMINAL_REMOVED_FIELDS = [
  'purchaseToken',
  'identityKey',
  'ownerHash',
  'ownerDeleted',
  'lastFailure',
  'leaseOwner',
  'leaseUntilMs',
  'reviewRequiredAtMs',
  'reviewDueAtMs',
] as const;
const D216_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function expectDefinitiveCloseShape(job: unknown): void {
  const record = job as Record<string, unknown>;
  for (const field of D216_TERMINAL_REMOVED_FIELDS) {
    expect(record, `P-2 field ${field} must be removed on a definitive close`).not.toHaveProperty(field);
  }
  expect(typeof record.terminalAtMs).toBe('number');
  expect(timestampMillis(record.expireAt)).toBe((record.terminalAtMs as number) + D216_TERMINAL_RETENTION_MS);
}

/** Firestore Timestamp (toMillis) or its plain stored form ({seconds|_seconds, nanoseconds|_nanoseconds}); else NaN (fails). */
function timestampMillis(value: unknown): number {
  if (value && typeof (value as { toMillis?: unknown }).toMillis === 'function') return (value as { toMillis(): number }).toMillis();
  const v = value as { seconds?: unknown; nanoseconds?: unknown; _seconds?: unknown; _nanoseconds?: unknown } | null | undefined;
  const seconds = v?.seconds ?? v?._seconds;
  const nanos = v?.nanoseconds ?? v?._nanoseconds ?? 0;
  if (typeof seconds === 'number' && typeof nanos === 'number') return seconds * 1000 + Math.floor(nanos / 1e6);
  return Number.NaN;
}

const MONTHLY = 'app.oracly.premium.monthly';
const T0 = 1_800_000_000_000;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const TOKEN = 'purchase-token-SECRET-g10c';
const UID = 'uid-SECRET-g10c@example.com';
const ID = ackJobId('android', TOKEN);
const PARENT = 'projects/demo-oracly/locations/europe-west1/queues/readings';

const queueConfig = {
  firebaseProjectId: 'demo-oracly',
  readingTaskQueue: 'readings',
  readingTaskLocation: 'europe-west1',
  readingTaskTargetUrl: 'https://oracly.example/v1/reading-worker',
  readingTaskAudience: 'https://oracly.example',
  readingTaskServiceAccount: 'tasks@example.iam.gserviceaccount.com',
} as AppConfig;

afterEach(() => {
  vi.useRealTimers();
});

type Task = {
  name: string;
  scheduleTime?: string;
  httpRequest: { url: string; body: string; oidcToken: unknown; httpMethod: string };
};

/** Fake Cloud Tasks create: stores by name, 409 on a repeated name. */
function fakeTasks(options: { fail?: () => unknown } = {}) {
  const tasks = new Map<string, Task>();
  const requests: Task[] = [];
  let duplicates = 0;
  const auth = {
    request: vi.fn(async (input: { url: string; method: string; data: { task: Task } }) => {
      const task = input.data.task;
      requests.push(task);
      if (options.fail) throw options.fail();
      if (tasks.has(task.name)) {
        duplicates += 1;
        throw Object.assign(new Error('ALREADY_EXISTS'), { response: { status: 409 } });
      }
      tasks.set(task.name, task);
      return { data: task };
    }),
  };
  return {
    auth,
    tasks,
    requests,
    get duplicates() { return duplicates; },
    names: () => [...tasks.keys()].map((name) => name.slice(`${PARENT}/tasks/`.length)),
    body: (task: Task) => JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8')) as Record<string, unknown>,
  };
}

function fakeLog() {
  const entries: Array<{ level: string; fields: Record<string, unknown>; message: unknown }> = [];
  const record = (level: string) => (fields: Record<string, unknown>, message?: unknown) => {
    entries.push({ level, fields, message });
  };
  const log = {
    warn: record('warn'), info: record('info'), error: record('error'),
    debug: record('debug'), trace: record('trace'), fatal: record('fatal'),
  } as unknown as FastifyBaseLogger;
  return { log, entries };
}

const active = (pending: boolean): BillingVerifyResult => ({
  ...billingResult('active', 'subscription_active'),
  acknowledgementPending: pending,
});
const ackOk = async (): Promise<PlayAcknowledgeResult> => ({ ok: true, permanent: false, already: false });
const ackFail = async (): Promise<PlayAcknowledgeResult> => ({ ok: false, permanent: false, already: false });

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: UID,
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

function settleInput(outbox: PremiumAckOutbox, nowMs: number, extra: Record<string, unknown> = {}) {
  return {
    request: { platform: 'android' as const, productId: MONTHLY, purchaseToken: TOKEN },
    result: active(true),
    identityKey: UID,
    outbox,
    acknowledge: ackFail,
    nowMs,
    ...extra,
  };
}

/** Route app with a captured pino stream and an accepted Cloud Task identity. */
async function sweepApp(deps: Parameters<typeof registerPremiumAckSweepRoute>[2]) {
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
  await registerPremiumAckSweepRoute(app, queueConfig, deps, async () => true);
  await app.ready();
  const logs = () => lines.map((line) => JSON.parse(line) as Record<string, unknown>).filter((l) => typeof l.operation === 'string');
  /** Every captured line: Fastify request/response logs AND the route logs. */
  const allLines = () => {
    expect(lines.some((line) => line.includes('"msg":"incoming request"'))).toBe(true);
    expect(lines.some((line) => line.includes('"msg":"request completed"'))).toBe(true);
    return lines.join('\n');
  };
  return { app, lines, logs, allLines };
}

/** Delivers a captured task the way Cloud Tasks would (path + decoded JSON body). */
function deliver(app: FastifyInstance, task: Task) {
  return app.inject({
    method: 'POST',
    url: new URL(task.httpRequest.url).pathname,
    headers: { 'content-type': 'application/json' },
    payload: Buffer.from(task.httpRequest.body, 'base64').toString('utf8'),
  });
}

/** Scripted Play client through the real verifier (fetch + token seams). */
function fakePlay(script: { verify?: Array<number | 'throw' | Record<string, unknown>>; ack?: Array<number | 'throw'> } = {}) {
  const verifySteps = [...(script.verify ?? [])];
  const ackSteps = [...(script.ack ?? [])];
  const calls = { verify: 0, ack: 0 };
  const verifier = createGooglePlayVerifier({
    packageName: 'app.oracly',
    credentials: null,
    useApplicationDefaultCredentials: true,
    getAccessToken: async () => 'fake-access-token',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes(':acknowledge')) {
        calls.ack += 1;
        const status = ackSteps.length > 1 ? ackSteps.shift()! : (ackSteps[0] ?? 204);
        if (status === 'throw') throw new TypeError('fetch failed');
        return new Response(status === 204 ? null : JSON.stringify({ error: { message: 'body-SECRET' } }), { status });
      }
      calls.verify += 1;
      const step = verifySteps.length > 1 ? verifySteps.shift()! : verifySteps[0];
      if (step === 'throw') throw new TypeError('fetch failed');
      if (typeof step === 'number') return new Response(JSON.stringify({ error: 'body-SECRET' }), { status: step });
      const body = step ?? {
        subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
        acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
        lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
      };
      return new Response(JSON.stringify(body), { status: 200 });
    },
  });
  return {
    calls,
    reverify: (j: { productId: string; purchaseToken: string }) => verifier.verify({ platform: 'android', productId: j.productId, purchaseToken: j.purchaseToken }),
    acknowledge: verifier.acknowledge!.bind(verifier),
  };
}

function sensitiveFree(text: string) {
  for (const secret of [TOKEN, UID, ID, 'body-SECRET', 'Bearer', 'fake-access-token', 'purchaseToken', 'identityKey', 'premium-ack-']) {
    expect(text).not.toContain(secret);
  }
}

describe('G10C scheduled wake after a failed attempt', () => {
  it('settle: failed ack → one task, scheduleTime == nextAttemptAtMs, deterministic token-free name', async () => {
    const tasks = fakeTasks();
    const { log, entries } = fakeLog();
    const schedule = createPremiumAckTaskScheduler(queueConfig, log, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    expect(await settlePremiumPlayAck(settleInput(outbox, T0, { schedule }))).toBe('pending');
    const stored = await outbox.get(ID);
    expect(stored).toMatchObject({ status: 'pending', attempts: 1, nextAttemptAtMs: T0 + 5 * MIN });
    expect(tasks.requests).toHaveLength(1);
    const task = tasks.requests[0];
    expect(task.name).toBe(`${PARENT}/tasks/premium-ack-${ID}-${stored!.nextAttemptAtMs}`);
    expect(task.scheduleTime).toBe(new Date(stored!.nextAttemptAtMs).toISOString());
    expect(task.httpRequest.url).toBe('https://oracly.example/v1/billing/premium-ack/sweep');
    expect(task.httpRequest.oidcToken).toEqual({ serviceAccountEmail: queueConfig.readingTaskServiceAccount, audience: queueConfig.readingTaskAudience });
    expect(tasks.body(task)).toEqual({ atMs: stored!.nextAttemptAtMs });
    expect(JSON.stringify(task)).not.toContain(TOKEN);
    expect(JSON.stringify(task)).not.toContain(UID);
    for (const id of [premiumAckWakeTaskId(ID, T0), premiumAckRecoverTaskId(ID, 2)]) {
      expect(id).toMatch(/^[A-Za-z0-9_-]{1,500}$/);
    }
    expect(entries).toEqual([]);
  });

  it('sweep: every committed recordFailure (reverify branch and ack branch) schedules its wake', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    const a = await seeded('rv-503', {}, outbox);
    const b = await seeded('ack-fails', {}, outbox);
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      reverify: async (j) => (j.id === a.entry.id ? billingResult('error', 'play_http_503') : active(true)),
      acknowledge: ackFail,
      schedule,
    });
    expect(tally).toEqual({ done: 0, closed: 0, pending: 2, attention: 0 });
    const next = nextAckAttemptAtMs(a.entry, T0);
    expect(tasks.names().sort()).toEqual([
      premiumAckWakeTaskId(a.entry.id, next),
      premiumAckWakeTaskId(b.entry.id, next),
    ].sort());
    for (const task of tasks.requests) expect(task.scheduleTime).toBe(new Date(next).toISOString());
    expect(await outbox.get(a.entry.id)).toMatchObject({ lastReason: 'reverify_play_http_503', nextAttemptAtMs: next });
    expect(await outbox.get(b.entry.id)).toMatchObject({ lastReason: 'transient', nextAttemptAtMs: next });
  });

  it('no wake on success, on a lost lease, or without a scheduler', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const ok = await seeded('ok');
    expect(await runPremiumAckSweep({ outbox: ok.outbox, nowMs: T0, reverify: async () => active(true), acknowledge: ackOk, schedule })).toMatchObject({ done: 1 });
    const lost = await seeded('lost');
    await runPremiumAckSweep({
      outbox: lost.outbox,
      nowMs: T0,
      reverify: async () => {
        await lost.outbox.claim(lost.entry.id, { nowMs: T0 + PLAY_ACK_LEASE_MS, mode: 'due' });
        return billingResult('error', 'play_http_503');
      },
      schedule,
    });
    expect(tasks.requests).toHaveLength(0);
    const plain = await seeded('plain');
    await runPremiumAckSweep({ outbox: plain.outbox, nowMs: T0, reverify: async () => billingResult('error', 'play_http_503') });
    expect((await plain.outbox.get(plain.entry.id))?.attempts).toBe(1);
  });
});

describe('G10C repeated delivery and concurrency', () => {
  it('the same wake delivered twice (concurrently, then again): one ack, attempts incremented once', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    await settlePremiumPlayAck(settleInput(outbox, T0, { schedule }));
    const task = tasks.requests[0];
    const atMs = Number(tasks.body(task).atMs);
    let acks = 0;
    const acknowledge = async () => {
      acks += 1;
      return { ok: true, permanent: false, already: false };
    };
    const { app } = await sweepApp({ outbox, reverify: async () => active(true), acknowledge, schedule });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(atMs);
    const [r1, r2] = await Promise.all([deliver(app, task), deliver(app, task)]);
    const r3 = await deliver(app, task);
    expect([r1.statusCode, r2.statusCode, r3.statusCode]).toEqual([200, 200, 200]);
    expect([r1, r2, r3].reduce((s, r) => s + Number(r.json().done), 0)).toBe(1);
    expect(acks).toBe(1);
    // D-219 D (D-216 P-2): a definitive close removes the lease and every P-2 field, sets the TTL field.
    const doneJob = await outbox.get(ID);
    expect(doneJob).toMatchObject({ status: 'done', attempts: 1 });
    expectDefinitiveCloseShape(doneJob);
    expect(tasks.requests).toHaveLength(1);
    await app.close();
  });

  it('a failing ack delivered twice concurrently: attempts +1 once, one new wake name', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    await settlePremiumPlayAck(settleInput(outbox, T0, { schedule }));
    const first = await outbox.get(ID);
    let acks = 0;
    const tallies = await Promise.all([0, 1].map(() => runPremiumAckSweep({
      outbox,
      nowMs: first!.nextAttemptAtMs,
      reverify: async () => active(true),
      acknowledge: async () => {
        acks += 1;
        return { ok: false, permanent: false, already: false };
      },
      schedule,
    })));
    expect(acks).toBe(1);
    expect(tallies.reduce((s, t) => s + t.pending, 0)).toBe(1);
    const second = await outbox.get(ID);
    expect(second?.attempts).toBe(2);
    expect(tasks.names()).toEqual([
      premiumAckWakeTaskId(ID, first!.nextAttemptAtMs),
      premiumAckWakeTaskId(ID, second!.nextAttemptAtMs),
    ]);
  });

  it('settle + sweep at the same time on one purchase: one ack call, one task name per slot (409 dedupe)', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    await settlePremiumPlayAck(settleInput(outbox, T0, { schedule }));
    const n1 = (await outbox.get(ID))!.nextAttemptAtMs;
    let acks = 0;
    const failing = async () => {
      acks += 1;
      return { ok: false, permanent: false, already: false };
    };
    await Promise.all([
      settlePremiumPlayAck(settleInput(outbox, n1, { schedule, acknowledge: failing })),
      runPremiumAckSweep({ outbox, nowMs: n1, reverify: async () => active(true), acknowledge: failing, schedule }),
    ]);
    expect(acks).toBe(1);
    const n2 = (await outbox.get(ID))!.nextAttemptAtMs;
    expect(n2).toBeGreaterThan(n1);
    // Repeated verifies inside the backoff window re-request the SAME slot → 409.
    for (let i = 0; i < 3; i += 1) {
      expect(await settlePremiumPlayAck(settleInput(outbox, n1 + 1 + i, { schedule, acknowledge: failing }))).toBe('pending');
    }
    expect(acks).toBe(1);
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, n1), premiumAckWakeTaskId(ID, n2)]);
    expect(tasks.duplicates).toBe(3);
  });

  it('settle does not schedule for a job a sweep is holding (the holder schedules)', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const { outbox } = await seeded(TOKEN, { nextAttemptAtMs: T0 + HOUR });
    expect(await outbox.claim(ID, { nowMs: T0 + HOUR, mode: 'due' })).not.toBeNull();
    expect(await settlePremiumPlayAck(settleInput(outbox, T0 + HOUR + 1, { schedule }))).toBe('pending');
    expect(tasks.requests).toHaveLength(0);
  });
});

describe('G10C task creation failure and missing queue', () => {
  it('create fails (HTTP 503): job stays pending, one ERROR log with the status only; the next sweep processes it', async () => {
    const tasks = fakeTasks({ fail: () => Object.assign(new Error(`boom ${TOKEN}`), { response: { status: 503, data: 'body-SECRET' } }) });
    const { log, entries } = fakeLog();
    const schedule = createPremiumAckTaskScheduler(queueConfig, log, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    expect(await settlePremiumPlayAck(settleInput(outbox, T0, { schedule }))).toBe('pending');
    const stored = await outbox.get(ID);
    expect(stored).toMatchObject({ status: 'pending', attempts: 1 });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: 'error',
      message: 'premium_ack_task_failed',
      fields: { severity: 'ERROR', errorCode: 'task_http_503', status: 503, operation: 'premium_ack_wake_task', ackScheduleFailed: 1 },
    });
    sensitiveFree(JSON.stringify(entries));
    expect(await runPremiumAckSweep({ outbox, nowMs: stored!.nextAttemptAtMs, reverify: async () => active(true), acknowledge: ackOk })).toMatchObject({ done: 1 });
  });

  it('create fails (network): error class only; the sweep route reports ERROR with ackScheduleFailed', async () => {
    const tasks = fakeTasks({ fail: () => new TypeError(`fetch failed ${TOKEN}`) });
    const { log, entries } = fakeLog();
    const schedule = createPremiumAckTaskScheduler(queueConfig, log, tasks.auth as never);
    const { outbox } = await seeded(TOKEN);
    const { app, logs, allLines } = await sweepApp({ outbox, reverify: async () => billingResult('error', 'play_http_503'), schedule });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    expect(response.statusCode).toBe(200);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'error', fields: { errorCode: 'TypeError', severity: 'ERROR' } });
    const sweepLog = logs().find((l) => l.operation === 'premium_ack_sweep');
    expect(sweepLog).toMatchObject({ level: 50, severity: 'ERROR', ackScheduleFailed: 1, ackPending: 1 });
    expect((await outbox.get(ID))?.status).toBe('pending');
    sensitiveFree(JSON.stringify(entries) + allLines());
    await app.close();
  });

  it('queue not configured: no-op, no request, exactly one ERROR log for many calls', async () => {
    const tasks = fakeTasks();
    const { log, entries } = fakeLog();
    const schedule = createPremiumAckTaskScheduler({ ...queueConfig, readingTaskQueue: null } as AppConfig, log, tasks.auth as never);
    const results = [
      ...(await Promise.all([1, 2, 3, 4, 5].map((n) => schedule.wake(ID, T0 + n)))),
      await schedule.recover(ID, 1, T0),
      await schedule.recover(ID, 2, T0),
    ];
    expect(results.every((r) => r === 'unconfigured')).toBe(true);
    expect(tasks.auth.request).not.toHaveBeenCalled();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'error', fields: { severity: 'ERROR', errorCode: 'ack_task_queue_unconfigured' } });
  });

  it('an invalid job id or time never reaches the queue', async () => {
    const tasks = fakeTasks();
    const { log, entries } = fakeLog();
    const schedule = createPremiumAckTaskScheduler(queueConfig, log, tasks.auth as never);
    expect(await schedule.wake(TOKEN, T0)).toBe('invalid');
    expect(await schedule.wake(ID, Number.NaN)).toBe('invalid');
    expect(tasks.auth.request).not.toHaveBeenCalled();
    expect(entries).toHaveLength(2);
    expect(entries.every((e) => e.level === 'error' && e.fields.severity === 'ERROR' && e.fields.errorCode === 'invalid_task_input')).toBe(true);
    sensitiveFree(JSON.stringify(entries));
  });
});

describe('G10C restart / zero instances', () => {
  it('instance 1 schedules and exits; a NEW instance on the same store (no timer) finishes on delivery', async () => {
    const store = fakeFirestore();
    const tasks = fakeTasks();
    const instance1 = new FirestorePlayAckOutbox(store.firestore);
    const schedule1 = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    expect(await settlePremiumPlayAck(settleInput(instance1, T0, { schedule: schedule1 }))).toBe('pending');
    const task = tasks.requests[0];
    const atMs = Date.parse(task.scheduleTime!);
    expect(atMs).toBe(store.doc('billingAckOutbox', ID)?.nextAttemptAtMs);

    let acks = 0;
    const { app } = await sweepApp({
      outbox: new FirestorePlayAckOutbox(store.firestore),
      reverify: async () => active(true),
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      schedule: createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never),
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    // Delivered 2 min early (beyond tolerance): not due yet, nothing happens.
    vi.setSystemTime(atMs - 2 * MIN);
    expect((await deliver(app, task)).json()).toMatchObject({ done: 0 });
    expect(store.doc('billingAckOutbox', ID)).toMatchObject({ status: 'pending', attempts: 1 });
    // Delivered 30 s early (clock skew inside tolerance): the job is due.
    vi.setSystemTime(atMs - 30 * 1000);
    expect((await deliver(app, task)).json()).toMatchObject({ status: 'ok', done: 1 });
    expect(acks).toBe(1);
    // D-219 D (D-216 P-2): definitive close on the Firestore outbox — lease and P-2 fields removed, TTL set.
    const doneDoc = store.doc('billingAckOutbox', ID);
    expect(doneDoc).toMatchObject({ status: 'done', attempts: 1 });
    expectDefinitiveCloseShape(doneDoc);
    await app.close();
  });

  it('early delivery never takes over a fresh lease: lease freedom is judged on the real clock, not the task atMs', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    await settlePremiumPlayAck(settleInput(outbox, T0, { schedule }));
    const task = tasks.requests[0];
    const atMs = Number(tasks.body(task).atMs);
    // Another worker holds the job; its lease ends 30 s before atMs.
    const other = await outbox.claim(ID, { nowMs: atMs - PLAY_ACK_LEASE_MS - 30 * 1000, mode: 'pending' });
    expect(other).not.toBeNull();
    expect((await outbox.get(ID))?.leaseUntilMs).toBe(atMs - 30 * 1000);
    let acks = 0;
    const { app } = await sweepApp({
      outbox,
      reverify: async () => active(true),
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      schedule,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    // 50 s early (inside the tolerance), while the other lease is still live.
    vi.setSystemTime(atMs - 50 * 1000);
    expect((await deliver(app, task)).json()).toMatchObject({ status: 'ok', done: 0, pending: 0, closed: 0 });
    expect(acks).toBe(0);
    expect(await outbox.get(ID)).toMatchObject({ status: 'pending', leaseOwner: other!.lease, leaseUntilMs: atMs - 30 * 1000 });
    // After the real lease end the same delivery finishes it once.
    vi.setSystemTime(atMs);
    expect((await deliver(app, task)).json()).toMatchObject({ status: 'ok', done: 1 });
    expect(acks).toBe(1);
    await app.close();
  });

  it('early delivery at the budget end: the stall decision uses the real clock (no 60 s early close)', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const end = ackBudgetEndMs({ createdAtMs: T0 });
    const { outbox } = await seeded(TOKEN, { attempts: 19, nextAttemptAtMs: end });
    expect(await schedule.wake(ID, end)).toBe('scheduled');
    const task = tasks.requests[0];
    let acks = 0;
    const { app } = await sweepApp({
      outbox,
      reverify: async () => active(true),
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      schedule,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(end - 30 * 1000);
    expect((await deliver(app, task)).json()).toMatchObject({ status: 'ok', done: 1, closed: 0 });
    expect(acks).toBe(1);
    expect(await outbox.get(ID)).toMatchObject({ status: 'done' });
    // Recover tasks are created only by a stall: none here.
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, end)]);
    // Control on the same outbox: delivered at the real budget end → stalled, no ack.
    const late = await seeded('late-control', { attempts: 19, nextAttemptAtMs: end }, outbox);
    vi.setSystemTime(end);
    expect((await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: { atMs: end } })).json())
      .toMatchObject({ status: 'ok', closed: 1, done: 0 });
    expect(acks).toBe(1);
    expect(await outbox.get(late.entry.id)).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline' });
    expect(tasks.names()).toEqual([
      premiumAckWakeTaskId(ID, end),
      premiumAckRecoverTaskId(late.entry.id, 1),
      premiumAckRecoverTaskId(late.entry.id, 2),
    ]);
    await app.close();
  });

  it('early-delivered FINAL slot + transient failure → wake at the budget end (never the same slot); end slot stalls → exactly two recover tasks', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const end = ackBudgetEndMs({ createdAtMs: T0 });
    const finalAt = end - PLAY_ACK_FINAL_ATTEMPT_LEAD_MS;
    const { outbox } = await seeded(TOKEN, { attempts: 19, nextAttemptAtMs: finalAt });
    expect(await schedule.wake(ID, finalAt)).toBe('scheduled');
    const { app } = await sweepApp({ outbox, reverify: async () => billingResult('error', 'play_http_503'), schedule });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(finalAt - 30 * 1000);
    expect((await deliver(app, tasks.requests[0])).json()).toMatchObject({ status: 'ok', pending: 1, closed: 0 });
    const after = await outbox.get(ID);
    expect(after).toMatchObject({ status: 'pending', attempts: 20, nextAttemptAtMs: end, lastReason: 'reverify_play_http_503' });
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, finalAt), premiumAckWakeTaskId(ID, end)]);
    expect(tasks.requests[1].scheduleTime).toBe(new Date(end).toISOString());
    expect(tasks.duplicates).toBe(0);
    // Invariant: the wake planned by the failure is strictly later than the processed slot.
    expect(Number(tasks.body(tasks.requests[1]).atMs)).toBeGreaterThan(finalAt);
    vi.setSystemTime(end);
    expect((await deliver(app, tasks.requests[1])).json()).toMatchObject({ status: 'ok', closed: 1, pending: 0 });
    expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline' });
    expect(tasks.names()).toEqual([
      premiumAckWakeTaskId(ID, finalAt),
      premiumAckWakeTaskId(ID, end),
      premiumAckRecoverTaskId(ID, 1),
      premiumAckRecoverTaskId(ID, 2),
    ]);
    expect(tasks.duplicates).toBe(0);
    await app.close();
  });

  it('early-delivered END slot + transient failure → wake at end + 1 ms (strictly later); that delivery stalls with two recover tasks', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const end = ackBudgetEndMs({ createdAtMs: T0 });
    const { outbox } = await seeded(TOKEN, { attempts: 20, nextAttemptAtMs: end });
    expect(await schedule.wake(ID, end)).toBe('scheduled');
    let acks = 0;
    const { app } = await sweepApp({
      outbox,
      reverify: async () => active(true),
      acknowledge: async () => {
        acks += 1;
        return { ok: false, permanent: false, already: false };
      },
      schedule,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(end - 20 * 1000);
    expect((await deliver(app, tasks.requests[0])).json()).toMatchObject({ status: 'ok', pending: 1 });
    expect(acks).toBe(1);
    expect((await outbox.get(ID))?.nextAttemptAtMs).toBe(end + 1);
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, end), premiumAckWakeTaskId(ID, end + 1)]);
    expect(Number(tasks.body(tasks.requests[1]).atMs)).toBeGreaterThan(end);
    vi.setSystemTime(end + 1);
    expect((await deliver(app, tasks.requests[1])).json()).toMatchObject({ status: 'ok', closed: 1 });
    expect(acks).toBe(1);
    expect(tasks.names().filter((n) => n.startsWith('premium-ack-recover-'))).toEqual([premiumAckRecoverTaskId(ID, 1), premiumAckRecoverTaskId(ID, 2)]);
    expect(tasks.duplicates).toBe(0);
    await app.close();
  });

  it('nextAckAttemptAfterSlotMs: strictly later than the processed slot for every slot of the schedule', () => {
    const end = ackBudgetEndMs({ createdAtMs: T0 });
    let now = T0;
    for (let attempts = 0; now < end; attempts += 1) {
      for (const early of [0, 30 * 1000, 60 * 1000]) {
        const slot = now;
        const wall = Math.max(T0, slot - early);
        expect(nextAckAttemptAfterSlotMs({ createdAtMs: T0, attempts }, wall, slot)).toBeGreaterThan(slot);
      }
      now = nextAckAttemptAtMs({ createdAtMs: T0, attempts }, now);
    }
    expect(nextAckAttemptAfterSlotMs({ createdAtMs: T0, attempts: 0 }, T0, T0)).toBe(nextAckAttemptAtMs({ createdAtMs: T0, attempts: 0 }, T0));
  });

  it('crashed worker: lease blocks until expiry, takeover schedules once, stale writer fenced (G10A regression)', async () => {
    const store = fakeFirestore();
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const crashed = new FirestorePlayAckOutbox(store.firestore);
    const { entry } = await seeded(TOKEN, {}, crashed);
    const stale = await crashed.claim(entry.id, { nowMs: T0, mode: 'due' });
    expect(stale).not.toBeNull();
    const restarted = new FirestorePlayAckOutbox(store.firestore);
    expect(await runPremiumAckSweep({ outbox: restarted, nowMs: T0 + 1_000, reverify: async () => active(true), acknowledge: ackFail, schedule }))
      .toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(tasks.requests).toHaveLength(0);
    const takeoverAt = T0 + PLAY_ACK_LEASE_MS;
    expect(await runPremiumAckSweep({ outbox: restarted, nowMs: takeoverAt, reverify: async () => active(true), acknowledge: ackFail, schedule }))
      .toEqual({ done: 0, closed: 0, pending: 1, attention: 0 });
    expect(await crashed.recordFailure(entry.id, 'transient', T0 + HOUR, stale!.lease)).toBe(false);
    expect(await crashed.markDone(entry.id, stale!.lease)).toBe(false);
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(entry.id, nextAckAttemptAtMs(entry, takeoverAt))]);
    expect(store.doc('billingAckOutbox', entry.id)).toMatchObject({ status: 'pending', attempts: 1, leaseOwner: null });
  });
});

describe('G10C automatic recovery', () => {
  it('stall → exactly two recover tasks (now, and after the Play window); a repeated stall adds none', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const { outbox, entry } = await seeded(TOKEN);
    const end = ackBudgetEndMs(entry);
    expect(await runPremiumAckSweep({ outbox, nowMs: end, reverify: async () => active(true), acknowledge: ackOk, schedule }))
      .toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
    expect(tasks.names()).toEqual([premiumAckRecoverTaskId(ID, 1), premiumAckRecoverTaskId(ID, 2)]);
    const [r1, r2] = tasks.requests;
    expect(r1.scheduleTime).toBe(new Date(end).toISOString());
    expect(r2.scheduleTime).toBe(new Date(T0 + 73 * HOUR).toISOString());
    for (const task of [r1, r2]) {
      expect(task.httpRequest.url).toBe('https://oracly.example/v1/billing/premium-ack/recover');
      expect(tasks.body(task)).toEqual({ jobId: ID });
      expect(JSON.stringify(task)).not.toContain(TOKEN);
    }
    // A fresh verify reopens it (budget kept), it fails and stalls again: same two names → 409.
    await settlePremiumPlayAck(settleInput(outbox, end + MIN, { schedule }));
    expect(await outbox.get(ID)).toMatchObject({ status: 'pending', reopenCount: 1, nextAttemptAtMs: end + MIN + 1 });
    await runPremiumAckSweep({ outbox, nowMs: end + 2 * MIN, reverify: async () => active(true), acknowledge: ackFail, schedule });
    expect((await outbox.get(ID))).toMatchObject({ status: 'closed', recoverable: true, reopenCount: 1 });
    expect(tasks.names().filter((n) => n.startsWith('premium-ack-recover-'))).toHaveLength(2);
    // The reopen's own failure adds exactly one wake. The budget end is already
    // past, so the slot is strictly after the settle time (now + 1 ms), never
    // the old `end` name; the second stall only 409s.
    const reopenWakeAt = end + MIN + 1;
    expect(tasks.names()).toEqual([premiumAckRecoverTaskId(ID, 1), premiumAckRecoverTaskId(ID, 2), premiumAckWakeTaskId(ID, reopenWakeAt)]);
    expect(tasks.requests[2].scheduleTime).toBe(new Date(reopenWakeAt).toISOString());
    expect(tasks.duplicates).toBe(2);
  });

  it('long-pending purchase (purchaseTimeMs 48 h before the first verify): recover-2 = createdAt + 73 h, not purchase + 73 h', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const { outbox, entry } = await seeded(TOKEN, { purchaseTimeMs: T0 - 48 * HOUR });
    const end = ackBudgetEndMs(entry);
    expect(end).toBe(T0 + 23 * HOUR);
    await runPremiumAckSweep({ outbox, nowMs: end, reverify: async () => active(true), schedule });
    expect(tasks.names()).toEqual([premiumAckRecoverTaskId(ID, 1), premiumAckRecoverTaskId(ID, 2)]);
    expect(tasks.requests[0].scheduleTime).toBe(new Date(end).toISOString());
    expect(tasks.requests[1].scheduleTime).toBe(new Date(T0 + 73 * HOUR).toISOString());
  });

  it('purchaseTimeMs older than 71 h: settle tries once, one wake, an immediate stall, exactly two recover tasks (no flood)', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    let acks = 0;
    const failing = async () => {
      acks += 1;
      return { ok: false, permanent: false, already: false };
    };
    const old = { ...active(true), purchaseTimeMs: T0 - 72 * HOUR } as BillingVerifyResult;
    expect(await settlePremiumPlayAck({ ...settleInput(outbox, T0, { schedule, acknowledge: failing }), result: old })).toBe('pending');
    const end = ackBudgetEndMs((await outbox.get(ID))!);
    expect(end).toBe(T0 - HOUR);
    // Budget end already past at settle: the wake is strictly after the settle slot (T0 + 1 ms).
    const wakeAt = T0 + 1;
    expect((await outbox.get(ID))?.nextAttemptAtMs).toBe(wakeAt);
    for (const at of [T0 + 1_000, T0 + 2_000, T0 + HOUR]) {
      await runPremiumAckSweep({ outbox, nowMs: at, reverify: async () => active(true), acknowledge: failing, schedule });
    }
    expect(acks).toBe(1);
    expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline' });
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, wakeAt), premiumAckRecoverTaskId(ID, 1), premiumAckRecoverTaskId(ID, 2)]);
    expect(tasks.requests.map((t) => t.scheduleTime)).toEqual([
      new Date(wakeAt).toISOString(),
      new Date(T0 + 1_000).toISOString(),
      new Date(T0 + 73 * HOUR).toISOString(),
    ]);
    expect(tasks.duplicates).toBe(0);
  });

  it('recover tasks: reverify first, transient → stays stalled + ERROR; second → one ack; recovery never schedules', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const { outbox, entry } = await seeded(TOKEN);
    const other = await seeded('other-stalled', {}, outbox);
    const end = ackBudgetEndMs(entry);
    await runPremiumAckSweep({ outbox, nowMs: end, reverify: async () => active(true), schedule });
    const recoverTasks = tasks.requests.filter((t) => t.httpRequest.url.endsWith('/recover') && tasks.body(t).jobId === ID);
    expect(recoverTasks).toHaveLength(2);
    const before = tasks.requests.length;
    const reverified: string[] = [];
    let step = 0;
    let acks = 0;
    const { app, logs, allLines } = await sweepApp({
      outbox,
      reverify: async (j) => {
        reverified.push(ackJobId('android', j.purchaseToken));
        step += 1;
        return step === 1 ? billingResult('error', 'play_http_503') : active(true);
      },
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      schedule,
    });
    const first = await deliver(app, recoverTasks[0]);
    expect(first.json()).toMatchObject({ status: 'ok', stalled: 1, done: 0 });
    expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'recover_reverify_play_http_503' });
    const firstLog = logs().find((l) => l.operation === 'premium_ack_recovery');
    expect(firstLog).toMatchObject({ level: 50, severity: 'ERROR', ackPending: 1 });
    const second = await deliver(app, recoverTasks[1]);
    expect(second.json()).toMatchObject({ status: 'ok', done: 1 });
    expect(acks).toBe(1);
    // Only the named job was touched; the other stalled job is untouched.
    expect(reverified).toEqual([ID, ID]);
    expect((await outbox.get(other.entry.id))).toMatchObject({ status: 'closed', recoverable: true });
    expect(tasks.requests.length).toBe(before);
    const bad = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: { jobId: TOKEN } });
    expect(bad.statusCode).toBe(400);
    sensitiveFree(allLines());
    await app.close();
  });

  it('recoverPremiumAck itself never calls the scheduler', async () => {
    const tasks = fakeTasks();
    const { outbox, entry } = await seeded(TOKEN);
    await runPremiumAckSweep({ outbox, nowMs: ackBudgetEndMs(entry), reverify: async () => active(true) });
    expect(await recoverPremiumAck({ outbox, id: ID, nowMs: T0 + 80 * HOUR, reverify: async () => billingResult('error', 'play_http_503') })).toBe('stalled');
    expect(tasks.auth.request).not.toHaveBeenCalled();
  });
});

describe('G10C refunded purchase is never re-acknowledged', () => {
  it('final recover task sees the Play auto-refund: no ack, terminal close, G10B reflect writes the binding', async () => {
    const repository = new InMemoryEntitlementRepository();
    const key = purchaseBindingKey('android', TOKEN);
    expect(await repository.claim(key, UID, {
      platform: 'android',
      productId: MONTHLY,
      entitlement: { status: 'active', expiryAtMs: T0 + 30 * 24 * HOUR, verifiedAtMs: 1, kind: 'subscription' },
    })).toBe('claimed');
    const { outbox, entry } = await seeded(TOKEN);
    await runPremiumAckSweep({ outbox, nowMs: ackBudgetEndMs(entry), reverify: async () => active(true) });
    const play = fakePlay({ verify: [{ subscriptionState: 'SUBSCRIPTION_STATE_EXPIRED', lineItems: [{ productId: MONTHLY, expiryTime: new Date(T0).toISOString() }] }] });
    const { log } = fakeLog();
    const { app } = await sweepApp({ outbox, reverify: play.reverify, acknowledge: play.acknowledge, onTerminal: premiumTerminalReflect(repository, log) });
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: { jobId: ID } });
    expect(response.json()).toMatchObject({ status: 'ok', terminal: 1, done: 0 });
    expect(play.calls).toEqual({ verify: 1, ack: 0 });
    expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: false, lastReason: 'expired' });
    expect((await repository.peekBinding(key))?.status).toBe('expired');
    expect(await repository.peekOwner(key)).toBe(UID);
    await app.close();
  });

  it('sweep reverify canceled: ack call 0, terminal close, reflect called once with the inactive answer', async () => {
    const { outbox } = await seeded(TOKEN);
    const hook = vi.fn<AckTerminalHook>(async () => ({ result: 'reflected' }));
    let acks = 0;
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      reverify: async () => billingResult('inactive', 'subscription_state_pending_purchase_canceled'),
      acknowledge: async () => {
        acks += 1;
        return { ok: true, permanent: false, already: false };
      },
      onTerminal: hook,
    });
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 0 });
    expect(acks).toBe(0);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook.mock.calls[0][1]).toMatchObject({ status: 'inactive' });
    expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: false });
  });

  // D-219 D: 410 keeps the original assertions; Play 404 is split out below (D-209 ACK R1: an
  // unconfirmed not-found is never terminal — it stays stalled and recoverable).
  for (const status of [410]) {
    it(`recover task, Play ${status} (refund/revoke): no ack, terminal close, G10B reflect writes inactive`, async () => {
      const repository = new InMemoryEntitlementRepository();
      const key = purchaseBindingKey('android', TOKEN);
      expect(await repository.claim(key, UID, {
        platform: 'android',
        productId: MONTHLY,
        entitlement: { status: 'active', expiryAtMs: T0 + 30 * 24 * HOUR, verifiedAtMs: 1, kind: 'subscription' },
      })).toBe('claimed');
      const { outbox, entry } = await seeded(TOKEN);
      await runPremiumAckSweep({ outbox, nowMs: ackBudgetEndMs(entry), reverify: async () => active(true) });
      const play = fakePlay({ verify: [status] });
      const { log } = fakeLog();
      const { app, allLines } = await sweepApp({ outbox, reverify: play.reverify, acknowledge: play.acknowledge, onTerminal: premiumTerminalReflect(repository, log) });
      const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: { jobId: ID } });
      expect(response.json()).toMatchObject({ status: 'ok', terminal: 1, done: 0, stalled: 0 });
      expect(play.calls).toEqual({ verify: 1, ack: 0 });
      expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: false, lastReason: 'inactive' });
      expect((await repository.peekBinding(key))?.status).toBe('inactive');
      expect(await repository.peekOwner(key)).toBe(UID);
      sensitiveFree(allLines());
      await app.close();
    });
  }

  it('recover task, Play 404 unconfirmed (D-209 R1): no ack, stays stalled + recoverable, token kept, no TTL, binding and owner unchanged', async () => {
    const repository = new InMemoryEntitlementRepository();
    const key = purchaseBindingKey('android', TOKEN);
    expect(await repository.claim(key, UID, {
      platform: 'android',
      productId: MONTHLY,
      entitlement: { status: 'active', expiryAtMs: T0 + 30 * 24 * HOUR, verifiedAtMs: 1, kind: 'subscription' },
    })).toBe('claimed');
    const { outbox, entry } = await seeded(TOKEN);
    await runPremiumAckSweep({ outbox, nowMs: ackBudgetEndMs(entry), reverify: async () => active(true) });
    const play = fakePlay({ verify: [404] });
    const { log } = fakeLog();
    const { app, allLines } = await sweepApp({ outbox, reverify: play.reverify, acknowledge: play.acknowledge, onTerminal: premiumTerminalReflect(repository, log) });
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: { jobId: ID } });
    expect(response.json()).toMatchObject({ status: 'ok', stalled: 1, terminal: 0, done: 0 });
    expect(play.calls).toEqual({ verify: 1, ack: 0 });
    const job = await outbox.get(ID);
    expect(job).toMatchObject({
      status: 'closed',
      recoverable: true,
      lastFailure: 'recover_reverify_play_not_found_unconfirmed',
      purchaseToken: TOKEN,
    });
    expect(job).not.toHaveProperty('expireAt');
    expect(job).not.toHaveProperty('terminalAtMs');
    expect((await repository.peekBinding(key))?.status).toBe('active');
    expect(await repository.peekOwner(key)).toBe(UID);
    sensitiveFree(allLines());
    await app.close();
  });

  it('a failed reflection during recovery is counted and alerted (RISK-ACK-RECOVER-REFLECT-SILENT)', async () => {
    const { outbox, entry } = await seeded(TOKEN);
    await runPremiumAckSweep({ outbox, nowMs: ackBudgetEndMs(entry), reverify: async () => active(true) });
    const { app, logs } = await sweepApp({
      outbox,
      reverify: async () => billingResult('expired', 'subscription_expired'),
      onTerminal: async () => ({ result: 'retry', reason: 'binding_unavailable' }),
    });
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: { jobId: ID } });
    expect(response.json()).toMatchObject({ status: 'ok', terminal: 1, reflectFailed: 1 });
    expect(logs().find((l) => l.operation === 'premium_ack_recovery')).toMatchObject({ level: 50, severity: 'ERROR', ackReflectFailed: 1, ackAttention: 1 });
    await app.close();
  });
});

describe('G10C pending purchase', () => {
  it('PENDING → no job, no task, no ack; later PURCHASED → job opens, exactly one ack', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    const play = fakePlay({
      verify: [
        { subscriptionState: 'SUBSCRIPTION_STATE_PENDING', lineItems: [{ productId: MONTHLY }] },
        {
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
          lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
        },
      ],
    });
    const request = { platform: 'android' as const, productId: MONTHLY, purchaseToken: TOKEN };
    const pending = await play.reverify(request);
    expect(pending).toMatchObject({ status: 'pending' });
    expect(await settlePremiumPlayAck({ ...settleInput(outbox, T0, { schedule }), result: pending, acknowledge: play.acknowledge })).toBe('not_required');
    expect(await outbox.get(ID)).toBeNull();
    expect(play.calls.ack).toBe(0);
    const purchased = await play.reverify(request);
    expect(purchased).toMatchObject({ status: 'active', acknowledgementPending: true });
    expect(await settlePremiumPlayAck({ ...settleInput(outbox, T0 + HOUR, { schedule }), result: purchased, acknowledge: play.acknowledge })).toBe('acknowledged');
    expect(play.calls.ack).toBe(1);
    expect(await outbox.get(ID)).toMatchObject({ status: 'done', createdAtMs: T0 + HOUR });
    expect(tasks.requests).toHaveLength(0);
  });
});

describe('G10C timeouts and sweep time budget', () => {
  it('production bounds: verify ≤ 20 s, token ≤ 20 s, two calls inside the lease, sweep under the route limit', () => {
    expect(PLAY_VERIFY_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(PLAY_ACK_REQUEST_TIMEOUT_MS);
    expect(PLAY_TOKEN_TIMEOUT_MS).toBeLessThanOrEqual(PLAY_ACK_REQUEST_TIMEOUT_MS);
    expect(PLAY_TOKEN_TIMEOUT_MS + PLAY_VERIFY_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(PLAY_ACK_CALL_TIMEOUT_MS);
    expect(PLAY_TOKEN_TIMEOUT_MS + PLAY_ACK_REQUEST_TIMEOUT_MS).toBeLessThanOrEqual(PLAY_ACK_CALL_TIMEOUT_MS);
    expect(2 * PLAY_ACK_CALL_TIMEOUT_MS).toBeLessThan(PLAY_ACK_LEASE_MS);
    expect(PLAY_ACK_SWEEP_BUDGET_MS + 2 * PLAY_ACK_CALL_TIMEOUT_MS).toBeLessThan(PLAY_ACK_ROUTE_LIMIT_MS);
    expect(PLAY_ACK_ROUTE_LIMIT_MS).toBe(180_000);
  });

  it('hanging getToken → provider_unavailable on verify, non-ok on ack (call-site timeout)', async () => {
    const verifier = createGooglePlayVerifier({
      packageName: 'app.oracly',
      credentials: null,
      useApplicationDefaultCredentials: true,
      getAccessToken: () => new Promise<string>(() => undefined),
      tokenTimeoutMs: 20,
      fetchImpl: async () => { throw new Error('fetch must not run without a token'); },
    });
    const request = { platform: 'android' as const, productId: MONTHLY, purchaseToken: TOKEN };
    expect(await verifier.verify(request)).toEqual({ status: 'error', reason: 'provider_unavailable' });
    expect(await verifier.acknowledge!(request)).toMatchObject({ ok: false, permanent: false, already: false });
  });

  it('hanging verify fetch is aborted by its signal → provider_unavailable', async () => {
    const signals: AbortSignal[] = [];
    const verifier = createGooglePlayVerifier({
      packageName: 'app.oracly',
      credentials: null,
      useApplicationDefaultCredentials: true,
      getAccessToken: async () => 'fake-access-token',
      requestTimeoutMs: 20,
      fetchImpl: (_input, init) => new Promise<Response>((_, reject) => {
        const signal = init?.signal as AbortSignal;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(signal.reason));
      }),
    });
    for (const productId of [MONTHLY, 'app.oracly.premium.lifetime']) {
      expect(await verifier.verify({ platform: 'android', productId, purchaseToken: TOKEN })).toEqual({ status: 'error', reason: 'provider_unavailable' });
    }
    expect(signals).toHaveLength(2);
    expect(signals.every((s) => s.aborted)).toBe(true);
  });

  it('one hanging reverify and one hanging ack do not stop the sweep; both retried with a wake', async () => {
    const tasks = fakeTasks();
    const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
    const outbox = new MemoryPlayAckOutbox();
    const stuck = await seeded('stuck-reverify', {}, outbox);
    const stuckAck = await seeded('stuck-ack', {}, outbox);
    const fine = await seeded('fine', {}, outbox);
    let acks = 0;
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: T0,
      callTimeoutMs: 20,
      reverify: (j) => (j.id === stuck.entry.id ? new Promise<BillingVerifyResult>(() => undefined) : Promise.resolve(active(true))),
      acknowledge: (r) => {
        acks += 1;
        return r.purchaseToken === 'stuck-ack' ? new Promise<PlayAcknowledgeResult>(() => undefined) : ackOk();
      },
      schedule,
    });
    expect(tally).toEqual({ done: 1, closed: 0, pending: 2, attention: 0 });
    expect(acks).toBe(2);
    expect(await outbox.get(stuck.entry.id)).toMatchObject({ status: 'pending', lastReason: 'reverify_provider_unavailable', leaseOwner: null });
    expect(await outbox.get(stuckAck.entry.id)).toMatchObject({ status: 'pending', lastReason: 'ack_uncertain', leaseOwner: null });
    expect(await outbox.get(fine.entry.id)).toMatchObject({ status: 'done' });
    expect(tasks.names()).toHaveLength(2);
  });

  it('sweep time budget: no new job after the budget, 503 + WARNING; the redelivery finishes the rest', async () => {
    const outbox = new MemoryPlayAckOutbox();
    for (const token of ['b1', 'b2', 'b3']) await seeded(token, {}, outbox);
    let clockMs = 0;
    const { app, logs } = await sweepApp({
      outbox,
      reverify: async () => {
        clockMs += 60_000;
        return active(true);
      },
      acknowledge: ackOk,
      clock: () => clockMs,
    });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const first = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    expect(first.statusCode).toBe(503);
    expect(first.json()).toMatchObject({ status: 'deferred', done: 2, deferred: 1 });
    expect(logs().find((l) => l.operation === 'premium_ack_sweep')).toMatchObject({ level: 40, severity: 'WARNING', ackDeferred: 1 });
    const second = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ status: 'ok', done: 1 });
    expect(await outbox.listDue(T0 + HOUR)).toEqual([]);
    // A spent budget takes no job at all: every due job is deferred, untouched.
    const spent = await seeded('budget-spent', {}, outbox);
    let reverifies = 0;
    const detailed = await runPremiumAckSweepDetailed({
      outbox,
      nowMs: T0,
      reverify: async () => {
        reverifies += 1;
        return active(true);
      },
      acknowledge: ackOk,
      budgetMs: 0,
    });
    expect(detailed.tally).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(detailed.signals.deferred).toBe(1);
    expect(reverifies).toBe(0);
    const untouched = await outbox.get(spent.entry.id);
    expect(untouched).toMatchObject({ status: 'pending', attempts: 0 });
    expect(untouched?.leaseOwner).toBeUndefined();
    await app.close();
  });
});

describe('G10C Play errors: no write, scheduled retry, severity', () => {
  const cases: Array<[number | 'throw', string, number]> = [
    [401, 'reverify_play_http_401', 50],
    [403, 'reverify_play_http_403', 50],
    [429, 'reverify_play_http_429', 30],
    [500, 'reverify_play_http_500', 30],
    [503, 'reverify_play_http_503', 30],
    ['throw', 'reverify_provider_unavailable', 30],
  ];
  for (const [step, reason, level] of cases) {
    it(`reverify ${step}: pending, ${reason}, wake at nextAttemptAtMs, log level ${level}`, async () => {
      const tasks = fakeTasks();
      const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
      const { outbox, entry } = await seeded(TOKEN);
      const play = fakePlay({ verify: [step] });
      const hook = vi.fn<AckTerminalHook>(async () => ({ result: 'reflected' }));
      const { app, logs, allLines } = await sweepApp({ outbox, reverify: play.reverify, acknowledge: play.acknowledge, onTerminal: hook, schedule });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
      expect((await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} })).statusCode).toBe(200);
      const stored = await outbox.get(ID);
      expect(stored).toMatchObject({ status: 'pending', lastReason: reason, attempts: 1 });
      expect(play.calls.ack).toBe(0);
      expect(hook).not.toHaveBeenCalled();
      expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, nextAckAttemptAtMs(entry, T0))]);
      const sweepLog = logs().find((l) => l.operation === 'premium_ack_sweep');
      expect(sweepLog?.level).toBe(level);
      if (level === 50) expect(sweepLog).toMatchObject({ severity: 'ERROR', ackConfig: 1 });
      else expect(sweepLog?.severity).toBeUndefined();
      sensitiveFree(allLines());
      await app.close();
    });
  }

  const ackCases: Array<[number | 'throw', string, number, number]> = [
    [403, 'ack_auth_403', 50, 1],
    [429, 'ack_rate_limited', 30, 0],
    ['throw', 'ack_uncertain', 30, 0],
  ];
  for (const [step, reason, level, attention] of ackCases) {
    it(`ack ${step}: pending, ${reason}, wake scheduled, attention ${attention}, log level ${level}`, async () => {
      const tasks = fakeTasks();
      const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
      const { outbox, entry } = await seeded(TOKEN);
      const play = fakePlay({ ack: [step] });
      const { app, logs, allLines } = await sweepApp({ outbox, reverify: play.reverify, acknowledge: play.acknowledge, schedule });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(T0);
      const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
      expect(response.json()).toMatchObject({ status: 'ok', done: 0, closed: 0, pending: 1, attention });
      expect(play.calls).toEqual({ verify: 1, ack: 1 });
      expect(await outbox.get(ID)).toMatchObject({ status: 'pending', lastReason: reason, attempts: 1, leaseOwner: null });
      expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, nextAckAttemptAtMs(entry, T0))]);
      const sweepLog = logs().find((l) => l.operation === 'premium_ack_sweep');
      expect(sweepLog?.level).toBe(level);
      if (level === 50) expect(sweepLog).toMatchObject({ severity: 'ERROR', ackConfig: 1, ackAttention: 1 });
      else {
        expect(sweepLog?.severity).toBeUndefined();
        expect(sweepLog?.ackConfig).toBeUndefined();
      }
      sensitiveFree(allLines());
      await app.close();
    });
  }

  it('ack 401 and provider_not_configured are ERROR (timer); ack 503 alone is not', async () => {
    for (const [ack, expected] of [[401, 'error'], [503, null]] as const) {
      const { outbox } = await seeded(TOKEN);
      const play = fakePlay({ ack: [ack] });
      const { log, entries } = fakeLog();
      await runPremiumAckTimerSweep(log, { outbox, reverify: play.reverify, acknowledge: play.acknowledge }, T0);
      if (expected) expect(entries[0]).toMatchObject({ level: 'error', fields: { severity: 'ERROR', ackConfig: 1 } });
      else expect(entries).toEqual([]);
    }
    const { outbox } = await seeded(TOKEN);
    const { log, entries } = fakeLog();
    await runPremiumAckTimerSweep(log, { outbox, reverify: async () => billingResult('unverified', 'provider_not_configured') }, T0);
    expect(entries[0]).toMatchObject({ level: 'error', fields: { severity: 'ERROR', ackConfig: 1 } });
    sensitiveFree(JSON.stringify(entries));
  });

  it('attention without a config problem is WARNING (timer)', async () => {
    const { outbox, entry } = await seeded(TOKEN);
    const { log, entries } = fakeLog();
    await runPremiumAckTimerSweep(log, { outbox, reverify: async () => active(true) }, ackBudgetEndMs(entry));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'warn', fields: { severity: 'WARNING', ackAttention: 1 } });
  });
});

describe('G10C settle backoff through the verify route (one store, call-level)', () => {
  const authed = () => ({
    ...testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: 'billing-test-secret',
      AI_JWT_ISSUER: 'https://issuer.example',
      AI_JWT_AUDIENCE: 'oracly-ai',
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
    }),
    // The scheduler gets its own queue config; the route config stays as in G10A.
    billingRateLimitMax: 1000,
  } as AppConfig);

  it('10 rapid verifies: one ack attempt in the backoff window, one task slot, no second binding; due verify acks once', async () => {
    const tasks = fakeTasks();
    const { log, entries } = fakeLog();
    const schedule = createPremiumAckTaskScheduler(queueConfig, log, tasks.auth as never);
    const real = new InMemoryEntitlementRepository();
    const claims: string[] = [];
    const repository = new Proxy(real, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          if (prop === 'claim' || prop === 'claimWithPlayAck') claims.push(String(args[1]));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
    let acks = 0;
    const google: StoreVerifier = {
      get configured() { return true; },
      verify: async () => active(acks < 2),
      acknowledge: async () => {
        acks += 1;
        return acks === 1 ? { ok: false, permanent: false, already: false } : { ok: true, permanent: false, already: false };
      },
    };
    const app = Fastify();
    await registerBillingRoutes(app, authed(), { google }, repository, new MemorySharedWindowStore(), undefined, { ackTasks: schedule });
    await app.ready();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(T0);
    const post = (sub: string) => app.inject({
      method: 'POST',
      url: '/v1/billing/verify',
      headers: { authorization: `Bearer ${signHs256('billing-test-secret', { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}` },
      payload: { platform: 'android', productId: MONTHLY, purchaseToken: TOKEN },
    });
    for (let i = 0; i < 10; i += 1) {
      vi.setSystemTime(T0 + i * 1_000);
      expect((await post('user-a')).json()).toMatchObject({ status: 'active' });
    }
    expect(acks).toBe(1);
    expect(tasks.names()).toEqual([premiumAckWakeTaskId(ID, T0 + 5 * MIN)]);
    expect(tasks.duplicates).toBe(9);
    expect((await post('user-b')).json()).toMatchObject({ status: 'unverified', reason: 'purchase_bound_to_other_account' });
    vi.setSystemTime(T0 + 5 * MIN);
    expect((await post('user-a')).json()).toMatchObject({ status: 'active' });
    expect(acks).toBe(2);
    expect(new Set(claims)).toEqual(new Set([keyOf('user-a')]));
    expect(await real.peekOwner(purchaseBindingKey('android', TOKEN))).toBe(keyOf('user-a'));
    expect(entries).toEqual([]);
    await app.close();
  });

  it('settle-time Play 401 on the verify route → one ERROR settle log (counts + code only, no token/identity); a transient ack logs none', async () => {
    for (const [ack, expectAlert] of [
      [{ ok: false, permanent: false, already: false, failure: 'auth', httpStatus: 401 }, true],
      [{ ok: false, permanent: false, already: false }, false],
    ] as const) {
      const tasks = fakeTasks();
      const schedule = createPremiumAckTaskScheduler(queueConfig, undefined, tasks.auth as never);
      const lines: string[] = [];
      const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
      const google: StoreVerifier = {
        get configured() { return true; },
        verify: async () => active(true),
        acknowledge: async () => ack as unknown as PlayAcknowledgeResult,
      };
      await registerBillingRoutes(app, authed(), { google }, new InMemoryEntitlementRepository(), new MemorySharedWindowStore(), undefined, { ackTasks: schedule });
      await app.ready();
      const response = await app.inject({
        method: 'POST',
        url: '/v1/billing/verify',
        headers: { authorization: `Bearer ${signHs256('billing-test-secret', { sub: 'user-a', iss: 'https://issuer.example', aud: 'oracly-ai' })}` },
        payload: { platform: 'android', productId: MONTHLY, purchaseToken: TOKEN },
      });
      expect(response.json()).toMatchObject({ status: 'active' });
      const settleLogs = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.operation === 'premium_ack_settle');
      if (expectAlert) {
        expect(settleLogs).toHaveLength(1);
        expect(settleLogs[0]).toMatchObject({ level: 50, severity: 'ERROR', errorCode: 'config', ackConfig: 1, ackAttention: 1 });
      } else {
        expect(settleLogs).toEqual([]);
      }
      // The failure still scheduled its wake (no write beyond the outbox).
      expect(tasks.names()).toHaveLength(1);
      const text = lines.join('\n');
      expect(lines.some((l) => l.includes('"msg":"incoming request"'))).toBe(true);
      sensitiveFree(text);
      expect(text).not.toContain(keyOf('user-a'));
      expect(text).not.toContain('user-a');
      await app.close();
    }
  });
});

/** Same transactional fake as tests/premium-ack-g10a.test.ts (commit at the end, one at a time). */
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
    doc: (collection: string, id: string) => docs.get(`${collection}/${id}`),
  };
}
