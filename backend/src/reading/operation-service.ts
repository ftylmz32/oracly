/**
 * Authoritative reading-operation lifecycle.
 * Create and status are public. Result attachment and failure are internal.
 * No gem debit and no AI execution happen here.
 */
import { randomBytes } from 'node:crypto';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';
import {
  isFailureCode,
  isOperationId,
  parseResultId,
  type ExecutionMode,
  type CoffeeInputContract,
  COFFEE_V3_CAPTURE_CONTRACT,
  type CoffeeCaptureContract,
  type FailureCode,
  type ReadingOperationRecord, type ReadingLanguage,
  type ReadingType,
  SCHEMA_VERSION,
} from './operation-model.js';
import {
  idempotencyKeyFor,
  ReadingStorageUnavailable,
  type ReadingOperationRepository,
} from './operation-repository.js';
import {
  resolveWaitMs,
  type WaitPolicy,
} from './wait-policy.js';
import { ReadingAdmissionDenied } from './reading-admission.js';
import { sanitizeCoffeeIntention } from './coffee-intention.js';
import {
  disabledReadingCreditGate,
  type ReadingCreditGate,
} from './reading-credit-gate.js';
import {
  isPersonalFortuneReading,
  ReadingCreditRequiredError,
} from './reading-credit-policy.js';

export type ServiceErrorCode =
  | 'not_found'
  | 'forbidden'
  | 'conflict'
  | 'invalid'
  | 'rate_limited'
  | 'unavailable'
  | 'credit_required';

export class ReadingOperationError extends Error {
  constructor(readonly code: ServiceErrorCode, cause?: unknown) {
    super(code, cause instanceof Error ? { cause } : undefined);
    this.name = 'ReadingOperationError';
  }
}

export class ReadingOperationService {
  constructor(
    private readonly repository: ReadingOperationRepository,
    private readonly clock: ServerClock,
    private readonly policy: WaitPolicy,
    private readonly newOperationId: () => string = randomOperationId,
    private readonly credits: ReadingCreditGate = disabledReadingCreditGate,
  ) {}

  async create(input: {
    ownerUserId: string;
    readingType: ReadingType;
    sourceRequestId: string;
    language?: ReadingLanguage;
    executionMode?: ExecutionMode;
    coffeeIntention?: string;
    coffeeInputContract?: CoffeeInputContract;
    /** LIS1 — dark: not accepted by the public create route yet. */
    coffeeCaptureContract?: CoffeeCaptureContract;
    /** Commerce creates are eligible at once. Absent keeps the wait policy. */
    instant?: boolean;
    /** When set, a different returned id means an older operation won idempotency. */
    operationId?: string;
    /** Server decision. Never read from the client body. */
    fortuneAccess?: 'legacy';
    /** Keeps a paid create from adopting a free operation with the same source id. */
    idempotencyScope?: 'paid';
  }): Promise<ReadingOperationRecord> {
    const markedCoffee = input.readingType === 'coffee' && input.coffeeInputContract != null;
    const coffeeIntention = markedCoffee && input.coffeeIntention != null
      ? sanitizeCoffeeIntention(input.coffeeIntention)
      : null;
    if ((input.coffeeInputContract != null || input.coffeeIntention != null) &&
        (!markedCoffee || !coffeeIntention)) {
      throw new ReadingOperationError('invalid');
    }
    // A three-view V3 operation is Coffee only and always carries the trusted
    // intention contract (no second intention contract exists). The retired
    // four-view contract can never be created again.
    const coffeeCaptureContract = input.coffeeCaptureContract ?? null;
    if (coffeeCaptureContract != null &&
        (coffeeCaptureContract !== COFFEE_V3_CAPTURE_CONTRACT ||
          input.readingType !== 'coffee' || input.coffeeInputContract !== 'trusted_intention_v1' || !coffeeIntention)) {
      throw new ReadingOperationError('invalid');
    }
    if (input.operationId != null && !isOperationId(input.operationId)) {
      throw new ReadingOperationError('invalid');
    }
    const sourceRequestId = input.idempotencyScope === 'paid'
      ? `paid:${input.sourceRequestId}`
      : input.sourceRequestId;
    const idempotencyKey = idempotencyKeyFor({
      ownerUserId: input.ownerUserId,
      readingType: input.readingType,
      sourceRequestId,
    });
    let operationId = input.operationId ?? this.newOperationId();
    let reservedForCreate = false;
    if (
      this.credits.enabled &&
      isPersonalFortuneReading(input.readingType) &&
      input.fortuneAccess !== 'legacy'
    ) {
      const readingType = input.readingType;
      try {
        const reserved = await this.credits.reserveForCreate({
          ownerUserId: input.ownerUserId,
          readingType,
          idempotencyKey,
          proposedOperationId: operationId,
        });
        operationId = reserved.operationId;
        reservedForCreate = true;
      } catch (error) {
        if (error instanceof ReadingCreditRequiredError) {
          throw new ReadingOperationError('credit_required', error);
        }
        throw new ReadingOperationError('unavailable', error);
      }
    }
    const nowMs = toEpochMs(this.clock.now());
    const readyAtMs = nowMs + (input.instant ? 0 : resolveWaitMs(input.readingType, this.policy));
    const record: ReadingOperationRecord = {
      schemaVersion: SCHEMA_VERSION,
      operationId,
      ownerUserId: input.ownerUserId,
      readingType: input.readingType,
      language: input.language ?? 'tr',
      status: 'waiting',
      createdAtMs: nowMs,
      readyAtMs,
      updatedAtMs: nowMs,
      sourceRequestId: input.sourceRequestId,
      resultId: null,
      failureCode: null,
      acceleratedAtMs: null,
      gemDebitId: null,
      executionStartedAtMs: null,
      executionMode: input.executionMode ?? null,
      coffeeIntention,
      coffeeInputContract: markedCoffee ? input.coffeeInputContract! : null,
      coffeeCaptureContract,
    };
    try {
      const stored = await this.repository.createIfAbsent(
        record,
        idempotencyKey,
      );
      if (stored.record.ownerUserId !== input.ownerUserId) {
        throw new ReadingOperationError('forbidden');
      }
      if (reservedForCreate && stored.record.operationId !== operationId) {
        await this.credits.releaseReservation({
          ownerUserId: input.ownerUserId,
          operationId,
          idempotencyKey,
        });
      }
      if (
        input.readingType === 'coffee' &&
        (stored.record.coffeeIntention !== coffeeIntention ||
          stored.record.coffeeInputContract !== (markedCoffee ? input.coffeeInputContract! : null) ||
          // Same sourceRequestId = same logical create: the photo-set contract must match too.
          stored.record.coffeeCaptureContract !== coffeeCaptureContract)
      ) {
        throw new ReadingOperationError('conflict');
      }
      return stored.record;
    } catch (error) {
      if (error instanceof ReadingOperationError) throw error;
      if (reservedForCreate) {
        const stored = await this.repository.getById(operationId).catch(() => null);
        if (!stored) {
          await this.credits.releaseReservation({
            ownerUserId: input.ownerUserId,
            operationId,
            idempotencyKey,
          }).catch(() => undefined);
        }
      }
      if (error instanceof ReadingAdmissionDenied) {
        throw new ReadingOperationError('rate_limited', error);
      }
      if (error instanceof ReadingStorageUnavailable) {
        throw new ReadingOperationError('unavailable');
      }
      throw new ReadingOperationError('unavailable');
    }
  }

  async get(
    ownerUserId: string,
    operationId: string,
  ): Promise<ReadingOperationRecord> {
    if (!isOperationId(operationId)) {
      throw new ReadingOperationError('not_found');
    }
    const record = await this.readOwned(ownerUserId, operationId);
    return record;
  }

  /**
   * Internal. A result may attach once. Wait elapsed is not enough.
   * Same resultId is idempotent. A second result is rejected.
   */
  async attachResult(input: {
    ownerUserId: string;
    operationId: string;
    resultId: string;
  }): Promise<ReadingOperationRecord> {
    const resultId = parseResultId(input.resultId);
    if (!resultId) throw new ReadingOperationError('invalid');
    const updatedAtMs = toEpochMs(this.clock.now());
    return this.mutateOwned(input.ownerUserId, input.operationId, (current) => {
      if (current.status === 'ready') {
        if (current.resultId === resultId) return current;
        throw new ReadingOperationError('conflict');
      }
      if (current.status === 'failed') {
        throw new ReadingOperationError('conflict');
      }
      if (current.status !== 'waiting' && current.status !== 'processing') {
        throw new ReadingOperationError('conflict');
      }
      return {
        ...current,
        status: 'ready',
        resultId,
        failureCode: null,
        updatedAtMs,
      };
    });
  }

  /**
   * Internal. A ready operation cannot be downgraded by a stale failure.
   * Repeating the same failure code is idempotent.
   */
  async fail(input: {
    ownerUserId: string;
    operationId: string;
    failureCode: FailureCode;
  }): Promise<ReadingOperationRecord> {
    if (!isFailureCode(input.failureCode)) {
      throw new ReadingOperationError('invalid');
    }
    const updatedAtMs = toEpochMs(this.clock.now());
    return this.mutateOwned(input.ownerUserId, input.operationId, (current) => {
      if (current.status === 'ready') {
        throw new ReadingOperationError('conflict');
      }
      if (current.status === 'failed') {
        if (current.failureCode === input.failureCode) return current;
        throw new ReadingOperationError('conflict');
      }
      return {
        ...current,
        status: 'failed',
        failureCode: input.failureCode,
        updatedAtMs,
      };
    });
  }

  private async readOwned(
    ownerUserId: string,
    operationId: string,
  ): Promise<ReadingOperationRecord> {
    let record: ReadingOperationRecord | null;
    try {
      record = await this.repository.getById(operationId);
    } catch (error) {
      if (error instanceof ReadingStorageUnavailable) {
        throw new ReadingOperationError('unavailable');
      }
      throw new ReadingOperationError('unavailable');
    }
    if (!record || record.ownerUserId !== ownerUserId) {
      throw new ReadingOperationError('not_found');
    }
    return record;
  }

  private async mutateOwned(
    ownerUserId: string,
    operationId: string,
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
  ): Promise<ReadingOperationRecord> {
    if (!isOperationId(operationId)) {
      throw new ReadingOperationError('not_found');
    }
    try {
      return await this.repository.mutate(operationId, ownerUserId, apply);
    } catch (error) {
      if (error instanceof ReadingOperationError) throw error;
      if (error instanceof ReadingStorageUnavailable) {
        throw new ReadingOperationError('not_found');
      }
      throw new ReadingOperationError('unavailable');
    }
  }
}

export function randomOperationId(): string {
  return randomBytes(16).toString('hex');
}
