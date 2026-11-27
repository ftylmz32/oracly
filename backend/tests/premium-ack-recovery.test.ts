import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { MemoryPlayAckOutbox, recoverPremiumAckIfOwned } from '../src/billing/premium-play-ack.js';
import { wakePremiumAckSweep } from '../src/billing/premium-ack-wake.js';
import { registerPremiumAckSweepRoute } from '../src/routes/premium-ack-sweep.js';
import { handlePlayNotification } from '../src/billing/fortune-pack-notifications.js';
import type { FortuneNotificationDeps } from '../src/billing/fortune-pack-notifications.js';

const config = {
  firebaseProjectId: 'demo-oracly',
  readingTaskQueue: 'readings',
  readingTaskLocation: 'europe-west1',
  readingTaskTargetUrl: 'https://oracly.example/v1/reading-worker',
  readingTaskAudience: 'https://oracly.example',
  readingTaskServiceAccount: 'tasks@example.iam.gserviceaccount.com',
} as AppConfig;

describe('premium acknowledge recovery', () => {
  it('does not wake a sweep when the task queue is not configured', async () => {
    const called = vi.fn();
    const woke = await wakePremiumAckSweep(
      { ...config, readingTaskQueue: null } as AppConfig,
      { request: called },
    );
    expect(woke).toBe(false);
    expect(called).not.toHaveBeenCalled();
  });

  it('asks the existing reading queue to call the sweep endpoint', async () => {
    const request = vi.fn(async () => ({ data: {} }));
    expect(await wakePremiumAckSweep(config, { request })).toBe(true);
    const body = request.mock.calls[0]?.[0] as { data: { task: { httpRequest: { url: string } } } };
    expect(body.data.task.httpRequest.url).toBe('https://oracly.example/v1/billing/premium-ack/sweep');
  });

  it('rejects an unauthenticated sweep', async () => {
    const app = Fastify();
    await registerPremiumAckSweepRoute(app, config, {
      outbox: new MemoryPlayAckOutbox(),
      reverify: async () => ({ status: 'active', acknowledgementPending: true }),
    }, async () => false);
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep' });
    expect(response.statusCode).toBe(401);
    await app.close();
  });

  it('does not sweep a notification token that has no entitlement owner', async () => {
    const sweep = vi.fn(async () => undefined);
    const result = await recoverPremiumAckIfOwned({
      purchaseToken: 'unowned-token',
      peekOwner: async () => null,
      sweep,
    });
    expect(result).toBe('unowned');
    expect(sweep).not.toHaveBeenCalled();
  });

  it('treats a premium product notice as an acknowledge wake, not a credit grant', async () => {
    const seen: string[] = [];
    const deps = {
      enabled: true,
      ledger: null,
      verifier: { verify: async () => ({ status: 'purchased' }) },
      playPackageName: 'app.oracly',
      appleBundleId: null,
      appleEnvironment: null,
      premiumProductIds: new Set(['app.oracly.premium.monthly']),
      fortuneProductIds: new Set<string>(),
      authorizePlayPush: async () => true,
      verifyAppleNotification: async () => ({ ok: false as const, reason: 'signature_invalid' as const }),
      onPremiumPurchase: async (token: string) => {
        seen.push(token);
      },
    } as FortuneNotificationDeps;
    const data = Buffer.from(JSON.stringify({
      packageName: 'app.oracly',
      eventTimeMillis: '1',
      oneTimeProductNotification: {
        version: '1.0',
        notificationType: 1,
        purchaseToken: 'unowned-token',
        sku: 'app.oracly.premium.monthly',
      },
    })).toString('base64');
    const reply = await handlePlayNotification(deps, 'Bearer t', {
      message: { messageId: 'm1', data },
    });
    expect(reply.body).toMatchObject({ status: 'ignored' });
    expect(seen).toEqual(['unowned-token']);
  });
});
