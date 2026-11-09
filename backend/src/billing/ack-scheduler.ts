/** Delayed Cloud Task for one acknowledgement retry. 409 means the task exists. */

import { GoogleAuth } from 'google-auth-library';
import type { AppConfig } from '../config.js';

export type AckRetryInput = {
  id: string;
  attempt: number;
  atMs: number;
  key?: string;
};

export interface AckRetryScheduler {
  schedule(input: AckRetryInput): Promise<void>;
}

export class AckSchedulerUnconfigured extends Error {
  constructor() {
    super('ack_retry_scheduler_unconfigured');
    this.name = 'AckSchedulerUnconfigured';
  }
}

export class UnconfiguredAckRetryScheduler implements AckRetryScheduler {
  async schedule(): Promise<void> {
    throw new AckSchedulerUnconfigured();
  }
}

export function billingAckConfigured(config: AppConfig): boolean {
  return Boolean(
    config.firebaseProjectId &&
      config.billingAckQueue &&
      config.billingAckTargetUrl &&
      config.billingAckAudience &&
      config.billingAckServiceAccount,
  );
}

export class CloudTasksAckRetryScheduler implements AckRetryScheduler {
  private readonly auth: Pick<GoogleAuth, 'request'>;

  constructor(
    private readonly config: AppConfig,
    auth?: Pick<GoogleAuth, 'request'>,
  ) {
    this.auth = auth ?? new GoogleAuth({
      scopes: ['https://www.googleapis.com/auth/cloud-platform'],
    });
  }

  async schedule(input: AckRetryInput): Promise<void> {
    const config = this.config;
    if (!billingAckConfigured(config)) throw new AckSchedulerUnconfigured();
    const parent =
      `projects/${config.firebaseProjectId}/locations/${config.billingAckLocation}` +
      `/queues/${config.billingAckQueue}`;
    const suffix = input.key ? `-${input.key}` : '';
    try {
      await this.auth.request({
        url: `https://cloudtasks.googleapis.com/v2/${parent}/tasks`,
        method: 'POST',
        data: {
          task: {
            name: `${parent}/tasks/billing-ack-${input.id}-${input.attempt}${suffix}`,
            scheduleTime: new Date(input.atMs).toISOString(),
            httpRequest: {
              httpMethod: 'POST',
              url: config.billingAckTargetUrl,
              headers: { 'Content-Type': 'application/json' },
              body: Buffer.from(JSON.stringify({ id: input.id })).toString('base64'),
              oidcToken: {
                serviceAccountEmail: config.billingAckServiceAccount,
                audience: config.billingAckAudience,
              },
            },
          },
        },
      });
    } catch (error) {
      const status = (error as { response?: { status?: number } }).response?.status;
      if (status === 409) return;
      throw new AckSchedulerUnconfigured();
    }
  }
}

export function createAckRetryScheduler(config: AppConfig): AckRetryScheduler {
  return billingAckConfigured(config)
    ? new CloudTasksAckRetryScheduler(config)
    : new UnconfiguredAckRetryScheduler();
}
