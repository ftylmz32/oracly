/**
 * Authenticated reading-operation foundation.
 * Create once, recover status. No AI, no gem debit, no acceleration.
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
import { systemClock, type ServerClock } from '../reading/clock.js';
import { toEpochMs } from '../reading/clock.js';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  isExecutionMode,
  isCoffeeCaptureContract,
  isCoffeeInputContract,
  isReadingType,
  isReadingLanguage,
  parseSourceRequestId,
  toPublicStatus,
  type ExecutionMode,
  type CoffeeCaptureContract,
  type CoffeeInputContract,
} from '../reading/operation-model.js';
import {
  createReadingOperationRepository,
  type ReadingOperationRepository,
} from '../reading/operation-repository.js';
import {
  ReadingOperationError,
  ReadingOperationService,
} from '../reading/operation-service.js';
import { provisionalWaitPolicy, type WaitPolicy } from '../reading/wait-policy.js';
import type { ReadingFlow } from '../reading/reading-flow.js';
import { sanitizeCoffeeIntention } from '../reading/coffee-intention.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { openCommerceCreate } from '../reading/reading-commerce-gate.js';

const FORBIDDEN_BODY_KEYS = [
  'readyAt',
  'createdAt',
  'status',
  'resultId',
  'ownerUserId',
  'userId',
  'user_id',
  'sub',
  'acceleratedAt',
  'gemDebitId',
  'failureCode',
  'serverNow',
  'remainingMs',
  'clientNow',
  'elapsedMs',
  'price',
  'priceMinor',
  'amount',
  'currency',
  'grants',
  'cost',
  // D-221 K9 — server-only payment requirement; a client can never set it.
  'spendRequired',
] as const;

export type ReadingOperationRouteOptions = {
  appCheck?: AppCheckVerifier;
  repository?: ReadingOperationRepository;
  service?: ReadingOperationService;
  clock?: ServerClock;
  policy?: WaitPolicy;
  flow?: ReadingFlow;
  commerceStore?: FirestoreLike | null;
};

export async function registerReadingOperationRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: ReadingOperationRouteOptions = {},
): Promise<void> {
  const auth = requireAuth(createAuthenticationService(config));
  const appCheck = requireAppCheck(
    options.appCheck ?? createAppCheckVerifier(config),
  );
  const service =
    options.service ??
    new ReadingOperationService(
      options.repository ?? createReadingOperationRepository(config),
      options.clock ?? systemClock(),
      options.policy ?? provisionalWaitPolicy(),
    );

  app.post(
    '/v1/reading-operations',
    { preHandler: [auth, appCheck] },
    async (request, reply) => {
      if (await refuseWithoutThirdPartyConsent(request, reply)) return;
      const owner = request.identityKey;
      if (!owner) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      const parsed = parseCreateBody(request.body, config.coffeeV3CreationEnabled);
      if (!parsed.ok) {
        return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      }
      // D-223 K8 — coffee spend flag on: only a Coffee V3 (three-photo) create
      // is accepted for coffee. Refused BEFORE any write (no commerce gate, no
      // operation, no reservation).
      if (
        config.coffeeSpendOrchestratorEnabled === true &&
        parsed.readingType === 'coffee' &&
        parsed.coffeeCaptureContract !== COFFEE_V3_CAPTURE_CONTRACT
      ) {
        return reply.code(409).send(errorEnvelope(ErrorCode.coffeeV3Required));
      }
      try {
        // When the coffee spend orchestrator is enabled, coffee creates go
        // through service.create() (first_free -> weekly_free -> protected ->
        // energy) rather than the legacy reading-commerce entitlement gate.
        const useSpendOrchestrator =
          config.coffeeSpendOrchestratorEnabled === true &&
          parsed.readingType === 'coffee';
        const commerce = useSpendOrchestrator
          ? ({ kind: 'skip' } as const)
          : await openCommerceCreate({
              config,
              store: options.commerceStore ?? null,
              service,
              ownerUserId: owner,
              nowMs: toEpochMs(serviceClock(options)),
              body: parsed,
            });
        if (commerce.kind === 'error') {
          return reply.code(commerce.httpStatus).send(errorEnvelope(commerce.code));
        }
        const record = commerce.kind === 'record'
          ? commerce.record
          : await service.create({
            ownerUserId: owner,
            readingType: parsed.readingType,
            sourceRequestId: parsed.sourceRequestId,
            language: parsed.language,
            executionMode: parsed.executionMode,
            coffeeIntention: parsed.coffeeIntention,
            coffeeInputContract: parsed.coffeeInputContract,
            coffeeCaptureContract: parsed.coffeeCaptureContract,
          });
        await options.flow?.remember(record);
        logSafe(request.log, 'info', 'reading_operation_created', {
          requestId: request.requestId,
          operation: 'reading_operation',
          identityPresent: true,
          status: 200,
        });
        return reply.code(200).send(
          successEnvelope(toPublicStatus(record, toEpochMs(serviceClock(options)))),
        );
      } catch (error) {
        return sendServiceError(reply, error);
      }
    },
  );

  app.get(
    '/v1/reading-operations/:operationId',
    { preHandler: [auth, appCheck] },
    async (request, reply) => {
      const owner = request.identityKey;
      if (!owner) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      const operationId = (request.params as { operationId?: unknown }).operationId;
      if (typeof operationId !== 'string') {
        return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      }
      try {
        const record = await service.get(owner, operationId);
        return reply.code(200).send(
          successEnvelope(toPublicStatus(record, toEpochMs(serviceClock(options)))),
        );
      } catch (error) {
        return sendServiceError(reply, error);
      }
    },
  );
}

function serviceClock(options: ReadingOperationRouteOptions): Date {
  return (options.clock ?? systemClock()).now();
}

function parseCreateBody(body: unknown, coffeeV3CreationEnabled: boolean):
  | {
      ok: true;
      readingType: 'coffee' | 'palm' | 'soulmate';
      sourceRequestId: string;
      language: 'tr' | 'en' | 'ru';
      executionMode?: ExecutionMode;
      coffeeIntention?: string;
      coffeeInputContract?: CoffeeInputContract;
      coffeeCaptureContract?: CoffeeCaptureContract;
    }
  | { ok: false } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false };
  }
  const record = body as Record<string, unknown>;
  for (const key of FORBIDDEN_BODY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(record, key)) {
      return { ok: false };
    }
  }
  if (!isReadingType(record.readingType)) return { ok: false };
  const hasIntention = Object.prototype.hasOwnProperty.call(record, 'intention');
  const hasCoffeeContract = Object.prototype.hasOwnProperty.call(record, 'coffeeInputContract');
  const coffeeInputContract = isCoffeeInputContract(record.coffeeInputContract)
    ? record.coffeeInputContract
    : undefined;
  if (hasCoffeeContract && (record.readingType !== 'coffee' || !coffeeInputContract)) return { ok: false };
  if (record.readingType !== 'coffee' && hasIntention) {
    return { ok: false };
  }
  if (record.readingType === 'coffee' && hasIntention !== hasCoffeeContract) return { ok: false };
  const coffeeIntention = coffeeInputContract ? sanitizeCoffeeIntention(record.intention) : undefined;
  if (coffeeInputContract && !coffeeIntention) return { ok: false };
  // Backward compatibility for already-released clients predating R4.
  // New R4 clients always submit a validated locale.
  const language = record.language == null ? 'tr' : record.language;
  if (!isReadingLanguage(language)) return { ok: false };
  const sourceRequestId = parseSourceRequestId(record.sourceRequestId);
  if (!sourceRequestId) return { ok: false };
  // SMD1 — additive and optional, Soulmate-only. A pre-SMD1 client never
  // sends this key, so `executionMode` resolves to undefined -> legacy,
  // exactly as today. Coffee/Palm are already durable via their own
  // staged-image trigger and never need this flag.
  if (record.executionMode != null) {
    if (record.readingType !== 'soulmate' || !isExecutionMode(record.executionMode)) {
      return { ok: false };
    }
  }
  // LIS2 — three-view V3 creation (two cup views + saucer; the retired
  // 'four_view_v3' is never creatable): present only with the server flag on, for
  // Turkish (explicitly declared; the frozen writer is Turkish-only) and the
  // trusted intention contract. Anything else carrying the key is refused,
  // never ignored. The flag gates NEW creation only.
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
    executionMode: isExecutionMode(record.executionMode) ? record.executionMode : undefined,
    coffeeIntention: coffeeIntention ?? undefined,
    coffeeInputContract,
    ...(coffeeCaptureContract ? { coffeeCaptureContract } : {}),
  };
}

function sendServiceError(reply: FastifyReply, error: unknown) {
  if (error instanceof ReadingOperationError) {
    if (error.code === 'credit_required') {
      return reply.code(403).send(errorEnvelope(ErrorCode.readingEntitlementRequired));
    }
    if (error.code === 'conflict') {
      return reply.code(409).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    if (error.code === 'not_found' || error.code === 'forbidden') {
      return reply.code(404).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    if (error.code === 'unavailable') {
      return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    }
    if (error.code === 'rate_limited') {
      return reply.code(429).send(errorEnvelope(ErrorCode.rateLimited));
    }
    return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
  }
  return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
}
