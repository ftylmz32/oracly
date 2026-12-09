/**
 * Premium Play acknowledge tasks on the EXISTING reading Cloud Tasks queue
 * (no new queue). The outbox is the durable record; a task is only a wake-up.
 *
 * G10C:
 *  - wake: `scheduleTime = nextAttemptAtMs`, deterministic token-free name
 *    `premium-ack-<ackJobId>-<atMs>` → the authenticated sweep route. The
 *    sweep processes every due job under its lease, so a repeated delivery
 *    is safe. 409 (same name) = success (de-duplication).
 *  - recover: at most two per job, `premium-ack-recover-<ackJobId>-<1|2>` →
 *    the authenticated recover route for that one job. Recovery never
 *    schedules itself.
 *  - A task that cannot be created leaves the job pending in the outbox; the
 *    next sweep / timer / recover finds it. Failure → ERROR log with the HTTP
 *    status or error class only (no body, token, name, job id or identity).
 *  - Missing queue configuration: no-op and ONE ERROR log per scheduler.
 *
 * `ackJobId` is a SHA-256 hex digest (64 chars); task ids allow
 * [A-Za-z0-9_-] up to 500 chars — the longest name here is 90 chars.
 */
import { GoogleAuth } from 'google-auth-library';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { createRequestId, logSafe } from '../logging.js';

export const PREMIUM_ACK_SWEEP_PATH = '/v1/billing/premium-ack/sweep';
export const PREMIUM_ACK_RECOVER_PATH = '/v1/billing/premium-ack/recover';

const JOB_ID = /^[a-f0-9]{64}$/;
const ERROR_CLASS = /^[A-Za-z][A-Za-z0-9]{0,39}$/;

export type AckTaskResult = 'scheduled' | 'duplicate' | 'unconfigured' | 'failed' | 'invalid';

export type PremiumAckTaskScheduler = {
  /** Wakes the sweep at `atMs`. Never throws. */
  wake(jobId: string, atMs: number): Promise<AckTaskResult>;
  /** Recovery task `n` (1 or 2) for one stalled job at `atMs`. Never throws. */
  recover(jobId: string, n: 1 | 2, atMs: number): Promise<AckTaskResult>;
};

export function isAckJobId(value: unknown): value is string {
  return typeof value === 'string' && JOB_ID.test(value);
}

export function premiumAckWakeTaskId(jobId: string, atMs: number): string {
  return `premium-ack-${jobId}-${Math.trunc(atMs)}`;
}

export function premiumAckRecoverTaskId(jobId: string, n: 1 | 2): string {
  return `premium-ack-recover-${jobId}-${n}`;
}

type TaskAuth = Pick<GoogleAuth, 'request'>;

type QueueTarget = {
  parent: string;
  target: string;
  audience: string;
  serviceAccount: string;
};

function queueTarget(config: AppConfig): QueueTarget | null {
  const project = config.firebaseProjectId;
  const queue = config.readingTaskQueue;
  const location = config.readingTaskLocation;
  const target = config.readingTaskTargetUrl;
  const audience = config.readingTaskAudience;
  const serviceAccount = config.readingTaskServiceAccount;
  if (!project || !queue || !location || !target || !audience || !serviceAccount) return null;
  return {
    parent: `projects/${project}/locations/${location}/queues/${queue}`,
    target,
    audience,
    serviceAccount,
  };
}

function routeUrl(target: string, path: string): string {
  const url = new URL(target);
  url.pathname = path;
  url.search = '';
  url.hash = '';
  return url.toString();
}

function failureCode(error: unknown): { status?: number; errorCode: string } {
  const status = (error as { response?: { status?: unknown } } | null)?.response?.status;
  if (typeof status === 'number' && Number.isInteger(status)) {
    return { status, errorCode: `task_http_${status}` };
  }
  const name = error instanceof Error ? error.name : '';
  return { errorCode: ERROR_CLASS.test(name) ? name : 'unknown' };
}

async function createTask(
  auth: TaskAuth,
  queue: QueueTarget,
  input: { taskId: string; path: string; body: Record<string, unknown>; atMs?: number },
): Promise<'scheduled' | 'duplicate'> {
  try {
    await auth.request({
      url: `https://cloudtasks.googleapis.com/v2/${queue.parent}/tasks`,
      method: 'POST',
      data: {
        task: {
          name: `${queue.parent}/tasks/${input.taskId}`,
          ...(input.atMs != null ? { scheduleTime: new Date(input.atMs).toISOString() } : {}),
          httpRequest: {
            httpMethod: 'POST',
            url: routeUrl(queue.target, input.path),
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from(JSON.stringify(input.body)).toString('base64'),
            oidcToken: { serviceAccountEmail: queue.serviceAccount, audience: queue.audience },
          },
        },
      },
    });
    return 'scheduled';
  } catch (error) {
    if (failureCode(error).status === 409) return 'duplicate';
    throw error;
  }
}

export function createPremiumAckTaskScheduler(
  config: AppConfig,
  log?: FastifyBaseLogger,
  auth?: TaskAuth,
): PremiumAckTaskScheduler {
  let client: TaskAuth | null = auth ?? null;
  let unconfiguredLogged = false;

  const fail = (operation: string, errorCode: string, status?: number) => {
    if (!log) return;
    logSafe(log, 'error', 'premium_ack_task_failed', {
      requestId: createRequestId(),
      operation,
      severity: 'ERROR',
      errorCode,
      ...(status != null ? { status } : {}),
      ackScheduleFailed: 1,
    });
  };

  const run = async (
    operation: string,
    input: { jobId: string; atMs: number; taskId: string; path: string; body: Record<string, unknown> },
  ): Promise<AckTaskResult> => {
    if (!isAckJobId(input.jobId) || !Number.isFinite(input.atMs) || input.atMs <= 0) {
      fail(operation, 'invalid_task_input');
      return 'invalid';
    }
    const queue = queueTarget(config);
    if (!queue) {
      if (!unconfiguredLogged) {
        unconfiguredLogged = true;
        fail(operation, 'ack_task_queue_unconfigured');
      }
      return 'unconfigured';
    }
    try {
      client ??= new GoogleAuth({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
      return await createTask(client, queue, {
        taskId: input.taskId,
        path: input.path,
        body: input.body,
        atMs: input.atMs,
      });
    } catch (error) {
      const { status, errorCode } = failureCode(error);
      fail(operation, errorCode, status);
      return 'failed';
    }
  };

  return {
    wake: (jobId, atMs) => run('premium_ack_wake_task', {
      jobId,
      atMs,
      taskId: premiumAckWakeTaskId(jobId, atMs),
      path: PREMIUM_ACK_SWEEP_PATH,
      // No token, no job id: the sweep finds every due job itself.
      body: { atMs: Math.trunc(atMs) },
    }),
    recover: (jobId, n, atMs) => run('premium_ack_recover_task', {
      jobId,
      atMs,
      taskId: premiumAckRecoverTaskId(jobId, n),
      path: PREMIUM_ACK_RECOVER_PATH,
      body: { jobId },
    }),
  };
}

/**
 * Immediate sweep wake (manual / legacy; settle uses the scheduler above).
 * Deterministic per-minute name, 409 = success. Missing configuration is a
 * no-op; the outbox document remains.
 */
export async function wakePremiumAckSweep(
  config: AppConfig,
  auth: TaskAuth = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  }),
  nowMs: number = Date.now(),
): Promise<boolean> {
  const queue = queueTarget(config);
  if (!queue) return false;
  try {
    await createTask(auth, queue, {
      taskId: `premium-ack-sweep-${Math.floor(nowMs / 60_000)}`,
      path: PREMIUM_ACK_SWEEP_PATH,
      body: {},
    });
    return true;
  } catch {
    return false;
  }
}
