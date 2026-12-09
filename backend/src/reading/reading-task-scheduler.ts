import { GoogleAuth } from 'google-auth-library';
import type { AppConfig } from '../config.js';
import { iosReleaseWorkerProblem } from './ios-release-worker.js';

export type ReadingTaskTrigger = 'ready' | 'accelerated' | 'retry' | 'reconcile';
export type ReadingWorkerRoute = 'legacy' | 'coffee-v3';

export interface ReadingTaskScheduler {
  schedule(input: {
    operationId: string;
    atMs: number;
    trigger: ReadingTaskTrigger;
    route?: ReadingWorkerRoute;
  }): Promise<void>;
}

export class ReadingTaskUnavailable extends Error {
  constructor() {
    super('reading_task_unavailable');
    this.name = 'ReadingTaskUnavailable';
  }
}

export class NoopReadingTaskScheduler implements ReadingTaskScheduler {
  async schedule(): Promise<void> {
    throw new ReadingTaskUnavailable();
  }
}

/**
 * True when a fortune credit (purchased or store-review) is bound to the
 * operation in the server ledger. THROWS when the ledger cannot be read.
 */
export type PaidOperationLookup = (operationId: string) => Promise<boolean>;

export class CloudTasksReadingTaskScheduler implements ReadingTaskScheduler {
  private readonly auth: Pick<GoogleAuth, 'request'>;

  constructor(
    private readonly config: AppConfig,
    auth?: Pick<GoogleAuth, 'request'>,
    private readonly paidOperation?: PaidOperationLookup,
  ) {
    this.auth = auth ?? new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
  }

  async schedule(input: {
    operationId: string;
    atMs: number;
    trigger: ReadingTaskTrigger;
    route?: ReadingWorkerRoute;
  }): Promise<void> {
    const project = this.config.firebaseProjectId;
    const queue = this.config.readingTaskQueue;
    const location = this.config.readingTaskLocation;
    // Free Coffee V3 runs on the pinned revision (READING_TASK_PINNED_*),
    // whose worker predates the fortune-credit ledger and can never settle a
    // credit. A PAID V3 operation therefore runs on this release's own worker
    // (same V3 pipeline, prompts and model pins), which consumes the credit on
    // delivery and refunds it on failure. Ledger unreadable → fail closed: no
    // task, so a paid reading can never run where its credit is not settled.
    let paid = false;
    if (input.route === 'coffee-v3' && this.paidOperation) {
      try {
        paid = await this.paidOperation(input.operationId);
      } catch {
        throw new ReadingTaskUnavailable();
      }
    }
    // E-07: a reconcile task ALWAYS targets this release; the pinned revision
    // predates the ledger and cannot reconcile.
    const reconcile = input.trigger === 'reconcile';
    const pinned =
      !reconcile &&
      input.route === 'coffee-v3' &&
      !paid &&
      !this.config.iosReleaseWorker &&
      !this.config.coffeeSpendOrchestratorEnabled;
    const iosProblem = iosReleaseWorkerProblem({
      enabled: this.config.iosReleaseWorker,
      targetUrl: this.config.readingTaskTargetUrl,
      audience: this.config.readingTaskAudience,
      pinnedTargetUrl: this.config.readingTaskPinnedTargetUrl,
      pinnedAudience: this.config.readingTaskPinnedAudience,
      queue: this.config.readingTaskQueue,
      serviceAccount: this.config.readingTaskServiceAccount,
    });
    if (iosProblem) throw new ReadingTaskUnavailable();
    const target = pinned ? this.config.readingTaskPinnedTargetUrl : this.config.readingTaskTargetUrl;
    const audience = pinned ? this.config.readingTaskPinnedAudience : this.config.readingTaskAudience;
    const serviceAccount = this.config.readingTaskServiceAccount;
    if (!project || !queue || !target || !audience || !serviceAccount) {
      throw new ReadingTaskUnavailable();
    }
    if (pinned && target === this.config.readingTaskTargetUrl) {
      throw new ReadingTaskUnavailable();
    }
    const parent = `projects/${project}/locations/${location}/queues/${queue}`;
    const safeTrigger = input.trigger === 'retry' || reconcile ? `${input.trigger}-${input.atMs}` : input.trigger;
    const name = `${parent}/tasks/reading-${input.operationId}-${safeTrigger}`;
    try {
      await this.auth.request({
        url: `https://cloudtasks.googleapis.com/v2/${parent}/tasks`,
        method: 'POST',
        data: {
          task: {
            name,
            scheduleTime: new Date(input.atMs).toISOString(),
            httpRequest: {
              httpMethod: 'POST',
              url: target,
              headers: { 'Content-Type': 'application/json' },
              body: Buffer.from(JSON.stringify(reconcile
                ? { operationId: input.operationId, intent: 'reconcile' }
                : { operationId: input.operationId })).toString('base64'),
              oidcToken: {
                serviceAccountEmail: serviceAccount,
                audience,
              },
            },
          },
        },
      });
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 409) return;
      throw new ReadingTaskUnavailable();
    }
  }
}

export function createReadingTaskScheduler(
  config: AppConfig,
  paidOperation?: PaidOperationLookup,
): ReadingTaskScheduler {
  if (
    config.firebaseProjectId &&
    config.readingTaskQueue &&
    config.readingTaskTargetUrl &&
    config.readingTaskAudience &&
    config.readingTaskServiceAccount
  ) {
    return new CloudTasksReadingTaskScheduler(config, undefined, paidOperation);
  }
  return new NoopReadingTaskScheduler();
}
