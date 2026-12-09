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
import { findAccountDeletedError } from '../account/deletion-barrier.js';
import { sanitizeCoffeeIntention } from './coffee-intention.js';
import {
  disabledReadingCreditGate,
  type ReadingCreditGate,
} from './reading-credit-gate.js';
import {
  isPersonalFortuneReading,
  ReadingCreditRequiredError,
} from './reading-credit-policy.js';
import type { CoffeeSpendReservePort } from './reading-flow.js';
import { CoffeeBudgetAdmissionRefused } from './coffee-budget-admission.js';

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
    /**
     * D-211 — dark coffee spend port (orchestrator reserve). Null (default):
     * create is exactly the existing one. Set: a coffee create reserves its
     * single spend source through the orchestrator and the legacy credit
     * reservation is NOT used for it (one payment source per operation).
     */
    private readonly coffeeSpend: CoffeeSpendReservePort | null = null,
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
    const spendCoffee = this.coffeeSpend !== null && input.readingType === 'coffee';
    if (
      !spendCoffee &&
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
        // D-219 G1 — deleted owner: final (no retry), cause kept for findAccountDeletedError.
        if (findAccountDeletedError(error)) throw new ReadingOperationError('forbidden', error);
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
      // D-221 K9 — server-only payment requirement: set exactly when this
      // create goes through the orchestrator reserve port.
      ...(spendCoffee ? { spendRequired: true as const } : {}),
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
          stored.record.coffeeCaptureContract !== coffeeCaptureContract ||
          // D-221 K9 — a replay must carry the same server payment requirement:
          // a legacy operation is never adopted by the reserve path and a
          // spend-required one never by a legacy create (no second reservation).
          (stored.record.spendRequired === true) !== spendCoffee)
      ) {
        throw new ReadingOperationError('conflict');
      }
      if (spendCoffee) {
        // D-222 TX-0 — AI budget admission BEFORE the user's spend source is reserved.
        await this.admitCoffeeBudget(stored.record);
        return await this.reserveCoffeeSpend(stored.record);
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
      // D-219 G1 — deleted owner: final (no retry), cause kept for findAccountDeletedError.
      if (findAccountDeletedError(error)) {
        throw new ReadingOperationError('forbidden', error);
      }
      if (error instanceof ReadingStorageUnavailable) {
        throw new ReadingOperationError('unavailable');
      }
      throw new ReadingOperationError('unavailable');
    }
  }

  /**
   * D-211 — one orchestrator reservation for the server-created coffee
   * operation (operationId from the server, identity from the stored owner =
   * the authenticated caller). Idempotent: a replayed create replays the same
   * decision. A refused reservation never leaves a runnable unpaid operation:
   * a still-waiting operation is ended failed, then the create fails
   * (`credit_required` without a spend source, else `unavailable`).
   *
   * D-211 P1-2 — a reserve call that THROWS may still have committed (lost
   * response). The provider never started, so nothing was delivered:
   *  - the decision is read (read only); a decision that exists (reserved /
   *    already released) is settled by the failed transition + orchestrator
   *    RELEASE in ONE transaction (no locked source, no second refund);
   *  - no decision → failed only (previous behaviour);
   *  - the decision cannot be read → the operation is NOT failed: it stays
   *    `waiting` and the create fails `unavailable`. A replay of the same
   *    create replays the reservation (or retries it); a failed operation next
   *    to a possibly reserved decision would lock the source (E-07: an
   *    unknown outcome is never settled by guessing).
   * A replay that finds the operation already failed returns that record.
   */
  private async reserveCoffeeSpend(record: ReadingOperationRecord): Promise<ReadingOperationRecord> {
    const port = this.coffeeSpend!;
    let outcome: 'reserved' | 'no_source' | 'error';
    try {
      outcome = await port.reserve({ identityKey: record.ownerUserId, operationId: record.operationId });
    } catch {
      outcome = 'error';
    }
    // Successful reservation: K0 stays held until the worker settles it (0) before the claim.
    if (outcome === 'reserved') return record;
    if (record.status === 'failed') {
      // D-222 P1-A — a replay of an already failed operation never runs: its K0 (if any) is returned.
      await this.releaseCoffeeBudget(record.operationId);
      return record;
    }
    if (record.status === 'waiting') {
      if (outcome === 'error' && !(await this.endAfterUnknownReserve(port, record))) {
        // Decision state unknown: the operation stays waiting (replay / worker gate settles it and
        // returns K0 there). K0 is NOT returned here: the create may still be served by a replay.
        throw new ReadingOperationError('unavailable');
      }
      if (outcome === 'no_source') {
        await this.fail({
          ownerUserId: record.ownerUserId,
          operationId: record.operationId,
          failureCode: 'unavailable',
        }).catch(() => undefined);
      }
      // D-222 P1-A — no_source / refused-and-ended: the operation never reaches the worker, so its
      // K0 admission hold is returned here (idempotent; a missing hold is a no-op).
      await this.releaseCoffeeBudget(record.operationId);
    }
    throw new ReadingOperationError(outcome === 'no_source' ? 'credit_required' : 'unavailable');
  }

  /**
   * D-222 P1-A — returns the create's K0 budget admission hold (settle 0; idempotent). A failure
   * never changes the create's outcome: it is logged WITHOUT any identity / operation id, and the
   * hold then stays counted (heldMicros) at worst until the end of its UTC day.
   */
  private async releaseCoffeeBudget(operationId: string): Promise<void> {
    const admission = this.coffeeSpend?.budgetAdmission;
    if (!admission || typeof admission.release !== 'function') return;
    try {
      await admission.release({ operationId });
    } catch {
      console.error(JSON.stringify({ event: 'coffee_budget_admission_release_failed' }));
    }
  }

  /**
   * D-222 TX-0 — K0 budget admission of a spend-paid coffee create
   * (coffee-budget-admission.ts), after the operation record exists (TX-A,
   * idempotent create) and BEFORE the orchestrator reservation (TX-B):
   *  - only a `waiting` operation is admitted; a replay of a failed /
   *    processing / ready operation goes on to the existing reserve replay
   *    (no new admission);
   *  - admitted (or replayed: the deterministic hold already exists) → TX-B;
   *  - REFUSED (budget, kill switch, no guard, no configured ceiling — the
   *    guard wrote nothing): no decision, no energy, no provider stage; the
   *    waiting operation is ended failed (existing pattern) and the create
   *    fails `unavailable` (route: 503);
   *  - deleted owner → `forbidden` (D-219 G1, cause kept);
   *  - any other failure (storage, lost response): the operation stays
   *    `waiting` without a decision and the create fails `unavailable`; a
   *    replay retries the same idempotent hold; without a replay the worker's
   *    gate refuses it (spendRequired, no decision) and returns the hold.
   * Absent admission port: the D-211 / D-221 create (test seams only).
   */
  private async admitCoffeeBudget(record: ReadingOperationRecord): Promise<void> {
    const admission = this.coffeeSpend?.budgetAdmission;
    if (admission === undefined || record.status !== 'waiting') return;
    try {
      if (!admission || typeof admission.admit !== 'function') throw new CoffeeBudgetAdmissionRefused('not_configured');
      await admission.admit({ ownerUserId: record.ownerUserId, operationId: record.operationId });
    } catch (error) {
      if (findAccountDeletedError(error)) throw new ReadingOperationError('forbidden', error);
      if (error instanceof CoffeeBudgetAdmissionRefused) {
        await this.fail({
          ownerUserId: record.ownerUserId,
          operationId: record.operationId,
          failureCode: 'unavailable',
        }).catch(() => undefined);
        // Nothing was reserved; idempotent no-op that also covers a replayed hold.
        await this.releaseCoffeeBudget(record.operationId);
      }
      throw new ReadingOperationError('unavailable', error);
    }
  }

  /**
   * P1-2 — true when the waiting operation was ended (released + failed, or
   * failed without a decision); false when the decision state is unknown and
   * the operation was left `waiting`.
   */
  private async endAfterUnknownReserve(
    port: CoffeeSpendReservePort,
    record: ReadingOperationRecord,
  ): Promise<boolean> {
    const subject = { ownerUserId: record.ownerUserId, operationId: record.operationId };
    if (typeof port.decisionForProcessing !== 'function' || typeof port.settle !== 'function') {
      // No recovery capability installed: previous behaviour.
      await this.fail({ ...subject, failureCode: 'unavailable' }).catch(() => undefined);
      return true;
    }
    let decision: unknown;
    try {
      decision = await port.decisionForProcessing({ identityKey: record.ownerUserId, operationId: record.operationId });
    } catch {
      return false;
    }
    if (decision !== 'not_required') {
      try {
        const settled = await port.settle({
          ...subject,
          disposition: 'refund',
          apply: (current) => {
            if (current.status === 'failed') return current;
            if (current.status !== 'waiting') throw new ReadingOperationError('conflict');
            return { ...current, status: 'failed', failureCode: 'unavailable', updatedAtMs: toEpochMs(this.clock.now()) };
          },
        });
        if (settled) return true;
      } catch {
        // Release refused or storage trouble: the decision may still be
        // reserved → leave the operation waiting (reconcilable by a replay).
        return false;
      }
    }
    await this.fail({ ...subject, failureCode: 'unavailable' }).catch(() => undefined);
    return true;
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
