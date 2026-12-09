/**
 * D-218 §4 — Premium acknowledge P3 fixes.
 *  A. log safety: every premium-ack log line of an authorized sweep (incl. the
 *     D-217 `premium_ack_health` line) goes through `logSafe`; only SafeLog
 *     keys; no token, job id, identity, owner hash or provider body;
 *  B. index_missing: one missing-index event = one count (single sweep,
 *     repeated sweeps, concurrent sweeps);
 *  C. read cost: listing calls / billed document reads before → after;
 *  health signals: all five categories still raised.
 *
 * Self-contained (D-218 test rule): no ./helpers.js, no account-deletion /
 * owner-commerce-sweep / production-wiring import. Synthetic in-memory
 * outbox only — no Firestore, no network, no production.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { PremiumAckIndexMissing, ackJobId, summarizePremiumAckHealth } from '../src/billing/premium-play-ack.js';
import type { AckCursor, AckJob, AckPage, AckPageRequest, PremiumAckOutbox } from '../src/billing/premium-play-ack.js';
import { registerPremiumAckSweepRoute, reportPremiumAckHealth } from '../src/routes/premium-ack-sweep.js';
import type { BillingVerifyResult } from '../src/billing/types.js';
import * as logging from '../src/logging.js';

vi.mock('../src/logging.js', async () => {
  const actual = await vi.importActual<typeof import('../src/logging.js')>('../src/logging.js');
  return { ...actual, logSafe: vi.fn(actual.logSafe) };
});

const logSafeSpy = vi.mocked(logging.logSafe);

const MIN = 60 * 1000;
const DAY = 24 * 60 * MIN;
const MONTHLY = 'app.oracly.premium.monthly';
const TOKEN_PREFIX = 'd218-token-SECRET-';
const OWNER_SUB = 'sub:0123456789abcdef01234567';
const PROVIDER_BODY = 'provider-body-SECRET';
const SWEEP_PATH = '/v1/billing/premium-ack/sweep';

function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
const OWNER_HASH = sha(OWNER_SUB);

/** Every key of logging.ts SafeLog after D-218 (the allowlist). */
const SAFE_LOG_KEYS = new Set([
  'requestId', 'operation', 'model', 'latencyMs', 'status', 'errorCode', 'providerResponsePresent',
  'providerTextLength', 'imagePayloadPresent', 'parsedOk', 'identityPresent', 'bindFailure', 'priorViolation',
  'diagnosticStage', 'firstStage', 'secondStage', 'ackDone', 'ackClosed', 'ackPending', 'ackAttention', 'severity',
  'ackDeferred', 'ackConfig', 'ackReflectFailed', 'ackScheduleFailed', 'ackFailedJobs', 'ackIndexFallback', 'errorName',
  // D-218 additions (health line)
  'healthCodes', 'ackBudgetExhausted', 'ackReviewOverdue', 'ackIndexMissing', 'ackOwnerIneligible',
  'ackLongUnresolved', 'ackOpenPending', 'healthComplete',
]);
/** pino's own keys on every line. */
const PINO_KEYS = new Set(['level', 'time', 'pid', 'hostname', 'reqId', 'msg']);

function pendingJob(n: string, over: Partial<AckJob> = {}): AckJob {
  const now = Date.now();
  const purchaseToken = `${TOKEN_PREFIX}${n}`;
  return {
    id: ackJobId('android', purchaseToken),
    ownerHash: OWNER_HASH,
    platform: 'android',
    productId: MONTHLY,
    purchaseToken,
    attempts: 1,
    createdAtMs: now,
    nextAttemptAtMs: now - 1000,
    status: 'pending',
    lastReason: 'play_http_503',
    ...over,
  };
}

function stalledJob(n: string, over: Partial<AckJob> = {}): AckJob {
  const now = Date.now();
  return pendingJob(n, {
    status: 'closed',
    recoverable: true,
    lastReason: 'deadline',
    lastFailure: 'play_http_503',
    reviewRequiredAtMs: now - 2 * DAY,
    reviewDueAtMs: now - DAY,
    nextAttemptAtMs: now - 3 * DAY,
    ...over,
  });
}

function compareDue(a: { id: string; nextAttemptAtMs?: number }, b: { id: string; nextAttemptAtMs?: number }): number {
  const t = Number(a.nextAttemptAtMs ?? 0) - Number(b.nextAttemptAtMs ?? 0);
  if (t !== 0) return t;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

function compareId(a: { id: string }, b: { id: string }): number {
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/**
 * Synthetic paged outbox with a read counter. Billing model of a Firestore
 * query: each returned document is one read; an empty result is one read; a
 * failed query (FAILED_PRECONDITION) is counted separately (no document).
 * Every claim is refused (another worker holds the lease), so a sweep run
 * costs exactly its listings and writes nothing.
 */
class CountingOutbox implements PremiumAckOutbox {
  readonly jobs = new Map<string, AckJob>();
  readonly missing = { due: false, recover: false };
  readonly stats = { dueCalls: 0, recoverCalls: 0, docReads: 0, failedListings: 0, claims: 0, writes: 0 };

  constructor(list: AckJob[]) {
    for (const job of list) this.jobs.set(job.id, { ...job });
  }

  private slice(all: AckJob[], page: AckPageRequest, isAfter: (job: AckJob, after: AckCursor) => boolean, cursor: (job: AckJob) => AckCursor): AckPage {
    const rest = page.after ? all.filter((job) => isAfter(job, page.after!)) : all;
    const limit = Math.max(1, Math.trunc(page.limit));
    const taken = rest.slice(0, limit + 1);
    this.stats.docReads += Math.max(1, taken.length);
    const jobs = taken.slice(0, limit);
    const last = jobs[jobs.length - 1];
    return {
      jobs: jobs.map((job) => ({ ...job })),
      hasMore: taken.length > limit,
      ...(last ? { next: cursor(last) } : {}),
      source: 'query',
    };
  }

  async listDuePage(dueAtMs: number, page: AckPageRequest): Promise<AckPage> {
    this.stats.dueCalls += 1;
    if (this.missing.due) {
      this.stats.failedListings += 1;
      throw new PremiumAckIndexMissing();
    }
    const all = [...this.jobs.values()].filter((job) => job.status === 'pending' && job.nextAttemptAtMs <= dueAtMs).sort(compareDue);
    return this.slice(all, page, (job, after) => compareDue(job, after) > 0, (job) => ({ id: job.id, nextAttemptAtMs: job.nextAttemptAtMs }));
  }

  async listRecoverablePage(page: AckPageRequest): Promise<AckPage> {
    this.stats.recoverCalls += 1;
    if (this.missing.recover) {
      this.stats.failedListings += 1;
      throw new PremiumAckIndexMissing();
    }
    const all = [...this.jobs.values()].filter((job) => job.recoverable === true).sort(compareId);
    return this.slice(
      all.filter((job) => job.status === 'closed'),
      page,
      (job, after) => compareId(job, after) > 0,
      (job) => ({ id: job.id }),
    );
  }

  async claim(): Promise<null> {
    this.stats.claims += 1;
    return null;
  }
  async enqueue(): Promise<'duplicate'> {
    this.stats.writes += 1;
    return 'duplicate';
  }
  async markDone(): Promise<boolean> {
    this.stats.writes += 1;
    return false;
  }
  async close(): Promise<boolean> {
    this.stats.writes += 1;
    return false;
  }
  async recordFailure(): Promise<boolean> {
    this.stats.writes += 1;
    return false;
  }
  async release(): Promise<boolean> {
    this.stats.writes += 1;
    return false;
  }
  async listDue(): Promise<AckJob[]> {
    throw new Error('unpaged listing not expected');
  }
  async listRecoverable(): Promise<AckJob[]> {
    throw new Error('unpaged listing not expected');
  }
  async get(id: string): Promise<AckJob | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }
}

type LogEntry = { level: string; msg: string; fields: Record<string, unknown> };
function captureLog() {
  const entries: LogEntry[] = [];
  const at = (level: string) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, msg, fields: JSON.parse(JSON.stringify(fields)) as Record<string, unknown> });
  };
  const log = {
    level: 'info',
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    debug: at('debug'),
    trace: at('trace'),
    fatal: at('fatal'),
    silent: () => undefined,
    child: () => log,
  } as unknown as FastifyBaseLogger;
  return { log, entries };
}

const noReverify = async (): Promise<BillingVerifyResult> => {
  throw new Error('reverify not expected');
};

type RouteRun = {
  statuses: number[];
  bodies: string[];
  logs: Array<Record<string, unknown>>;
  raw: string;
  logSafeCalls: number;
  logSafeMessages: string[];
};

async function sweepRuns(outbox: PremiumAckOutbox, runs: number, concurrent: boolean): Promise<RouteRun> {
  const lines: string[] = [];
  const app = Fastify({
    disableRequestLogging: true,
    logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } },
  });
  await registerPremiumAckSweepRoute(app, {} as AppConfig, { outbox, reverify: noReverify }, async () => true);
  await app.ready();
  logSafeSpy.mockClear();
  const fire = () => app.inject({ method: 'POST', url: SWEEP_PATH, payload: {} });
  const responses = [];
  if (concurrent) {
    responses.push(...(await Promise.all(Array.from({ length: runs }, fire))));
  } else {
    for (let i = 0; i < runs; i += 1) responses.push(await fire());
  }
  const logSafeCalls = logSafeSpy.mock.calls.length;
  const logSafeMessages = logSafeSpy.mock.calls.map((call) => call[2]);
  await app.close();
  const logs = lines
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((entry) => typeof entry.msg === 'string' && entry.msg.startsWith('premium_ack'));
  return {
    statuses: responses.map((r) => r.statusCode),
    bodies: responses.map((r) => r.body),
    logs,
    raw: `${lines.join('\n')}\n${responses.map((r) => r.body).join('\n')}`,
    logSafeCalls,
    logSafeMessages,
  };
}

function healthLines(run: RouteRun) {
  return run.logs.filter((entry) => entry.msg === 'premium_ack_health');
}

function expectSecretFree(text: string, jobs: AckJob[]) {
  for (const job of jobs) {
    expect(text).not.toContain(job.id);
    expect(text).not.toContain(job.purchaseToken);
  }
  for (const secret of [TOKEN_PREFIX, OWNER_SUB, OWNER_HASH, PROVIDER_BODY, 'purchaseToken', 'identityKey', 'ownerHash', 'jobId', 'leaseOwner', 'uid']) {
    expect(text).not.toContain(secret);
  }
  // No 64-hex value (job id / owner hash shape) anywhere.
  expect(text).not.toMatch(/[0-9a-f]{64}/);
}

function expectSafeKeysOnly(entry: Record<string, unknown>) {
  const extra = Object.keys(entry).filter((key) => !PINO_KEYS.has(key) && !SAFE_LOG_KEYS.has(key));
  expect(extra).toEqual([]);
}

function report(scenario: string, outbox: CountingOutbox, ackIndexMissing: unknown[]) {
  console.log(`D218_P3_READS ${scenario} ${JSON.stringify(outbox.stats)} ackIndexMissing=${JSON.stringify(ackIndexMissing)}`);
}

beforeEach(() => {
  logSafeSpy.mockClear();
});

// ---------------------------------------------------------------------------
// A — log safety
// ---------------------------------------------------------------------------

describe('D-218 A — every premium-ack line of a sweep goes through logSafe', () => {
  it('healthy sweep: sweep + health lines are logSafe calls; SafeLog keys only; no secret; INFO health line carries no severity', async () => {
    const jobs = [pendingJob('a-1'), pendingJob('a-2', { nextAttemptAtMs: Date.now() + DAY })];
    const outbox = new CountingOutbox(jobs);
    const run = await sweepRuns(outbox, 1, false);
    expect(run.statuses).toEqual([200]);
    expect(run.logs.map((entry) => entry.msg)).toEqual(['premium_ack_sweep', 'premium_ack_health']);
    // Every premium-ack line written by the route is one logSafe call (no direct log.*).
    expect(run.logSafeCalls).toBe(run.logs.length);
    expect(run.logSafeMessages).toEqual(['premium_ack_sweep', 'premium_ack_health']);
    for (const entry of run.logs) expectSafeKeysOnly(entry);
    const [health] = healthLines(run);
    expect(health).toMatchObject({ operation: 'premium_ack_health', ackOpenPending: 2, healthComplete: true, ackIndexMissing: 0 });
    // logSafe convention (as premium_ack_sweep): no `severity` key at INFO.
    expect(health).not.toHaveProperty('severity');
    expect(health).not.toHaveProperty('errorCode');
    expectSecretFree(run.raw, jobs);
    expect(outbox.stats.writes).toBe(0);
  });

  it('ERROR health line (all categories) through logSafe: fixed codes + numbers only, no secret', async () => {
    const jobs = [
      pendingJob('e-owner', { ownerHash: undefined }),
      pendingJob('e-old', { createdAtMs: Date.now() - 8 * DAY }),
      stalledJob('e-stalled'),
    ];
    const outbox = new CountingOutbox(jobs);
    const run = await sweepRuns(outbox, 1, false);
    expect(run.logSafeCalls).toBe(run.logs.length);
    const [health] = healthLines(run);
    expect(health).toMatchObject({
      level: 50,
      severity: 'ERROR',
      errorCode: 'budget_exhausted',
      healthCodes: ['budget_exhausted', 'review_overdue', 'owner_ineligible', 'long_unresolved'],
      ackBudgetExhausted: 1,
      ackReviewOverdue: 1,
      ackIndexMissing: 0,
      ackOwnerIneligible: 1,
      ackLongUnresolved: 1,
      ackOpenPending: 2,
      healthComplete: true,
    });
    for (const entry of run.logs) expectSafeKeysOnly(entry);
    expectSecretFree(run.raw, jobs);
  });

  it('failing health scan: one ERROR health_unavailable via logSafe, error class only (no provider body / identity / hash)', async () => {
    const failing = {
      listDuePage: async (): Promise<AckPage> => {
        throw new Error(`${PROVIDER_BODY} ${OWNER_SUB} ${OWNER_HASH} ${TOKEN_PREFIX}x`);
      },
      listRecoverablePage: async (): Promise<AckPage> => ({ jobs: [], hasMore: false, source: 'list' }),
    } as unknown as PremiumAckOutbox;
    const { log, entries } = captureLog();
    const line = await reportPremiumAckHealth(log, 'req-fail', failing, 0);
    expect(logSafeSpy).toHaveBeenCalledTimes(1);
    expect(logSafeSpy.mock.calls[0][1]).toBe('error');
    expect(logSafeSpy.mock.calls[0][2]).toBe('premium_ack_health');
    expect(entries).toHaveLength(1);
    expect(entries[0].fields).toEqual({
      requestId: 'req-fail',
      operation: 'premium_ack_health',
      severity: 'ERROR',
      errorCode: 'health_unavailable',
      healthCodes: ['health_unavailable'],
      ackIndexMissing: 0,
      healthComplete: false,
      errorName: 'Error',
    });
    expect(line).toMatchObject({ severity: 'ERROR', errorCode: 'health_unavailable' });
    expectSecretFree(JSON.stringify(entries), []);
  });

  it('a logger that throws never breaks the health report', async () => {
    const log = {
      info: () => { throw new Error('logger down'); },
      warn: () => { throw new Error('logger down'); },
      error: () => { throw new Error('logger down'); },
      child() { return this; },
    } as unknown as FastifyBaseLogger;
    const line = await reportPremiumAckHealth(log, 'req-throw', new CountingOutbox([]), 0);
    expect(line).toMatchObject({ severity: 'INFO', healthComplete: true });
  });
});

// ---------------------------------------------------------------------------
// B — index_missing: one event, one count
// ---------------------------------------------------------------------------

describe('D-218 B — index_missing is counted once per event', () => {
  it('single sweep, composite (due) index missing: sweep counts 1, health counts 1 (not 2 / 3), due listing not repeated', async () => {
    const jobs = [stalledJob('b-stalled'), pendingJob('b-pending')];
    const outbox = new CountingOutbox(jobs);
    outbox.missing.due = true;
    const run = await sweepRuns(outbox, 1, false);
    const health = healthLines(run);
    report('B1-single-sweep-due-missing', outbox, health.map((h) => h.ackIndexMissing));
    expect(run.statuses).toEqual([503]);
    expect(run.logs.filter((e) => e.msg === 'premium_ack_index_fallback')).toHaveLength(1);
    expect(run.logs.find((e) => e.msg === 'premium_ack_index_fallback')).toMatchObject({ errorCode: 'index_missing', ackIndexFallback: 1 });
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({ ackIndexMissing: 1, healthComplete: false, ackBudgetExhausted: 1 });
    expect(health[0].healthCodes).toEqual(['budget_exhausted', 'review_overdue', 'index_missing', 'health_incomplete']);
    // The failing due query is issued once (by the sweep), never re-issued by the health scan.
    expect(outbox.stats.dueCalls).toBe(1);
    expect(outbox.stats.failedListings).toBe(1);
    expect(outbox.stats.recoverCalls).toBe(1);
    expect(run.logSafeCalls).toBe(run.logs.length);
    expectSecretFree(run.raw, jobs);
  });

  it('repeated sweeps (two in a row): each run reports exactly 1 — never accumulated across runs', async () => {
    const outbox = new CountingOutbox([stalledJob('r-stalled')]);
    outbox.missing.due = true;
    const run = await sweepRuns(outbox, 2, false);
    const health = healthLines(run);
    report('B2-two-sequential-sweeps-due-missing', outbox, health.map((h) => h.ackIndexMissing));
    expect(run.statuses).toEqual([503, 503]);
    expect(health.map((h) => h.ackIndexMissing)).toEqual([1, 1]);
    expect(run.logs.filter((e) => e.msg === 'premium_ack_index_fallback').map((e) => e.ackIndexFallback)).toEqual([1, 1]);
    expect(outbox.stats.dueCalls).toBe(2);
    expect(new Set(health.map((h) => h.requestId)).size).toBe(2);
  });

  it('two concurrent sweeps: each line counts its own run once (no cross-run leak, no line above 1)', async () => {
    const outbox = new CountingOutbox([stalledJob('c-stalled')]);
    outbox.missing.due = true;
    const run = await sweepRuns(outbox, 2, true);
    const health = healthLines(run);
    report('B3-two-concurrent-sweeps-due-missing', outbox, health.map((h) => h.ackIndexMissing));
    expect(run.statuses).toEqual([503, 503]);
    expect(health.map((h) => h.ackIndexMissing)).toEqual([1, 1]);
    expect(outbox.stats.dueCalls).toBe(2);
    expect(outbox.stats.recoverCalls).toBe(2);
    expect(run.logSafeCalls).toBe(run.logs.length);
  });

  it('health scan alone: due index missing = 1; prior sweep miss + same index = still 1; both indexes missing = 2 (two distinct listings, each once)', async () => {
    const dueOnly = new CountingOutbox([stalledJob('h-1')]);
    dueOnly.missing.due = true;
    expect(await summarizePremiumAckHealth(dueOnly, Date.now())).toMatchObject({ indexMissing: 1, complete: false, budgetExhausted: 1 });
    expect(dueOnly.stats.dueCalls).toBe(1);

    const prior = new CountingOutbox([stalledJob('h-2')]);
    prior.missing.due = true;
    expect(await summarizePremiumAckHealth(prior, Date.now(), { priorIndexMissing: 1 })).toMatchObject({ indexMissing: 1, complete: false, budgetExhausted: 1 });
    expect(prior.stats.dueCalls).toBe(0);

    const both = new CountingOutbox([]);
    both.missing.due = true;
    both.missing.recover = true;
    expect(await summarizePremiumAckHealth(both, Date.now(), { priorIndexMissing: 1 })).toMatchObject({ indexMissing: 2, complete: false });
    expect(both.stats.dueCalls).toBe(0);
    expect(both.stats.recoverCalls).toBe(1);
  });

  it('health_unavailable path: a sweep miss is shown once (0/1), never a raw multi-count', async () => {
    const failing = {
      listDuePage: async (): Promise<AckPage> => { throw new Error('boom'); },
      listRecoverablePage: async (): Promise<AckPage> => { throw new Error('boom'); },
    } as unknown as PremiumAckOutbox;
    const { log } = captureLog();
    const line = await reportPremiumAckHealth(log, 'req-u', failing, 3);
    expect(line).toMatchObject({ errorCode: 'health_unavailable', ackIndexMissing: 1 });
  });
});

// ---------------------------------------------------------------------------
// C — read cost (synthetic counter)
// ---------------------------------------------------------------------------

describe('D-218 C — Firestore read cost of the health scan (synthetic counter)', () => {
  it('healthy index: 150 due + 100 future pending + 30 stalled — unchanged complete scan (5 due-listing calls, 1 recover call, 433 doc reads)', async () => {
    const jobs: AckJob[] = [];
    for (let i = 0; i < 150; i += 1) jobs.push(pendingJob(`due-${i}`));
    for (let i = 0; i < 100; i += 1) jobs.push(pendingJob(`future-${i}`, { nextAttemptAtMs: Date.now() + DAY }));
    for (let i = 0; i < 30; i += 1) jobs.push(stalledJob(`stalled-${i}`, { reviewDueAtMs: Date.now() + DAY }));
    const outbox = new CountingOutbox(jobs);
    const run = await sweepRuns(outbox, 1, false);
    const health = healthLines(run);
    report('C1-healthy-150due-100future-30stalled', outbox, health.map((h) => h.ackIndexMissing));
    // sweep: 2 due pages (101 + 50); health: 3 pending pages (101 + 101 + 50) + 1 stalled page (30).
    expect(outbox.stats).toMatchObject({ dueCalls: 5, recoverCalls: 1, docReads: 433, failedListings: 0, writes: 0 });
    expect(health[0]).toMatchObject({ ackOpenPending: 250, ackBudgetExhausted: 30, healthComplete: true, ackIndexMissing: 0 });
  });

  it('due index missing: the health scan issues no second failing due query (1 due call instead of 2), stalled listing kept', async () => {
    const jobs: AckJob[] = [];
    for (let i = 0; i < 30; i += 1) jobs.push(stalledJob(`m-stalled-${i}`));
    const outbox = new CountingOutbox(jobs);
    outbox.missing.due = true;
    const run = await sweepRuns(outbox, 1, false);
    const health = healthLines(run);
    report('C2-due-missing-30stalled', outbox, health.map((h) => h.ackIndexMissing));
    expect(outbox.stats).toMatchObject({ dueCalls: 1, recoverCalls: 1, docReads: 30, failedListings: 1, writes: 0 });
    expect(health[0]).toMatchObject({ ackIndexMissing: 1, ackBudgetExhausted: 30, ackReviewOverdue: 30 });
  });
});

// ---------------------------------------------------------------------------
// Health signals kept (five categories)
// ---------------------------------------------------------------------------

describe('D-218 — the five health categories are still raised', () => {
  it('due index missing + one stalled job (no owner proof, 8 days old, review overdue): all five codes in one line', async () => {
    const jobs = [stalledJob('f-1', { ownerHash: undefined, createdAtMs: Date.now() - 8 * DAY })];
    const outbox = new CountingOutbox(jobs);
    outbox.missing.due = true;
    const run = await sweepRuns(outbox, 1, false);
    const [health] = healthLines(run);
    expect(health.healthCodes).toEqual(['budget_exhausted', 'review_overdue', 'index_missing', 'owner_ineligible', 'long_unresolved', 'health_incomplete']);
    expect(health).toMatchObject({
      severity: 'ERROR',
      ackBudgetExhausted: 1,
      ackReviewOverdue: 1,
      ackIndexMissing: 1,
      ackOwnerIneligible: 1,
      ackLongUnresolved: 1,
      healthComplete: false,
    });
    expectSecretFree(run.raw, jobs);
  });
});

// ---------------------------------------------------------------------------
// D — jobId never in a log line or a response body
// ---------------------------------------------------------------------------

describe('D-218 D — jobId (SHA-256) stays out of logs and responses', () => {
  it('sweep with pending + stalled jobs: no job id / token in any log line or response body', async () => {
    const jobs = [pendingJob('d-1'), pendingJob('d-2', { ownerHash: undefined }), stalledJob('d-3')];
    const outbox = new CountingOutbox(jobs);
    const run = await sweepRuns(outbox, 1, false);
    expect(run.bodies.join('')).not.toMatch(/[0-9a-f]{64}/);
    expectSecretFree(run.raw, jobs);
  });
});
