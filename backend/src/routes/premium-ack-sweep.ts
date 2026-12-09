/** Authenticated sweep. The outbox is the durable record. No public access. */
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { createRequestId, logSafe } from '../logging.js';
import type { SafeLog } from '../logging.js';
import { verifyCloudTask } from './reading-worker-routes.js';
import {
  PLAY_ACK_HEALTH_BUDGET_MS,
  premiumAckHealthCodes,
  runPremiumAckRecoveryDetailed,
  runPremiumAckSweepDetailed,
  summarizePremiumAckHealth,
} from '../billing/premium-play-ack.js';
import type { AckHealth, AckSignals, AckTerminalHook, PremiumAckOutbox } from '../billing/premium-play-ack.js';
import { withTimeout } from '../billing/with-timeout.js';
import { isAckJobId } from '../billing/premium-ack-wake.js';
import type { PremiumAckTaskScheduler } from '../billing/premium-ack-wake.js';
import type { BillingVerifyRequest, BillingVerifyResult, PlayAcknowledgeResult } from '../billing/types.js';

/**
 * G10C — a wake task may be delivered slightly before its scheduleTime
 * (clock skew). Within this window the task's own `atMs` is used as the DUE
 * cut-off only, so the job it was scheduled for is selected. Lease
 * freedom, the new lease end, the budget end and backoff always use the
 * real clock. Never more than this.
 */
export const PREMIUM_ACK_TASK_EARLY_TOLERANCE_MS = 60 * 1000;

type SweepDeps = {
  outbox: PremiumAckOutbox;
  reverify: (job: { productId: string; purchaseToken: string }) => Promise<BillingVerifyResult>;
  acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
  /** G10B — reflect after a committed terminal close (sweep and recovery). */
  onTerminal?: AckTerminalHook;
  /** G10C — wake/recover tasks after a failure or a stall. */
  schedule?: PremiumAckTaskScheduler;
  /** G10C test seams (production defaults otherwise). */
  callTimeoutMs?: number;
  budgetMs?: number;
  clock?: () => number;
  /** D-217 test seam: health scan limits (production defaults otherwise). */
  health?: HealthOptions;
};

type Severity = 'WARNING' | 'ERROR';

/**
 * G10C severity (RISK-ACK-ALERT-NO-SEVERITY). ERROR: configuration (not
 * configured, Play 401/403), a task that could not be created, or a recover
 * that left jobs stalled / could not reflect. WARNING: attention or deferred.
 */
function sweepSeverity(tally: { attention: number }, signals: AckSignals): Severity | undefined {
  if (signals.config > 0 || signals.scheduleFailed > 0) return 'ERROR';
  // G10C-INDEX — a job whose outbox step threw, or a listing that needed the legacy index.
  if (signals.failedJobs > 0 || signals.indexFallback > 0) return 'ERROR';
  if (tally.attention > 0 || signals.deferred > 0 || signals.reflectFailed > 0) return 'WARNING';
  return undefined;
}

/**
 * G10C-INDEX — the composite index is missing (FAILED_PRECONDITION): the
 * jobs were listed through the legacy `index` document instead. Counts only.
 */
function logIndexFallback(
  log: FastifyBaseLogger,
  requestId: string,
  operation: string,
  signals: AckSignals,
  counts: Partial<SafeLog>,
): void {
  if (signals.indexFallback <= 0) return;
  logSafe(log, 'error', 'premium_ack_index_fallback', {
    requestId,
    operation,
    severity: 'ERROR',
    errorCode: 'index_missing',
    ackIndexFallback: signals.indexFallback,
    ...counts,
  });
}

function levelOf(severity: Severity | undefined): 'info' | 'warn' | 'error' {
  if (severity === 'ERROR') return 'error';
  if (severity === 'WARNING') return 'warn';
  return 'info';
}

function signalFields(signals: AckSignals): Partial<SafeLog> {
  return {
    ackDeferred: signals.deferred || undefined,
    ackConfig: signals.config || undefined,
    ackReflectFailed: signals.reflectFailed || undefined,
    ackScheduleFailed: signals.scheduleFailed || undefined,
    ackFailedJobs: signals.failedJobs || undefined,
    ackIndexFallback: signals.indexFallback || undefined,
  };
}

function errorClass(error: unknown): string {
  const name = error instanceof Error ? error.name : '';
  return /^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? name : 'unknown';
}

/**
 * D-217 (P-3) — the one health log line written after an authorized sweep
 * run (`premium_ack_health`). Fixed shape: numbers, a boolean and fixed
 * codes only. Built here field by field (never spread from a job), so no
 * token, job id, identity, owner hash or uid can reach it.
 */
export type PremiumAckHealthLog = {
  requestId: string;
  operation: 'premium_ack_health';
  severity: 'ERROR' | 'INFO';
  errorCode?: string;
  healthCodes?: string[];
  ackBudgetExhausted?: number;
  ackReviewOverdue?: number;
  ackIndexMissing?: number;
  ackOwnerIneligible?: number;
  ackLongUnresolved?: number;
  ackOpenPending?: number;
  healthComplete?: boolean;
  errorName?: string;
};

/** Fixed code when the health scan itself failed or ran out of time (ERROR: health not proven). */
export const PREMIUM_ACK_HEALTH_UNAVAILABLE = 'health_unavailable';

type HealthOptions = {
  nowMs?: number;
  budgetMs?: number;
  clock?: () => number;
  maxPages?: number;
};

/**
 * D-217 (P-3) — read-only health scan + one log line. Never throws, never
 * changes the sweep's HTTP status or body, never writes, deletes,
 * acknowledges or refunds. ERROR when any count reaches its threshold
 * (PREMIUM_ACK_HEALTH_ERROR_AT), when the scan was incomplete, or when it
 * failed; INFO otherwise.
 */
export async function reportPremiumAckHealth(
  log: FastifyBaseLogger,
  requestId: string,
  outbox: PremiumAckOutbox,
  sweepIndexMissing: number,
  options: HealthOptions = {},
): Promise<PremiumAckHealthLog> {
  const budgetMs = options.budgetMs ?? PLAY_ACK_HEALTH_BUDGET_MS;
  let line: PremiumAckHealthLog;
  try {
    const health: AckHealth = await withTimeout(
      summarizePremiumAckHealth(outbox, options.nowMs ?? Date.now(), {
        priorIndexMissing: sweepIndexMissing,
        budgetMs,
        ...(options.clock ? { clock: options.clock } : {}),
        ...(options.maxPages != null ? { maxPages: options.maxPages } : {}),
      }),
      budgetMs,
    );
    const codes = premiumAckHealthCodes(health);
    line = {
      requestId,
      operation: 'premium_ack_health',
      severity: codes.length > 0 ? 'ERROR' : 'INFO',
      ...(codes.length > 0 ? { errorCode: codes[0], healthCodes: codes } : {}),
      ackBudgetExhausted: health.budgetExhausted,
      ackReviewOverdue: health.reviewOverdue,
      ackIndexMissing: health.indexMissing,
      ackOwnerIneligible: health.ownerIneligible,
      ackLongUnresolved: health.longUnresolved,
      ackOpenPending: health.openPending,
      healthComplete: health.complete,
    };
  } catch (error) {
    line = {
      requestId,
      operation: 'premium_ack_health',
      severity: 'ERROR',
      errorCode: PREMIUM_ACK_HEALTH_UNAVAILABLE,
      healthCodes: [PREMIUM_ACK_HEALTH_UNAVAILABLE],
      // The sweep's own missing-index event stays visible (D-218: one event = 1).
      ackIndexMissing: Math.trunc(sweepIndexMissing) > 0 ? 1 : 0,
      healthComplete: false,
      errorName: errorClass(error),
    };
  }
  try {
    // D-218 — through logSafe (SafeLog allowlist), like every other
    // premium-ack line. Severity only at ERROR (logSafe convention: an INFO
    // line carries no `severity` key); the returned line is unchanged.
    logSafe(log, line.severity === 'ERROR' ? 'error' : 'info', 'premium_ack_health', healthLogFields(line));
  } catch {
    // The logger itself is failing; the sweep answer is not affected.
  }
  return line;
}

/** D-218 — SafeLog fields of the health line, copied field by field (never spread). */
function healthLogFields(line: PremiumAckHealthLog): SafeLog {
  return {
    requestId: line.requestId,
    operation: line.operation,
    severity: line.severity === 'ERROR' ? 'ERROR' : undefined,
    errorCode: line.errorCode,
    healthCodes: line.healthCodes ? [...line.healthCodes] : undefined,
    ackBudgetExhausted: line.ackBudgetExhausted,
    ackReviewOverdue: line.ackReviewOverdue,
    ackIndexMissing: line.ackIndexMissing,
    ackOwnerIneligible: line.ackOwnerIneligible,
    ackLongUnresolved: line.ackLongUnresolved,
    ackOpenPending: line.ackOpenPending,
    healthComplete: line.healthComplete,
    errorName: line.errorName,
  };
}

/** Due cut-off: task `atMs` within the early-delivery tolerance, else the wall clock. */
function sweepDueAt(body: unknown, wallMs: number): number {
  const atMs = (body as { atMs?: unknown } | null)?.atMs;
  if (typeof atMs !== 'number' || !Number.isFinite(atMs)) return wallMs;
  if (atMs > wallMs && atMs - wallMs <= PREMIUM_ACK_TASK_EARLY_TOLERANCE_MS) return atMs;
  return wallMs;
}

/**
 * In-process timer tick. Never throws. Logs counts only when a job was
 * closed or needs attention (WARNING) or on a configuration/task failure
 * (ERROR), and the error class (no message) on failure.
 */
export async function runPremiumAckTimerSweep(
  log: FastifyBaseLogger,
  deps: SweepDeps,
  nowMs: number = Date.now(),
): Promise<void> {
  try {
    const { tally, signals } = await runPremiumAckSweepDetailed({
      outbox: deps.outbox,
      nowMs,
      reverify: (job) => deps.reverify(job),
      acknowledge: deps.acknowledge,
      onTerminal: deps.onTerminal,
      schedule: deps.schedule,
      callTimeoutMs: deps.callTimeoutMs,
      budgetMs: deps.budgetMs,
      clock: deps.clock,
    });
    const severity = sweepSeverity(tally, signals);
    const requestId = createRequestId();
    logIndexFallback(log, requestId, 'premium_ack_sweep_timer', signals, {
      ackDone: tally.done,
      ackClosed: tally.closed,
      ackPending: tally.pending,
      ackAttention: tally.attention,
    });
    if (severity || tally.closed > 0) {
      logSafe(log, severity === 'ERROR' ? 'error' : 'warn', 'premium_ack_sweep', {
        requestId,
        operation: 'premium_ack_sweep_timer',
        severity,
        ackDone: tally.done,
        ackClosed: tally.closed,
        ackPending: tally.pending,
        ackAttention: tally.attention,
        ...signalFields(signals),
      });
    }
  } catch (error) {
    logSafe(log, 'warn', 'premium_ack_sweep_failed', {
      requestId: createRequestId(),
      operation: 'premium_ack_sweep_timer',
      severity: 'WARNING',
      errorCode: errorClass(error),
    });
  }
}

export async function registerPremiumAckSweepRoute(
  app: FastifyInstance,
  config: AppConfig,
  deps: SweepDeps,
  authorize: (request: FastifyRequest) => Promise<boolean> = verifyCloudTask(config),
): Promise<void> {
  app.post('/v1/billing/premium-ack/sweep', async (request, reply) => {
    const allowed = await authorize(request).catch(() => false);
    if (!allowed) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    const requestId = request.requestId || String(request.id);
    let run: Awaited<ReturnType<typeof runPremiumAckSweepDetailed>>;
    try {
      const wallMs = Date.now();
      run = await runPremiumAckSweepDetailed({
        outbox: deps.outbox,
        nowMs: wallMs,
        dueAtMs: sweepDueAt(request.body, wallMs),
        reverify: (job) => deps.reverify(job),
        acknowledge: deps.acknowledge,
        onTerminal: deps.onTerminal,
        schedule: deps.schedule,
        callTimeoutMs: deps.callTimeoutMs,
        budgetMs: deps.budgetMs,
        clock: deps.clock,
      });
    } catch (error) {
      // The outbox is unchanged for unprocessed jobs; the queue redelivers.
      logSafe(request.log, 'error', 'premium_ack_sweep_failed', {
        requestId,
        operation: 'premium_ack_sweep',
        severity: 'ERROR',
        status: 500,
        errorCode: errorClass(error),
      });
      return reply.code(500).send(errorEnvelope(ErrorCode.internalError));
    }
    const { tally, signals } = run;
    const severity = sweepSeverity(tally, signals);
    // G10C — budget spent with due jobs left: 503 so the queue redelivers.
    // G10C-INDEX — a job whose outbox step threw (per-job isolation) keeps the
    // redelivery contract too: 503, so its wake is delivered again.
    const status = signals.deferred > 0 || signals.failedJobs > 0 ? 503 : 200;
    logIndexFallback(request.log, requestId, 'premium_ack_sweep', signals, {
      status,
      ackDone: tally.done,
      ackClosed: tally.closed,
      ackPending: tally.pending,
      ackAttention: tally.attention,
    });
    logSafe(request.log, levelOf(severity), 'premium_ack_sweep', {
      requestId,
      operation: 'premium_ack_sweep',
      severity,
      status,
      ackDone: tally.done,
      ackClosed: tally.closed,
      ackPending: tally.pending,
      ackAttention: tally.attention,
      ...signalFields(signals),
    });
    // D-217 (P-3) — read-only health of the open jobs, logged only; the
    // status and body above are unchanged by it.
    await reportPremiumAckHealth(request.log, requestId, deps.outbox, signals.indexFallback, deps.health);
    return reply.code(status).send({
      status: status === 200 ? 'ok' : 'deferred',
      ...tally,
      ...(signals.deferred > 0 ? { deferred: signals.deferred } : {}),
      ...(signals.failedJobs > 0 ? { failedJobs: signals.failedJobs } : {}),
    });
  });
  // G10A — stalled jobs (closed + recoverable) are never retried by the
  // sweep. This authenticated route reverifies each one first; it never
  // writes an entitlement and never schedules itself. G10C: a recover task
  // names exactly one job (`{ jobId }`); without a job id every stalled job
  // is processed (manual trigger), inside the same time budget.
  app.post('/v1/billing/premium-ack/recover', async (request, reply) => {
    const allowed = await authorize(request).catch(() => false);
    if (!allowed) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    const requestId = request.requestId || String(request.id);
    const jobId = (request.body as { jobId?: unknown } | null)?.jobId;
    if (jobId !== undefined && !isAckJobId(jobId)) {
      return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    let run: Awaited<ReturnType<typeof runPremiumAckRecoveryDetailed>>;
    try {
      run = await runPremiumAckRecoveryDetailed({
        outbox: deps.outbox,
        nowMs: Date.now(),
        reverify: (job) => deps.reverify(job),
        acknowledge: deps.acknowledge,
        onTerminal: deps.onTerminal,
        callTimeoutMs: deps.callTimeoutMs,
        budgetMs: deps.budgetMs,
        clock: deps.clock,
        ...(jobId !== undefined ? { ids: [jobId] } : {}),
      });
    } catch (error) {
      // G10C-DURABILITY — only an outbox (storage) step can throw here: Play
      // reverify/acknowledge failures are bounded and answered as outcomes,
      // and the G10B reflect hook never throws (notifyTerminal). Storage
      // unreachable or failing (also mid-recovery) → 5xx so the queue may
      // redeliver the SAME task (no new task is created). A healthy store
      // with no eligible job still answers 200 (skipped) above.
      logSafe(request.log, 'error', 'premium_ack_recovery_failed', {
        requestId,
        operation: 'premium_ack_recovery',
        severity: 'ERROR',
        status: 500,
        errorCode: errorClass(error),
      });
      return reply.code(500).send(errorEnvelope(ErrorCode.internalError));
    }
    const { tally, signals } = run;
    // D-217 (§5) — the stalled-job listing failed (composite index missing):
    // nothing was recovered, so never a misleading 200. 503, the same
    // redelivery contract as the sweep; authorization, the request body
    // and every other outcome (incl. budget-deferred) are unchanged.
    const status = signals.indexFallback > 0 ? 503 : 200;
    logIndexFallback(request.log, requestId, 'premium_ack_recovery', signals, {
      status,
      ackDone: tally.done,
      ackClosed: tally.terminal,
      ackPending: tally.stalled,
    });
    const severity: Severity | undefined =
      tally.stalled > 0 || signals.reflectFailed > 0 || signals.config > 0 || signals.indexFallback > 0
        ? 'ERROR'
        : signals.deferred > 0
          ? 'WARNING'
          : undefined;
    logSafe(request.log, levelOf(severity), 'premium_ack_recovery', {
      requestId,
      operation: 'premium_ack_recovery',
      severity,
      status,
      ackDone: tally.done,
      ackClosed: tally.terminal,
      ackPending: tally.stalled,
      ackAttention: tally.stalled + signals.reflectFailed,
      ...signalFields(signals),
    });
    return reply.code(status).send({
      status: status === 200 ? 'ok' : 'deferred',
      ...tally,
      ...(signals.reflectFailed > 0 ? { reflectFailed: signals.reflectFailed } : {}),
      ...(signals.deferred > 0 ? { deferred: signals.deferred } : {}),
    });
  });
}
