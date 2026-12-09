/**
 * Paid coffee and palm creation.
 * Credit reservation happens here, before any provider call.
 * The free `/v1/reading-operations` and `/v1/ai/complete` routes are not
 * called and are not closed by this route.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { AppCheckVerifier } from '../auth/app-check.js';
import { createAppCheckVerifier } from '../auth/app-check.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope, successEnvelope } from '../errors.js';
import { refuseWithoutThirdPartyConsent } from '../privacy/third-party-consent.js';
import { logSafe } from '../logging.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import { systemClock, toEpochMs, type ServerClock } from '../reading/clock.js';
import { sanitizeCoffeeIntention } from '../reading/coffee-intention.js';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  isCoffeeCaptureContract,
  isCoffeeInputContract,
  isReadingLanguage,
  parseSourceRequestId,
  toPublicStatus,
  type CoffeeCaptureContract,
  type CoffeeInputContract,
} from '../reading/operation-model.js';
import type { ReadingOperationRepository } from '../reading/operation-repository.js';
import { ReadingOperationError, ReadingOperationService } from '../reading/operation-service.js';
import type { ReadingCreditGate } from '../reading/reading-credit-gate.js';
import type { ReadingFlow } from '../reading/reading-flow.js';
import { provisionalWaitPolicy, type WaitPolicy } from '../reading/wait-policy.js';
import { resolvePaidReconcileMs } from '../reading/reading-credit-fence.js';
import type { ReadingTaskScheduler } from '../reading/reading-task-scheduler.js';

/**
 * D-223 — the only surface of the store-review credit service this route uses
 * (structural, same shape as routes/fortune-pack-access.ts; the review
 * implementation is bound by the server composition).
 */
type ReviewFortuneIssue = 'not_reviewer' | 'has_credit' | 'issued' | 'daily_limit' | 'unavailable';
interface ReviewFortuneCreditsPort {
  readonly ensureCredit: (identityKey: string) => Promise<ReviewFortuneIssue>;
}

const REJECTED_KEYS = [
  'fortuneAccess',
  'operationId',
  'appVersion',
  'featureFlag',
  'readyAt',
  'status',
  'ownerUserId',
  // D-221 K9 — server-only payment requirement; a client can never set it.
  'spendRequired',
] as const;

export async function registerPaidReadingOperationRoute(
  app: FastifyInstance,
  config: AppConfig,
  options: {
    appCheck?: AppCheckVerifier;
    repository?: ReadingOperationRepository;
    clock?: ServerClock;
    policy?: WaitPolicy;
    flow?: ReadingFlow;
    paidReadingLedger?: ReadingCreditGate | null;
    /** Store reviewers only: one review credit when they hold none. */
    reviewCredits?: ReviewFortuneCreditsPort | null;
    /** E-07 — plans the delayed reconcile task (existing reading queue). */
    scheduler?: ReadingTaskScheduler;
    /** Clamped to the floor (resolvePaidReconcileMs). */
    reconcileAfterMs?: number;
  } = {},
): Promise<void> {
  const auth = requireAuth(createAuthenticationService(config));
  const appCheck = requireAppCheck(options.appCheck ?? createAppCheckVerifier(config));
  const credits = config.paidReadingCreditsRequired && options.paidReadingLedger?.mode === 'enforced'
    ? options.paidReadingLedger
    : null;
  const service = credits && options.repository
    ? new ReadingOperationService(
        options.repository,
        options.clock ?? systemClock(),
        options.policy ?? provisionalWaitPolicy(),
        undefined,
        credits,
      )
    : null;

  app.post(
    '/v1/reading-operations/paid',
    { preHandler: [auth, appCheck] },
    async (request, reply) => {
      if (await refuseWithoutThirdPartyConsent(request, reply)) return;
      const owner = request.identityKey;
      if (!owner) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      const parsed = parsePaidBody(request.body, config.coffeeV3CreationEnabled);
      if (!parsed.ok) return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      // D-223 K10 — coffee spend flag on: coffee is paid through the standard
      // create (orchestrator spend), never here. Refused BEFORE any write
      // (no review credit, no reservation, no operation).
      if (config.coffeeSpendOrchestratorEnabled === true && parsed.readingType === 'coffee') {
        return reply.code(409).send(errorEnvelope(ErrorCode.useStandardCreate));
      }
      if (!service) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
      // Paid Coffee V3 (three photos) is allowed: the task scheduler sends an
      // operation with a bound credit to this release's worker, which settles
      // the credit, instead of the pinned free-V3 revision, which cannot.
      // A store reviewer with no credit gets one review credit first; the
      // reservation below is then the same as for a purchased credit.
      // Storage trouble here fails closed: no reservation, so an ended review
      // access can never spend a leftover review credit.
      if ((await options.reviewCredits?.ensureCredit(owner)) === 'unavailable') {
        return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
      }
      try {
        const record = await service.create({
          ownerUserId: owner,
          readingType: parsed.readingType,
          sourceRequestId: parsed.sourceRequestId,
          language: parsed.language,
          coffeeIntention: parsed.coffeeIntention,
          coffeeInputContract: parsed.coffeeInputContract,
          coffeeCaptureContract: parsed.coffeeCaptureContract,
          idempotencyScope: 'paid',
          // The reservation inside create() is the payment: a paid reading is
          // eligible at once, so there is no wait and nothing to accelerate.
          // create() throws (no operation) when no credit can be reserved.
          instant: true,
        });
        await options.flow?.remember(record);
        // E-07 — durable reconciliation: one delayed task per paid operation
        // (deterministic name from the server createdAtMs, so a replayed create
        // does not add tasks). A scheduling failure is not fatal: the owner's
        // access / recovery request reconciles the same way.
        if (options.scheduler && (record.status === 'waiting' || record.status === 'processing')) {
          await options.scheduler.schedule({
            operationId: record.operationId,
            atMs: record.createdAtMs + resolvePaidReconcileMs(options.reconcileAfterMs),
            trigger: 'reconcile',
          }).catch(() => {
            // Structured event for alerting (operationId only).
            request.log.error({ event: 'paid_reconcile_schedule_failed', operationId: record.operationId });
          });
        }
        logSafe(request.log, 'info', 'paid_reading_operation_created', {
          requestId: request.requestId,
          operation: 'paid_reading_operation',
          identityPresent: true,
          status: 200,
        });
        return reply.code(200).send(
          successEnvelope(toPublicStatus(record, toEpochMs((options.clock ?? systemClock()).now()))),
        );
      } catch (error) {
        return sendPaidError(reply, error);
      }
    },
  );
}

function parsePaidBody(body: unknown, coffeeV3CreationEnabled: boolean):
  | {
      ok: true;
      readingType: 'coffee' | 'palm';
      sourceRequestId: string;
      language: 'tr' | 'en' | 'ru';
      coffeeIntention?: string;
      coffeeInputContract?: CoffeeInputContract;
      coffeeCaptureContract?: CoffeeCaptureContract;
    }
  | { ok: false } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false };
  const record = body as Record<string, unknown>;
  for (const key of REJECTED_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) return { ok: false };
  }
  if (record.readingType !== 'coffee' && record.readingType !== 'palm') return { ok: false };
  const sourceRequestId = parseSourceRequestId(record.sourceRequestId);
  if (!sourceRequestId) return { ok: false };
  const language = record.language == null ? 'tr' : record.language;
  if (!isReadingLanguage(language)) return { ok: false };
  const hasIntention = Object.prototype.hasOwnProperty.call(record, 'intention');
  const hasContract = Object.prototype.hasOwnProperty.call(record, 'coffeeInputContract');
  if (record.readingType === 'palm' && (hasIntention || hasContract)) return { ok: false };
  if (record.readingType === 'coffee' && hasIntention !== hasContract) return { ok: false };
  const coffeeInputContract = isCoffeeInputContract(record.coffeeInputContract)
    ? record.coffeeInputContract
    : undefined;
  if (hasContract && !coffeeInputContract) return { ok: false };
  const coffeeIntention = coffeeInputContract ? sanitizeCoffeeIntention(record.intention) : undefined;
  if (coffeeInputContract && !coffeeIntention) return { ok: false };
  let coffeeCaptureContract: CoffeeCaptureContract | undefined;
  if (Object.prototype.hasOwnProperty.call(record, 'coffeeCaptureContract')) {
    if (
      !coffeeV3CreationEnabled ||
      !isCoffeeCaptureContract(record.coffeeCaptureContract) ||
      record.coffeeCaptureContract !== COFFEE_V3_CAPTURE_CONTRACT ||
      record.readingType !== 'coffee' ||
      record.language !== 'tr' ||
      coffeeInputContract !== 'trusted_intention_v1' ||
      !coffeeIntention
    ) {
      return { ok: false };
    }
    coffeeCaptureContract = record.coffeeCaptureContract;
  }
  return {
    ok: true,
    readingType: record.readingType,
    sourceRequestId,
    language,
    coffeeIntention: coffeeIntention ?? undefined,
    coffeeInputContract,
    coffeeCaptureContract,
  };
}

function sendPaidError(reply: FastifyReply, error: unknown) {
  if (error instanceof ReadingOperationError && error.code === 'credit_required') {
    return reply.code(402).send(errorEnvelope(ErrorCode.readingCreditRequired));
  }
  return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
}
