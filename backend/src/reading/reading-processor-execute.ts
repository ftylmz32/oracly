import { createHash } from 'node:crypto';
import type { ValidatedRequest } from '../ai/validate-request.js';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';
import type { ReadingStagedImageRepository } from './operation-staged-image-repository.js';
import type { ReadingStagedImageService } from './operation-staged-image-service.js';
import type { ReadingFlow } from './reading-flow.js';
import type { ReadingCompletionNotifier } from './reading-processor.js';
import type { ReadingResultRepository } from './reading-result-repository.js';
import type { CoffeeCaptureContract, CoffeeInputContract, ReadingLanguage } from './operation-model.js';
import { CoffeeV3TerminalFailure } from '../ai/reading/coffee-v3-live-pipeline.js';
import { classifyCoffeeDelivery } from './coffee-delivery.js';
import type { ProviderStageRepository } from './provider-stage-repository.js';
import type { ReadingGenerationTrace } from './provider-stage-repository.js';
import {
  logWorkerStage,
  wrapStageError,
  type WorkerStageLogger,
} from './reading-worker-telemetry.js';
import { findAccountDeletedError } from '../account/deletion-barrier.js';
import type { AppConfig } from '../config.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import {
  admitRitualQuota,
  type RitualHold,
} from './ritual-daily-quota.js';
import {
  failRitualQuota,
  finishRitualQuota,
  releaseRitualQuotaForOperation,
} from './ritual-daily-quota-settle.js';
import { READING_SPEND_WAIT_BUDGET_MS, spendReservationScope, spendWaitAllowance } from '../ai/spend-context.js';
import { ErrorCode, ProxyError } from '../errors.js';
import { ReadingOperationError } from './operation-service.js';

const SAFE_DIAGNOSTIC = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Only short machine codes reach logs; never prose, observations or user text. */
function safeDiagnostic(value: unknown): string | undefined {
  return typeof value === 'string' && SAFE_DIAGNOSTIC.test(value) ? value : undefined;
}

/**
 * A completed provider pipeline whose output was refused by the existing
 * quality / contract gates. The provider DID answer, so this is definitive:
 * retrying could only mean a second paid call, which this worker never makes.
 */
function isDefinitiveOutputRejection(error: unknown): error is ProxyError {
  return error instanceof ProxyError &&
    (error.code === ErrorCode.qualityUnavailable || error.code === ErrorCode.invalidResponse);
}

/**
 * Server record only: a reserved fortune credit bound to THIS operation,
 * owner and reading type (ReadingFlow.usesPaidCredit). No request field can
 * make an operation paid. An inconsistent binding is treated as not paid,
 * so the free daily policy still applies (fail closed).
 */
async function resolvePaidCredit(
  flow: ReadingFlow,
  operation: ClaimedOp,
  log: WorkerStageLogger,
): Promise<boolean> {
  try {
    return await flow.usesPaidCredit(operation.ownerUserId, operation.operationId);
  } catch (error) {
    if (error instanceof ReadingOperationError && error.code === 'credit_required') {
      log.info({ event: 'paid_credit_unverified', operationId: operation.operationId, feature: operation.readingType });
      return false;
    }
    throw error;
  }
}

type ClaimedOp = {
  operationId: string;
  ownerUserId: string;
  readingType: 'coffee' | 'palm';
  language: ReadingLanguage;
  coffeeIntention: string | null;
  coffeeInputContract: CoffeeInputContract | null;
  /** LIS2 — the dispatch authority for Coffee V3 (never staged-slot presence). */
  coffeeCaptureContract?: CoffeeCaptureContract | null;
};

/** LIS2 — internal Coffee V3 AI entry (`AiProxyService.coffeeV3`), server-owned inputs only. */
export type CoffeeV3AiEntry = (input: {
  operationId: string;
  identity: string;
  language: ReadingLanguage;
  intention: string;
  parentKey: string;
}) => Promise<Record<string, unknown>>;

type AiHandle = {
  handle(
    request: ValidatedRequest,
    modelHint: unknown,
    context: { identity: string; parentKey: string },
  ): Promise<Record<string, unknown>>;
  coffeeV3?: CoffeeV3AiEntry;
};

export async function executeClaimedReading(input: {
  operation: ClaimedOp;
  log: WorkerStageLogger;
  stagedRepository: ReadingStagedImageRepository;
  stagedImages: ReadingStagedImageService;
  results: ReadingResultRepository;
  flow: ReadingFlow;
  ai: AiHandle;
  clock: ServerClock;
  notifier: ReadingCompletionNotifier;
  stopAfterStaged: boolean;
  providerStages?: ProviderStageRepository;
  generationTrace?: ReadingGenerationTrace;
  ritualQuota?: { config: AppConfig; store: FirestoreLike | undefined };
}): Promise<'completed' | 'staged_ok' | 'failed' | 'owner_deleted'> {
  const { operation, log } = input;
  const feature = operation.readingType;
  const operationId = operation.operationId;
  try {
    logWorkerStage(log, 'staged_fetch_started', { operationId, feature });
    // Coffee V2 slotted staging — selection rule: if ANY of the three
    // canonical slots exists for this Coffee operation, it is a V2 input
    // and requires the complete set (Phase 2A). Missing/incomplete slots
    // are a retryable "staging not ready" condition — never a terminal
    // failure, never an AI call. Palm always uses the legacy branch below
    // (no slot record can ever exist for Palm — `stage()` fails closed
    // before one could be written). A complete V2 set is handled entirely
    // here — it never falls through to the legacy single-image fetch
    // below (Phase 2B).
    // LIS2 — a V3 operation is dispatched by its immutable contract,
    // BEFORE (and instead of) any V2 slot-presence test.
    // A retired 'four_view_v3' operation is never processed, never routed to
    // V2/legacy and never makes a provider call: it settles as an honest
    // terminal failure (failFinal owns the refund), then its leftovers are
    // cleaned. A retake is a NEW three-view operation.
    if (feature === 'coffee' && operation.coffeeCaptureContract === 'four_view_v3') {
      log.info({ event: 'coffee_v3_terminal_failure', operationId, feature, failureCode: 'unavailable', reason: 'retired_four_view_contract' });
      await input.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' });
      await input.stagedImages.deleteCoffeeV3Slots({ ownerUserId: operation.ownerUserId, operationId });
      return 'failed';
    }
    const isCoffeeV3 = feature === 'coffee' && operation.coffeeCaptureContract === 'three_view_v3';
    const isCoffeeV2 =
      !isCoffeeV3 &&
      feature === 'coffee' &&
      (await input.stagedImages.hasAnyCoffeeV2Slot({
        ownerUserId: operation.ownerUserId,
        operationId,
      }));

    let providerPayload: Record<string, unknown> = {};
    let resultExtra: Record<string, unknown> = {};
    let cleanupAfterSuccess: () => Promise<void>;

    if (isCoffeeV3) {
      let v3Images: Array<{ slot: string; bytes: Buffer; mimeType: string }>;
      try {
        // Missing / pending views stay a retryable "staging not ready": no provider call.
        v3Images = await input.stagedImages.retrieveCoffeeV3ForProcessing({
          ownerUserId: operation.ownerUserId,
          operationId,
        });
      } catch (error) {
        throw wrapStageError('staged_fetch_started', feature, error, true);
      }
      logWorkerStage(log, 'staged_fetch_succeeded', {
        operationId,
        feature,
        byteLength: v3Images.reduce((sum, image) => sum + image.bytes.length, 0),
      });
      if (input.stopAfterStaged) return 'staged_ok';
      if (!operation.coffeeIntention) {
        throw wrapStageError('staged_fetch_started', feature, new Error('coffee_intention_unavailable'), true);
      }
      cleanupAfterSuccess = () =>
        input.stagedImages.deleteCoffeeV3Slots({
          ownerUserId: operation.ownerUserId,
          operationId,
        });
    } else if (isCoffeeV2) {
      let v2Images: Array<{ slot: string; bytes: Buffer; mimeType: string }>;
      try {
        v2Images = await input.stagedImages.retrieveCoffeeV2ForProcessing({
          ownerUserId: operation.ownerUserId,
          operationId,
        });
      } catch (error) {
        throw wrapStageError('staged_fetch_started', feature, error, true);
      }
      logWorkerStage(log, 'staged_fetch_succeeded', {
        operationId,
        feature,
        byteLength: v2Images.reduce((sum, image) => sum + image.bytes.length, 0),
      });
      if (input.stopAfterStaged) return 'staged_ok';
      // No mimeType/hand needed here — the Coffee V2 analysis handler
      // re-derives everything it needs from operationId via the SAME
      // staging service, exactly like the legacy handler already does.
      if (operation.coffeeInputContract && !operation.coffeeIntention) {
        throw wrapStageError('staged_fetch_started', feature, new Error('coffee_intention_unavailable'), true);
      }
      providerPayload = {
        operationId,
        ...(operation.coffeeInputContract
          ? { personalization: { intention: operation.coffeeIntention } }
          : {}),
      };
      cleanupAfterSuccess = () =>
        input.stagedImages.deleteCoffeeV2Slots({
          ownerUserId: operation.ownerUserId,
          operationId,
        });
    } else {
      const staged = await input.stagedRepository.get(operationId, operation.ownerUserId);
      if (!staged || staged.uploadState !== 'complete') {
        throw wrapStageError(
          'staged_fetch_started',
          feature,
          new Error('staged_input_unavailable'),
          true,
        );
      }
      let fetched: { bytes: Buffer };
      try {
        fetched = await input.stagedImages.retrieveForProcessing({
          ownerUserId: operation.ownerUserId,
          operationId,
          readingType: operation.readingType,
        });
      } catch (error) {
        throw wrapStageError('staged_fetch_started', feature, error, true);
      }
      const checksumMatched =
        createHash('sha256').update(fetched.bytes).digest('hex') === staged.checksumSha256;
      logWorkerStage(log, 'staged_fetch_succeeded', {
        operationId,
        feature,
        byteLength: fetched.bytes.length,
        checksumMatched,
      });
      if (input.stopAfterStaged) return 'staged_ok';
      providerPayload = {
        operationId,
        mimeType: staged.contentType,
        ...(feature === 'palm' ? { hand: staged.handSide ?? 'right' } : {}),
      };
      if (feature === 'coffee' && operation.coffeeInputContract) {
        if (!operation.coffeeIntention) {
          throw wrapStageError('staged_fetch_started', feature, new Error('coffee_intention_unavailable'), true);
        }
        providerPayload.personalization = { intention: operation.coffeeIntention };
      }
      if (feature === 'palm') resultExtra = { _handSide: staged.handSide ?? 'right' };
      cleanupAfterSuccess = () =>
        input.stagedImages.delete({ ownerUserId: operation.ownerUserId, operationId });
    }

    // Resolved before any provider-stage claim: a transient read failure here
    // is an ordinary retry that can never strand an in-flight checkpoint.
    const paidCredit = await resolvePaidCredit(input.flow, operation, log);
    logWorkerStage(log, 'provider_started', { operationId, feature });
    logWorkerStage(log, 'validation_started', { operationId, feature });
    let data: Record<string, unknown>;
    let generationTrace = input.generationTrace;
    let ritualHold: RitualHold | null = null;
    // Returns a free-reading hold an earlier delivery took but never settled.
    const releaseEarlierRitualHold = async () => {
      if (paidCredit || !input.ritualQuota?.store) return;
      await releaseRitualQuotaForOperation(input.ritualQuota.store, operation.ownerUserId, feature, operationId);
    };
    try {
      const checkpoint = input.providerStages
        ? await input.providerStages.claimAttempt(operationId, operation.ownerUserId, input.generationTrace)
        : undefined;
      generationTrace = checkpoint?.generationTrace ?? generationTrace;
      if (checkpoint?.state === 'provider_outcome_unknown') {
        log.error({ event: 'provider_outcome_unknown', operationId, feature, attemptId: checkpoint.attemptId, paidCredit });
        // Conservative release policy: ambiguity is terminal for this logical
        // operation and NEVER starts a second provider call. failFinal owns
        // the authoritative credit / Gem refund; the free daily hold the
        // first delivery took is returned too (the user received nothing).
        await releaseEarlierRitualHold();
        await input.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' });
        await cleanupAfterSuccess();
        return 'failed';
      }
      if (checkpoint?.state === 'rejected_terminal') {
        // Replay of a definitive output rejection whose terminal write did not
        // finish: settle it the same way, no provider call.
        log.info({ event: 'provider_rejected_terminal_replayed', operationId, feature, errorCode: safeDiagnostic(checkpoint.providerErrorCode) });
        await releaseEarlierRitualHold();
        await input.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' });
        await cleanupAfterSuccess();
        return 'failed';
      }
      if ((checkpoint?.state === 'provider_completed' || checkpoint?.state === 'persisted') && checkpoint.output) {
        data = checkpoint.output;
      } else {
        if (checkpoint && !checkpoint.initiate) throw new Error('provider_stage_not_initiable');
        // A server-reserved paid credit pays for this reading: the FREE daily
        // ritual quota is neither checked nor charged. Free operations keep
        // the existing policy unchanged.
        if (paidCredit) {
          log.info({ event: 'ritual_quota_skipped_paid_credit', operationId, feature });
        }
        const ritual = input.ritualQuota && !paidCredit
          ? await admitRitualQuota({
              config: input.ritualQuota.config,
              store: input.ritualQuota.store,
              clock: input.clock,
              operation: `${feature}_analysis`,
              identity: operation.ownerUserId,
              idempotencyKey: operationId,
            })
          : { action: 'skip' as const };
        if (ritual.action === 'reply') {
          const quotaFull = JSON.stringify(ritual.payload).includes('daily_quota');
          await input.flow.failFinal({
            ownerUserId: operation.ownerUserId,
            operationId,
            failureCode: quotaFull ? 'daily_quota' : 'unavailable',
          });
          await cleanupAfterSuccess();
          return 'failed';
        }
        ritualHold = ritual.action === 'hold' ? ritual.hold : null;
        if (ritual.action === 'stored' && ritual.body && typeof ritual.body === 'object') {
          const stored = ritual.body as { data?: unknown };
          data = (stored.data && typeof stored.data === 'object'
            ? stored.data
            : ritual.body) as Record<string, unknown>;
        } else if (isCoffeeV3) {
          // Internal entry only; the public AI request shape can never select V3.
          data = await spendWaitAllowance.run({ remainingMs: READING_SPEND_WAIT_BUDGET_MS }, () =>
            spendReservationScope.run(`reading-operation:${operationId}:coffee-v3`, () => {
              if (!input.ai.coffeeV3) throw new Error('coffee_v3_entry_unavailable');
              return input.ai.coffeeV3({
                operationId,
                identity: operation.ownerUserId,
                language: operation.language,
                intention: operation.coffeeIntention!,
                parentKey: `reading-operation:${operationId}`,
              });
            }));
        } else {
          // One shared allowance for this reading's observer / writer / repair:
          // wait only for other requests' OPEN reservations, never past it.
          data = await spendWaitAllowance.run({ remainingMs: READING_SPEND_WAIT_BUDGET_MS }, () => input.ai.handle(
          {
            operation: `${operation.readingType}_analysis`,
            payload: providerPayload,
            language: operation.language,
          },
          undefined,
          {
            identity: operation.ownerUserId,
            parentKey: `reading-operation:${operationId}`,
          },
          ));
        }
        await input.providerStages?.markCompleted(operationId, operation.ownerUserId, data);
      }
    } catch (error) {
      const imageReject = error instanceof ProxyError && (
        error.code === ErrorCode.invalidImage
        || error.code === ErrorCode.unsupportedImageType
        || error.code === ErrorCode.imageTooLarge
      );
      const terminal = isCoffeeV3 && error instanceof CoffeeV3TerminalFailure;
      if (ritualHold && input.ritualQuota?.store && (imageReject || terminal)) {
        await failRitualQuota(input.ritualQuota.store, operation.ownerUserId, ritualHold);
        ritualHold = null;
      }
      if (terminal && error instanceof CoffeeV3TerminalFailure) {
        // LIS2 — an honest terminal outcome, never a retry and never a persisted
        // "success": failFinal owns the refund (only when a Gem debit exists),
        // then the three V3 views are cleaned. The operation stays failed; a
        // retake is a NEW operation.
        log.info({ event: 'coffee_v3_terminal_failure', operationId, feature, failureCode: error.failureCode, reason: error.reason });
        await input.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: error.failureCode });
        await cleanupAfterSuccess();
        return 'failed';
      }
      if (isDefinitiveOutputRejection(error)) {
        // The pipeline finished and its existing gates refused the output.
        // Recorded as rejected_terminal FIRST so no later delivery can start
        // a second paid call; then the free hold is returned and failFinal
        // refunds the paid credit / Gems exactly as before. Gates and
        // thresholds are unchanged — only the outcome is now honest and fast.
        log.error({
          event: 'reading_output_rejected',
          operationId,
          feature,
          errorCode: error.code,
          bindFailure: safeDiagnostic(error.details?.bindFailure),
          stage: safeDiagnostic(error.details?.stage),
          paidCredit,
        });
        await input.providerStages?.markRejected(operationId, operation.ownerUserId, {
          retryable: false,
          providerErrorCode: error.code,
        });
        if (ritualHold && input.ritualQuota?.store) {
          await failRitualQuota(input.ritualQuota.store, operation.ownerUserId, ritualHold);
          ritualHold = null;
        }
        await input.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' });
        await cleanupAfterSuccess();
        return 'failed';
      }
      if (error instanceof ProxyError && error.code === ErrorCode.spendGuard) {
        if (ritualHold && input.ritualQuota?.store) {
          await failRitualQuota(input.ritualQuota.store, operation.ownerUserId, ritualHold);
        }
        log.info({ event: 'spend_guard_rejected', operationId, feature });
        await input.flow.failFinal({
          ownerUserId: operation.ownerUserId,
          operationId,
          failureCode: 'unavailable',
        });
        await cleanupAfterSuccess();
        return 'failed';
      }
      throw wrapStageError('provider_started', feature, error, true);
    }
    logWorkerStage(log, 'provider_completed', { operationId, feature });

    // Slice 4C/4D — a Coffee V2 OR legacy unslotted Coffee provider outcome
    // (fresh OR replayed from the provider-stage checkpoint) is only a
    // reading if it has the public reading shape. An insufficient-meaning or
    // malformed outcome is a typed terminal failure: never persisted, never
    // completed, no result id, no push. failFinal owns the authoritative
    // refund (only when a Gem debit exists; idempotent). Staged input is
    // cleaned only AFTER the terminal state is durable. A failed write throws
    // into the retryable path below; the next delivery replays the SAME
    // checkpoint output (no new provider call) and settles it the same way.
    // Coffee V3 settles via CoffeeV3TerminalFailure; Palm never enters here.
    const isLegacyCoffee = feature === 'coffee' && !isCoffeeV3 && !isCoffeeV2;
    if (isCoffeeV2 || isLegacyCoffee) {
      const verdict = classifyCoffeeDelivery(data);
      if (verdict.kind !== 'reading') {
        log.info({
          event: isCoffeeV2 ? 'coffee_v2_terminal_outcome' : 'coffee_legacy_terminal_outcome',
          operationId,
          feature,
          verdict: verdict.kind,
          failureCode: verdict.failureCode,
          ...(verdict.kind === 'insufficient' ? { reason: verdict.reason } : {}),
        });
        await input.flow.failFinal({
          ownerUserId: operation.ownerUserId,
          operationId,
          failureCode: verdict.failureCode,
        });
        if (ritualHold && input.ritualQuota?.store) {
          await failRitualQuota(input.ritualQuota.store, operation.ownerUserId, ritualHold);
          ritualHold = null;
        }
        await cleanupAfterSuccess();
        return 'failed';
      }
    }
    logWorkerStage(log, 'validation_completed', { operationId, feature });

    const nowMs = toEpochMs(input.clock.now());
    const resultId = `${operation.readingType}_${operationId}`;
    logWorkerStage(log, 'result_persist_started', { operationId, feature });
    let result: { resultId: string };
    try {
      result = await input.results.persistOnce({
        schemaVersion: 1,
        operationId,
        ownerUserId: operation.ownerUserId,
        readingType: operation.readingType,
        resultId,
        data: { ...data, ...resultExtra },
        persistedAtMs: nowMs,
        notificationSentAtMs: null,
        generationTrace,
      });
      await input.flow.complete({
        ownerUserId: operation.ownerUserId,
        operationId,
        resultId: result.resultId,
      });
      if (ritualHold && input.ritualQuota?.store) {
        await finishRitualQuota(
          input.ritualQuota.store,
          operation.ownerUserId,
          ritualHold,
          data,
        );
        ritualHold = null;
      }
      await input.providerStages?.markPersisted(operationId);
    } catch (error) {
      throw wrapStageError('result_persist_started', feature, error, true);
    }
    logWorkerStage(log, 'result_persist_completed', { operationId, feature });

    logWorkerStage(log, 'notification_started', { operationId, feature });
    try {
      // R2.1 — at-most-once: claim the right to dispatch BEFORE any FCM
      // call. A redelivered/concurrent invocation observing an existing
      // claim (whatever its outcome) must never call the provider again.
      const claim = await input.results.claimNotificationDispatch(operationId, nowMs);
      if (claim === 'claimed') {
        try {
          await input.notifier.notifyCompleted({
            operationId,
            ownerUserId: operation.ownerUserId,
            readingType: operation.readingType,
          });
          await input.results.markNotificationSent(operationId, nowMs);
          logWorkerStage(log, 'notification_completed', { operationId, feature });
        } catch (error) {
          log.error({
            event: 'notification_send_failed',
            operationId,
            feature,
            errorCode: error instanceof Error ? error.name.slice(0, 80) : 'notification_error',
          });
          // Push failure must never fail an already-persisted reading. The
          // claim above already prevents any later redelivery from
          // retrying this user-visible send, ambiguous or not.
        }
      } else {
        logWorkerStage(log, 'notification_already_dispatched', { operationId, feature });
      }
    } catch (error) {
      log.error({
        event: 'notification_claim_failed',
        operationId,
        feature,
        errorCode: error instanceof Error ? error.name.slice(0, 80) : 'notification_claim_error',
      });
      // Claim-transaction failure (e.g. a Firestore hiccup) must never
      // fail an already-persisted reading either.
    }
    // Retryable failures above never reach here — cleanup only runs after a
    // successfully persisted result, exactly like the legacy delete() call
    // it replaces/extends. Cleanup itself is best-effort (see
    // ReadingStagedImageService.deleteCoffeeV2Slots/delete).
    await cleanupAfterSuccess();
    return 'completed';
  } catch (error) {
    // WAVE 3.2 — the owner is deleted / being deleted: stop here. The
    // operation itself is (or is about to be) swept, so there is no claim
    // to release, nothing to fail/refund and nothing to complete.
    const deleted = findAccountDeletedError(error);
    if (deleted) {
      log.info({
        event: 'account_deletion_barrier_rejected',
        operationId,
        feature,
        orphanCleanupFailed: deleted.orphanCleanupFailed,
      });
      return 'owner_deleted';
    }
    try {
      await input.flow.releaseClaim(operation.ownerUserId, operationId);
    } catch {
      // Lease release is best-effort; the original failure still drives retry.
    }
    throw wrapStageError('worker', feature, error, true);
  }
}
