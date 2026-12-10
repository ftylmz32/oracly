/**
 * FIX 26 — Play QA only: bind existing pending-consume and held-reconcile
 * workers to the same OIDC Cloud Task / Scheduler auth as premium-ack sweep.
 * No new worker architecture. Production `oracly-api` never registers these.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { FirestoreLike, FirestoreQueryStoreLike } from '../billing/entitlement-repository.js';
import type { AppConfig } from '../config.js';
import {
  ENERGY_PENDING_CONSUME_MAX_BATCH,
  firestoreEnergyPendingConsumeSource,
  runEnergyPendingConsumeBatch,
} from '../energy/energy-pending-consume-worker.js';
import type { EnergyPackService } from '../energy/energy-pack-service.js';
import {
  HELD_RECONCILE_MAX_BATCH,
  type HeldReconcileReport,
} from '../energy/orchestrator/held-reconcile-worker.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { verifyCloudTask } from './reading-worker-routes.js';

export const ENERGY_PENDING_CONSUME_PATH = '/v1/internal/energy/pending-consume';
export const HELD_RECONCILE_PATH = '/v1/internal/spend/held-reconcile';

/** Minimal surface of the existing held worker (avoids importing the orchestrator). */
export type QaHeldReconcileRunner = Readonly<{
  runBatch(input: { limit: number; afterDecisionId?: string | null }): Promise<HeldReconcileReport>;
}>;

export type QaSchedulerWorkerDeps = Readonly<{
  firestore: FirestoreLike | null;
  packs: Pick<EnergyPackService, 'retryPendingPlayConsume'> | null;
  heldWorker: QaHeldReconcileRunner | null;
}>;

function batchLimit(body: unknown, max: number): number {
  const raw = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as { limit?: unknown }).limit
    : undefined;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1 && raw <= max) return raw;
  return max;
}

function cursorField(body: unknown, field: 'afterDeliveryId' | 'afterDecisionId'): string | null {
  const raw = body !== null && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>)[field]
    : undefined;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export async function registerQaSchedulerWorkerRoutes(
  app: FastifyInstance,
  config: AppConfig,
  deps: QaSchedulerWorkerDeps,
  authorize: (request: FastifyRequest) => Promise<boolean> = verifyCloudTask(config),
): Promise<void> {
  const productionRecoveryAllowed =
    config.appEnv === 'production'
    && (process.env.K_SERVICE ?? '').trim() === 'oracly-api'
    && (config.firestoreDatabaseId === null || config.firestoreDatabaseId === '(default)');
  if (!config.playQaService && !config.iosReviewService && !productionRecoveryAllowed) return;

  app.post(ENERGY_PENDING_CONSUME_PATH, async (request, reply) => {
    const allowed = await authorize(request).catch(() => false);
    if (!allowed) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!deps.firestore || !deps.packs || !config.playPackageName) {
      return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    }
    try {
      const report = await runEnergyPendingConsumeBatch({
        source: firestoreEnergyPendingConsumeSource(
          deps.firestore as FirestoreQueryStoreLike,
          config.playPackageName,
        ),
        packs: deps.packs,
        playPackageName: config.playPackageName,
        limit: batchLimit(request.body, ENERGY_PENDING_CONSUME_MAX_BATCH),
        afterDeliveryId: cursorField(request.body, 'afterDeliveryId'),
      });
      return reply.code(200).send({ status: 'ok', ...report });
    } catch {
      return reply.code(500).send(errorEnvelope(ErrorCode.internalError));
    }
  });

  app.post(HELD_RECONCILE_PATH, async (request, reply) => {
    const allowed = await authorize(request).catch(() => false);
    if (!allowed) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!deps.heldWorker) {
      return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    }
    try {
      const report = await deps.heldWorker.runBatch({
        limit: batchLimit(request.body, HELD_RECONCILE_MAX_BATCH),
        afterDecisionId: cursorField(request.body, 'afterDecisionId'),
      });
      return reply.code(200).send({ status: 'ok', ...report });
    } catch {
      return reply.code(500).send(errorEnvelope(ErrorCode.internalError));
    }
  });
}
