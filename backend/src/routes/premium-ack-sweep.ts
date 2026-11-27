/** Authenticated sweep. The outbox is the durable record. No public access. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { logSafe } from '../logging.js';
import { verifyCloudTask } from './reading-worker-routes.js';
import { runPremiumAckSweep } from '../billing/premium-play-ack.js';
import type { PremiumAckOutbox } from '../billing/premium-play-ack.js';
import type { BillingVerifyRequest, BillingVerifyResult, PlayAcknowledgeResult } from '../billing/types.js';

export async function registerPremiumAckSweepRoute(
  app: FastifyInstance,
  config: AppConfig,
  deps: {
    outbox: PremiumAckOutbox;
    reverify: (job: { productId: string; purchaseToken: string }) => Promise<BillingVerifyResult>;
    acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
  },
  authorize: (request: FastifyRequest) => Promise<boolean> = verifyCloudTask(config),
): Promise<void> {
  app.post('/v1/billing/premium-ack/sweep', async (request, reply) => {
    const allowed = await authorize(request).catch(() => false);
    if (!allowed) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    const tally = await runPremiumAckSweep({
      outbox: deps.outbox,
      nowMs: Date.now(),
      reverify: (job) => deps.reverify(job),
      acknowledge: deps.acknowledge,
    });
    logSafe(request.log, 'info', 'premium_ack_sweep', {
      requestId: request.requestId || String(request.id),
      operation: 'premium_ack_sweep',
      status: 200,
      ackDone: tally.done,
      ackClosed: tally.closed,
      ackPending: tally.pending,
      ackAttention: tally.attention,
    });
    return reply.code(200).send({ status: 'ok', ...tally });
  });
}
