/**
 * Recovers one held fortune credit from records already stored.
 * It never calls a model and never treats a timeout as a refund.
 */
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../config.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import { ErrorCode, errorEnvelope, successEnvelope } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import type { ReadingOperationRepository } from '../reading/operation-repository.js';
import type { ReadingResultRepository } from '../reading/reading-result-repository.js';
import type { ProviderStageRepository } from '../reading/provider-stage-repository.js';
import type { HeldRecoveryEvidence } from '../reading/held-credit-recovery.js';
import type { OwnerReconcileSweep } from '../billing/fortune-reconcile-sweep.js';
import type { ReconcileOutcome } from '../reading/reading-credit-ledger.js';
import type { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';

const OPERATION_ID = /^[a-f0-9]{32}$/;

const MESSAGES = {
  disabled: 'Fal hakkı kurtarma kapalı.',
  consumed: 'Tamamlanan yorum hakkı bir kez kullanır.',
  refunded: 'Kalıcı hata doğrulandı. Hak yeniden kullanılabilir.',
  revoked: 'Mağaza bu satın almayı geri aldı. Hak iade edilmez.',
  still_unknown: 'Sonuç belirsiz. Hak bekliyor ve iade edilmiş sayılmaz. Aynı kurtarma yeniden denenebilir.',
  not_found: 'Bu işleme ait hak bulunamadı.',
  unavailable: 'Fal hakkı şu an doğrulanamıyor.',
} as const;

export async function registerFortunePackRecoveryRoute(
  app: FastifyInstance,
  config: AppConfig,
  options: {
    ledger?: FirestoreReadingCreditLedger | null;
    operations?: ReadingOperationRepository;
    results?: ReadingResultRepository;
    stages?: ProviderStageRepository;
    reconcile?: OwnerReconcileSweep | null;
  } = {},
): Promise<void> {
  const authHook = config.authRequired ? requireAuth(createAuthenticationService(config)) : null;
  app.post(
    '/v1/billing/fortune-packs/recover',
    { preHandler: authHook ? [authHook] : [] },
    async (request, reply) => {
      const identityKey = request.identityKey?.trim() ?? '';
      if (authHook && !identityKey) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      if (!config.paidReadingCreditsRequired) {
        return reply.code(200).send(successEnvelope(body('disabled')));
      }
      const operationId = operationIdFrom(request.body);
      if (!operationId || !options.ledger) {
        return reply.code(200).send(successEnvelope(body('unavailable')));
      }
      if (!options.reconcile) return reply.code(200).send(successEnvelope(body('unavailable')));
      // E-07 F4 — the recovery budget is checked before any read.
      if (!(await options.reconcile.admitRecover(identityKey))) {
        return reply.code(200).send(successEnvelope(body('unavailable')));
      }
      const evidence = await loadEvidence(identityKey, operationId, options);
      if (evidence === 'foreign') return reply.code(200).send(successEnvelope(body('not_found')));
      try {
        // E-07 (D-32) — one transaction from stored records: a matching result
        // is consumed and delivered; without one, once due, the operation is
        // fenced and refunded. Below the threshold nothing is written.
        const settled = await options.reconcile.reconcile(identityKey, operationId);
        return reply.code(200).send(successEnvelope(body(recoveryDisposition(settled.disposition))));
      } catch {
        return reply.code(200).send(successEnvelope(body('not_found')));
      }
    },
  );
}

function recoveryDisposition(disposition: ReconcileOutcome['disposition']): keyof typeof MESSAGES {
  if (disposition === 'consumed' || disposition === 'refunded' || disposition === 'revoked') return disposition;
  if (disposition === 'not_due' || disposition === 'still_unknown') return 'still_unknown';
  return 'not_found';
}

function body(disposition: keyof typeof MESSAGES) {
  return { disposition, message: MESSAGES[disposition] };
}

function operationIdFrom(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const operationId = (value as { operationId?: unknown }).operationId;
  return typeof operationId === 'string' && OPERATION_ID.test(operationId.trim()) ? operationId.trim() : null;
}

async function loadEvidence(
  ownerUserId: string,
  operationId: string,
  options: {
    operations?: ReadingOperationRepository;
    results?: ReadingResultRepository;
    stages?: ProviderStageRepository;
  },
): Promise<HeldRecoveryEvidence | 'foreign'> {
  const operation = await options.operations?.getById(operationId) ?? null;
  if (operation && operation.ownerUserId !== ownerUserId) return 'foreign';
  const result = await options.results?.get(operationId) ?? null;
  if (result && result.ownerUserId !== ownerUserId) return 'foreign';
  const stage = await options.stages?.get(operationId);
  const providerState = stage?.state;
  return {
    operationStatus: !operation ? 'missing' : operation.status === 'ready' || operation.status === 'failed' ? operation.status : 'open',
    hasResult: Boolean(result),
    providerState: providerState === 'persisted' ||
      providerState === 'provider_completed' ||
      providerState === 'rejected_terminal' ||
      providerState === 'provider_outcome_unknown' ||
      providerState === 'in_flight' ||
      providerState === 'rejected_retryable' ||
      providerState === 'not_started'
      ? providerState
      : 'missing',
  };
}
