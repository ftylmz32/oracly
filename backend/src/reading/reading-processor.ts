import type { ValidatedRequest } from '../ai/validate-request.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import type { AppConfig } from '../config.js';
import type { ServerClock } from './clock.js';
import type { ReadingOperationRepository } from './operation-repository.js';
import type { ReadingOperationInputService } from './operation-input-service.js';
import type { ReadingStagedImageRepository } from './operation-staged-image-repository.js';
import type { ReadingStagedImageService } from './operation-staged-image-service.js';
import { findAccountDeletedError } from '../account/deletion-barrier.js';
import { ReadingFencedError } from './reading-credit-fence.js';
import { CoffeeSpendHeldError, type ReadingFlow } from './reading-flow.js';
import { executeClaimedReading, type CoffeeV3AiEntry } from './reading-processor-execute.js';
import { executeClaimedSoulmateReading } from './soulmate-processor-execute.js';
import type { SoulmatePortraitStore } from './soulmate-portrait-store.js';
import type { SoulmateEntitlementGuard } from './soulmate-entitlement-guard.js';
import { ReadingResultRepository } from './reading-result-repository.js';
import {
  logWorkerStage,
  wrapStageError,
  type WorkerStageLogger,
} from './reading-worker-telemetry.js';
import type { ProviderStageRepository } from './provider-stage-repository.js';
import type { ReadingGenerationTrace } from './provider-stage-repository.js';
import type { ReadingTaskScheduler } from './reading-task-scheduler.js';
import { logOutcome } from '../billing/fortune-reconcile-sweep.js';

/** `owner_deleted` (WAVE 3.2) — the owner's account-deletion barrier refused a
 * worker write. Terminal and successful from the task queue's point of view:
 * no retry, no failFinal/refund, no completion. */
export type ReadingProcessOutcome = 'completed' | 'noop' | 'staged_ok' | 'failed' | 'owner_deleted';

export interface ReadingCompletionNotifier {
  notifyCompleted(input: {
    operationId: string;
    ownerUserId: string;
    readingType: 'coffee' | 'palm' | 'soulmate';
  }): Promise<void>;
}

/** G10F-CONSENT-HARDENING (D-101) — fixed code for a non-callable consent gate. */
export const AI_CONSENT_GATE_INVALID = 'ai_consent_gate_invalid';

export class NoopReadingCompletionNotifier implements ReadingCompletionNotifier {
  async notifyCompleted(): Promise<void> {}
}

export class ReadingProcessor {
  constructor(
    private readonly operations: ReadingOperationRepository,
    private readonly flow: ReadingFlow,
    private readonly stagedRepository: ReadingStagedImageRepository,
    private readonly stagedImages: ReadingStagedImageService,
    private readonly results: ReadingResultRepository,
    private readonly ai: {
      handle(
        request: ValidatedRequest,
        modelHint: unknown,
        context: { identity: string; parentKey: string },
      ): Promise<Record<string, unknown>>;
      /** LIS2 — internal Coffee V3 entry (three_view_v3 operations only). */
      coffeeV3?: CoffeeV3AiEntry;
    },
    private readonly clock: ServerClock,
    private readonly notifier: ReadingCompletionNotifier = new NoopReadingCompletionNotifier(),
    private readonly stopAfterStaged = false,
    private readonly providerStages?: ProviderStageRepository,
    private readonly generationTrace?: ReadingGenerationTrace,
    private readonly soulmateInputs?: ReadingOperationInputService,
    private readonly soulmatePortraits?: SoulmatePortraitStore,
    private readonly soulmateEntitlement?: SoulmateEntitlementGuard,
    /** SM-RL2 §3 — for the `provider_rate_limited` observability log only;
     * never affects behavior. */
    private readonly soulmateImageModel?: string,
    private readonly ritualQuota?: { config: AppConfig; store: FirestoreLike | undefined },
    private consentAllows: ((ownerUserId: string) => Promise<boolean>) | null = null,
  ) {}

  private reconcileScheduler: ReadingTaskScheduler | null = null;

  /** Read immediately before a provider call. Unset keeps existing workers unchanged.
   * G10F-CONSENT-HARDENING (D-101) — only a callable is accepted. Anything else
   * (undefined, null, object, string…) throws `ai_consent_gate_invalid` and
   * leaves the previously installed gate (valid or absent) untouched. */
  setConsentGate(gate: (ownerUserId: string) => Promise<boolean>): void {
    if (typeof gate !== 'function') {
      throw new Error(AI_CONSENT_GATE_INVALID);
    }
    this.consentAllows = gate;
  }

  /** G10F-CONSENT-HARDENING — read-only: buildServer refuses a locked start without a gate.
   * True only for a callable gate (a non-function value never counts as a gate). */
  hasConsentGate(): boolean {
    return typeof this.consentAllows === 'function';
  }

  private async blockedByConsent(ownerUserId: string, operationId: string): Promise<boolean> {
    const gate: unknown = this.consentAllows;
    // Unset (null / undefined) keeps the legitimate unlocked dev behaviour; a
    // locked start without a gate is refused by buildServer.
    if (gate === null || gate === undefined) return false;
    // Fail closed: a non-null non-function value (e.g. slipped in through the
    // constructor) never allows a provider call. Retryable stage error, the
    // same class as a gate read failure: no provider call, no failFinal.
    if (typeof gate !== 'function') {
      throw wrapStageError('reading_task_claim_acquired', 'coffee', new Error(AI_CONSENT_GATE_INVALID), true);
    }
    let allowed = false;
    try {
      allowed = (await (gate as (ownerUserId: string) => Promise<boolean>)(ownerUserId)) === true;
    } catch (error) {
      throw wrapStageError('reading_task_claim_acquired', 'coffee', error, true);
    }
    if (allowed) return false;
    await this.flow.failFinal({ ownerUserId, operationId });
    return true;
  }

  /** E-07 — re-plans a not-yet-due reconcile task. Unset: the owner's
   * recovery / access request is the only reconcile trigger. */
  setPaidReconcileScheduler(scheduler: ReadingTaskScheduler): void {
    this.reconcileScheduler = scheduler;
  }

  async process(
    operationId: string,
    log: WorkerStageLogger = silentLog,
    intent?: 'reconcile',
  ): Promise<ReadingProcessOutcome> {
    const operation = await this.operations.getById(operationId);
    if (!operation) return 'noop';
    // E-07 — branches BEFORE any claim: settles from stored records only and
    // can never reach a provider call. The owner is the stored operation's.
    if (intent === 'reconcile') {
      // D-214 P2-d — a held / closed coffee spend decision is never settled by
      // the legacy E-07 reconcile (it answers still_unknown for a spend
      // credit): the reconcile task takes the SAME held route as a redelivery
      // (stored result → completion without the provider; otherwise no-op).
      // Without the held port: reconcilePaid exactly as before (no extra read).
      const held = await this.spendHoldRoute(operation, log);
      if (held !== null) return held;
      return this.reconcilePaid(operation.ownerUserId, operation.operationId, log);
    }
    if (operation.status === 'ready') return 'noop';

    // SMD1 — a Soulmate operation is only ever durably processed when the
    // client explicitly opted in at creation time (`executionMode ===
    // 'durable'`). Every pre-SMD1 (and every historical) Soulmate
    // operation has `executionMode` absent/null and falls straight
    // through to 'noop' here, exactly as before this branch existed —
    // this worker never touches a legacy client-driven operation.
    if (operation.readingType === 'soulmate') {
      if (operation.executionMode !== 'durable') return 'noop';
      if (
        !this.providerStages ||
        !this.soulmateInputs ||
        !this.soulmatePortraits ||
        !this.soulmateEntitlement
      ) {
        return 'noop';
      }
      const claimed = await this.flow.claim(operation.ownerUserId, operation.operationId);
      if (!claimed.execute) {
        if (claimed.operation.status === 'processing' && !claimed.operation.resultId) {
          throw wrapStageError(
            'reading_task_claim_acquired',
            'soulmate',
            new Error('processing_lease_active'),
            true,
          );
        }
        return 'noop';
      }
      logWorkerStage(log, 'reading_task_claim_acquired', { operationId, feature: 'soulmate' });
      if (await this.blockedByConsent(operation.ownerUserId, operation.operationId)) return 'failed';
      return executeClaimedSoulmateReading({
        operation: {
          operationId: operation.operationId,
          ownerUserId: operation.ownerUserId,
          language: operation.language,
        },
        log,
        inputs: this.soulmateInputs,
        portraits: this.soulmatePortraits,
        results: this.results,
        flow: this.flow,
        ai: this.ai,
        clock: this.clock,
        notifier: this.notifier,
        providerStages: this.providerStages,
        entitlement: this.soulmateEntitlement,
        generationTrace: this.generationTrace,
        imageModel: this.soulmateImageModel,
      });
    }

    if (operation.readingType !== 'coffee' && operation.readingType !== 'palm') {
      return 'noop';
    }
    const feature = operation.readingType;
    // D-213 — a coffee spend decision that is held (held_unknown) or closed
    // (E-07 fence) never reaches a claim or a provider call.
    const held = await this.spendHoldRoute(operation, log);
    if (held !== null) return held;
    // E-07 — a held paid operation waits for reconciliation: a redelivery is a
    // terminal no-op (no claim, no provider, no retry burn).
    const creditState = await this.flow.paidCreditState(operation.ownerUserId, operation.operationId);
    if (creditState === 'held_unknown') {
      log.info({ event: 'paid_credit_held_redelivery', operationId, feature });
      return 'noop';
    }
    // E-07 F8 — a credit already consumed while the operation is not ready is
    // inconsistent: never run; reconciliation settles it from stored records.
    // F10: if the reconcile task cannot be planned the delivery fails
    // RETRYABLY (before any claim and any provider call, so a retry is safe).
    if (creditState === 'consumed') {
      log.error({ event: 'paid_reconcile_inconsistent', operationId });
      await this.planReconcile(operationId, this.clock.now().getTime(), log, true);
      return 'failed';
    }
    // F10: a credit bound to ANOTHER owner is data corruption. Nothing may be
    // refunded or consumed for either account; only this operation is ended
    // (no credit write: no pointer belongs to this owner) so the user does not
    // wait forever. The credit is left for manual audit.
    if (creditState === 'foreign') {
      log.error({ event: 'paid_reconcile_foreign_credit', operationId });
      // F11: only an open operation is ended; an already terminal one is a
      // terminal no-op (no write, no failFinal conflict, no retry loop).
      if (operation.status !== 'waiting' && operation.status !== 'processing') return 'noop';
      await this.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' });
      return 'failed';
    }
    const claimed = await this.flow.claim(operation.ownerUserId, operation.operationId);
    if (!claimed.execute) {
      if (claimed.operation.status === 'processing' && !claimed.operation.resultId) {
        throw wrapStageError(
          'reading_task_claim_acquired',
          feature,
          new Error('processing_lease_active'),
          true,
        );
      }
      return 'noop';
    }
    logWorkerStage(log, 'reading_task_claim_acquired', { operationId, feature });
    if (await this.blockedByConsent(operation.ownerUserId, operation.operationId)) return 'failed';
    // D-211 — dark: the gate exists only when the flow carries an installed
    // coffee spend binding; otherwise the input below is the existing one.
    const coffeeSpendGate = feature === 'coffee' && typeof this.flow.coffeeSpendGate === 'function'
      ? this.flow.coffeeSpendGate()
      : null;
    const executed = await executeClaimedReading({
      operation: {
        operationId: operation.operationId,
        ownerUserId: operation.ownerUserId,
        readingType: operation.readingType,
        language: operation.language,
        coffeeIntention: operation.coffeeIntention,
        coffeeInputContract: operation.coffeeInputContract,
        coffeeCaptureContract: operation.coffeeCaptureContract,
        // D-221 K9 — server payment requirement from the stored record.
        ...(operation.spendRequired === true ? { spendRequired: true as const } : {}),
      },
      log,
      stagedRepository: this.stagedRepository,
      stagedImages: this.stagedImages,
      results: this.results,
      flow: this.flow,
      ai: this.ai,
      clock: this.clock,
      notifier: this.notifier,
      stopAfterStaged: this.stopAfterStaged,
      providerStages: this.providerStages,
      generationTrace: this.generationTrace,
      ritualQuota: this.ritualQuota,
      ...(coffeeSpendGate ? { coffeeSpendGate } : {}),
    });
    // E-07 F8/F9 — a held or inconsistent paid operation gets a reconcile task
    // (threshold for a fresh hold; immediate for inconsistent binding). FIX 24:
    // schedule is required — failure is retryable so the task is not lost.
    if (executed === 'paid_held' || executed === 'paid_inconsistent') {
      const nowMs = this.clock.now().getTime();
      const wait = executed === 'paid_held' ? this.flow.paidReconcileAfterMs() ?? 0 : 0;
      // Never refunds a success; definitive failure keeps the user's right via hold/release.
      await this.planReconcile(operationId, nowMs + wait, log, true);
      return 'failed';
    }
    return executed;
  }

  /**
   * D-213 / D-214 P2-d — the held route of a coffee spend operation, shared by
   * the worker delivery and the reconcile task. Held + a stored result: the
   * existing completion (complete → ready + commit, one transaction) runs
   * WITHOUT the provider; held without a result or closed (E-07 fence): a
   * terminal no-op. null → not a held / closed spend decision (or no held
   * port: flag off / D-211 binding, which reads nothing): the caller's
   * existing path runs.
   */
  private async spendHoldRoute(
    operation: { operationId: string; ownerUserId: string; readingType: string },
    log: WorkerStageLogger,
  ): Promise<ReadingProcessOutcome | null> {
    if (operation.readingType !== 'coffee' || typeof this.flow.coffeeSpendHoldState !== 'function') return null;
    const hold = await this.flow.coffeeSpendHoldState(operation.ownerUserId, operation.operationId);
    if (hold === 'held') {
      return this.completeHeldFromStoredResult(
        { operationId: operation.operationId, ownerUserId: operation.ownerUserId, readingType: 'coffee' }, log,
      );
    }
    if (hold === 'closed') {
      log.info({ event: 'coffee_spend_held_redelivery', operationId: operation.operationId, feature: 'coffee', hold });
      return 'noop';
    }
    return null;
  }

  /**
   * D-213 P1-2 — redelivery of a held coffee spend operation. Only a STORED
   * result of this owner / operation / type completes it (`flow.complete`:
   * ready + decision commit + source consumed in one transaction); the
   * provider is never called here. No result, a fence, or a settlement that
   * cannot commit a held decision yet → terminal no-op. The completion push
   * keeps the at-most-once dispatch claim of the normal path.
   */
  private async completeHeldFromStoredResult(
    operation: { operationId: string; ownerUserId: string; readingType: 'coffee' | 'palm' },
    log: WorkerStageLogger,
  ): Promise<ReadingProcessOutcome> {
    const { operationId, ownerUserId, readingType: feature } = operation;
    const stored = typeof this.results.get === 'function' ? await this.results.get(operationId) : null;
    if (!stored || stored.ownerUserId !== ownerUserId || stored.operationId !== operationId ||
        stored.readingType !== feature) {
      log.info({ event: 'coffee_spend_held_redelivery', operationId, feature, hold: 'held' });
      return 'noop';
    }
    try {
      await this.flow.complete({ ownerUserId, operationId, resultId: stored.resultId });
    } catch (error) {
      if (findAccountDeletedError(error)) return 'owner_deleted';
      if (error instanceof CoffeeSpendHeldError || error instanceof ReadingFencedError) {
        log.info({ event: 'coffee_spend_held_redelivery', operationId, feature, hold: 'held' });
        return 'noop';
      }
      throw wrapStageError('result_persist_started', feature, error, true);
    }
    log.info({ event: 'coffee_spend_held_completed_from_result', operationId, feature });
    await this.providerStages?.markPersisted(operationId);
    const nowMs = this.clock.now().getTime();
    try {
      if (await this.results.claimNotificationDispatch(operationId, nowMs) === 'claimed') {
        await this.notifier.notifyCompleted({ operationId, ownerUserId, readingType: feature });
        await this.results.markNotificationSent(operationId, nowMs);
      }
    } catch {
      // A push failure never fails a completed reading (at-most-once claim kept).
      log.error({ event: 'notification_send_failed', operationId, feature, errorCode: 'held_completion_notification' });
    }
    return 'completed';
  }

  /** Logs a planning failure; throws a retryable failure only when `required`. */
  private async planReconcile(
    operationId: string,
    atMs: number,
    log: WorkerStageLogger,
    required = false,
  ): Promise<void> {
    if (!this.reconcileScheduler) return;
    try {
      await this.reconcileScheduler.schedule({ operationId, atMs, trigger: 'reconcile' });
    } catch (error) {
      log.error({ event: 'paid_reconcile_schedule_failed', operationId });
      if (required) throw wrapStageError('worker', 'unknown', error, true);
    }
  }

  private async reconcilePaid(
    ownerUserId: string,
    operationId: string,
    log: WorkerStageLogger,
  ): Promise<ReadingProcessOutcome> {
    const outcome = await this.flow.reconcilePaid(ownerUserId, operationId);
    log.info({ event: 'paid_reconcile', operationId, disposition: outcome?.disposition ?? 'off', changed: outcome?.changed ?? false });
    if (outcome) logOutcome((fields) => log.error(fields), operationId, outcome);
    if (outcome?.disposition === 'not_due' && outcome.dueAtMs != null && this.reconcileScheduler) {
      const nowMs = this.clock.now().getTime();
      try {
        await this.reconcileScheduler.schedule({
          operationId,
          atMs: Math.max(outcome.dueAtMs, nowMs + RECONCILE_RESCHEDULE_FLOOR_MS),
          trigger: 'reconcile',
        });
      } catch (error) {
        // The task is retried by the queue; the owner request remains a fallback.
        log.error({ event: 'paid_reconcile_schedule_failed', operationId });
        throw wrapStageError('worker', 'unknown', error, true);
      }
    }
    return outcome?.disposition === 'consumed' && outcome.changed ? 'completed' : 'noop';
  }
}

/** A not-yet-due reconcile task is never re-planned sooner than this. */
export const RECONCILE_RESCHEDULE_FLOOR_MS = 60_000;

const silentLog: WorkerStageLogger = {
  info() {},
  error() {},
};
