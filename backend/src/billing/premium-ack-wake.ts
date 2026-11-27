/**
 * Wakes the existing reading Cloud Tasks queue so a committed acknowledge
 * job is processed after this process exits. No new queue is created.
 * Missing queue configuration is a no-op; the outbox document remains.
 */
import { GoogleAuth } from 'google-auth-library';
import type { AppConfig } from '../config.js';

export async function wakePremiumAckSweep(
  config: AppConfig,
  auth: Pick<GoogleAuth, 'request'> = new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  }),
): Promise<boolean> {
  const project = config.firebaseProjectId;
  const queue = config.readingTaskQueue;
  const location = config.readingTaskLocation;
  const target = config.readingTaskTargetUrl;
  const audience = config.readingTaskAudience;
  const serviceAccount = config.readingTaskServiceAccount;
  if (!project || !queue || !target || !audience || !serviceAccount) return false;
  const sweep = new URL(target);
  sweep.pathname = '/v1/billing/premium-ack/sweep';
  sweep.search = '';
  const parent = `projects/${project}/locations/${location}/queues/${queue}`;
  const name = `${parent}/tasks/premium-ack-${Date.now()}`;
  try {
    await auth.request({
      url: `https://cloudtasks.googleapis.com/v2/${parent}/tasks`,
      method: 'POST',
      data: {
        task: {
          name,
          httpRequest: {
            httpMethod: 'POST',
            url: sweep.toString(),
            headers: { 'Content-Type': 'application/json' },
            body: Buffer.from('{}').toString('base64'),
            oidcToken: { serviceAccountEmail: serviceAccount, audience },
          },
        },
      },
    });
    return true;
  } catch (error) {
    const status = (error as { response?: { status?: number } }).response?.status;
    return status === 409;
  }
}
