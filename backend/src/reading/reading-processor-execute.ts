import { createHash } from 'node:crypto';
import type { ValidatedRequest } from '../ai/validate-request.js';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';
import type { ReadingStagedImageRepository } from './operation-staged-image-repository.js';
import type { ReadingStagedImageService } from './operation-staged-image-service.js';
import { CoffeeSpendHeldError, type CoffeeSpendProcessingGate, type ReadingFlow } from './reading-flow.js';
import type { ReadingCompletionNotifier } from './reading-processor.js';
import type { ReadingResultRepository } from './reading-result-repository.js';
import type { CoffeeCaptureContract, CoffeeInputContract, ReadingLanguage } from './operation-model.js';
import { CoffeeV3TerminalFailure } from '../ai/reading/coffee-v3-live-pipeline.js';
import { classifyCoffeeDelivery } from './coffee-delivery.js';
import {
  ProviderStageNotRejectableError,
  type ProviderStageRepository,
  type RejectTerminalWithinInput,
  type PreparedStageReject,
} from './provider-stage-repository.js';
import type { ReadingGenerationTrace } from './provider-stage-repository.js';
import type { FirestoreTransactionLike } from '../billing/entitlement-repository.js';
import {
  logWorkerStage,
  wrapStageError,
  type WorkerStageLogger,
} from './reading-worker-telemetry.js';
import { findAccountDeletedError } from '../account/deletion-barrier.js';
import { ReadingFencedError } from './reading-credit-fence.js';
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
import { READING_SPEND_WAIT_BUDGET_MS, spendOwnerScope, spendReservationScope, spendWaitAllowance } from '../ai/spend-context.js';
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
 * make an operation paid. E-07: an inconsistent binding is never run (neither
 * paid nor as a free daily reading); the delivery ends terminally and the
 * processor plans a reconcile task.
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
      // E-07: an inconsistent binding is never run, neither paid nor as a
      // free daily reading. Terminal for this delivery; reconciliation and
      // the owner's recovery settle the credit from stored records.
      log.error({ event: 'paid_reconcile_inconsistent', operationId: operation.operationId });
      throw new PaidCreditInconsistent();
    }
    throw error;
  }
}

/** E-07 F8 — terminal for this delivery (2xx); the processor plans a reconcile task. */
class PaidCreditInconsistent extends Error {
  constructor() {
    super('paid_credit_inconsistent');
    this.name = 'PaidCreditInconsistent';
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
  /** D-221 K9 — server payment requirement (stored record only). */
  spendRequired?: true;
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
  /** D-211 — dark coffee spend gate. Absent: the existing worker, unchanged. */
  coffeeSpendGate?: CoffeeSpendProcessingGate;
}): Promise<'completed' | 'staged_ok' | 'failed' | 'owner_deleted' | 'paid_held' | 'paid_inconsistent'> {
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
    // D-211 — spend decision gate, read BEFORE any provider-stage claim and any
    // paid provider call (a read failure is an ordinary retry). `refuse` never
    // reaches the provider: the operation ends failed and, since nothing was
    // delivered, a still-reserved decision is released in the same
    // transaction (ReadingFlow.failRefusedSpend); never a commit.
    let spendReserved = false;
    // D-221 K9 / G3 — a spend-required operation never runs without the spend
    // gate (no installed binding): it ends failed before any provider-stage
    // claim and any provider call, through the refused-spend path (never a
    // legacy refund / restore; nothing is consumed).
    if (feature === 'coffee' && operation.spendRequired === true && !input.coffeeSpendGate) {
      log.error({ event: 'coffee_spend_required_without_gate', operationId, feature });
      await input.flow.failFinal({
        ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable', spendRefused: true,
      });
      await cleanupAfterSuccess();
      return 'failed';
    }
    if (input.coffeeSpendGate && feature === 'coffee') {
      const decision: unknown = await input.coffeeSpendGate.decisionForProcessing({
        identityKey: operation.ownerUserId, operationId,
      });
      // Anything but the two proceed answers fails closed.
      if (decision !== 'reserved' && decision !== 'not_required') {
        log.error({ event: 'coffee_spend_refused', operationId, feature });
        // D-222 TX-0 — a spend-required operation that never runs returns its
        // create's budget admission hold (idempotent; no hold → no-op).
        if (operation.spendRequired === true) await input.flow.releaseCoffeeBudgetAdmission(operationId);
        await input.flow.failFinal({
          ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable', spendRefused: true,
        });
        await cleanupAfterSuccess();
        return 'failed';
      }
      spendReserved = decision === 'reserved';
    }
    // D-222 TX-0 — the create's budget admission hold (K0) is released once the
    // decision is reserved, BEFORE any provider-stage claim. A failure throws
    // here: no stage is written, the delivery is retried.
    if (spendReserved) await input.flow.releaseCoffeeBudgetAdmission(operationId);
    // D-222 TX-C — read phase of the permanent provider block of a budget
    // refusal, joined to the release transaction (ReadingFlow.failSpendBudgetRejected).
    // No provider stage repository: null (release only). A repository without
    // the TX-C read phase, or no attempt id: never rejectable (held, no refund).
    const stageRepo = input.providerStages;
    const budgetRejectPrepare = (attemptId: string | undefined) => {
      if (!stageRepo) return null;
      return (tx: FirestoreTransactionLike) => {
        if (typeof stageRepo.prepareRejectTerminalWithin !== 'function' || !attemptId) {
          throw new ProviderStageNotRejectableError('unsupported');
        }
        return stageRepo.prepareRejectTerminalWithin(tx, {
          operationId,
          ownerUserId: operation.ownerUserId,
          attemptId,
          providerErrorCode: 'spend_guard',
          spendScopes: [`reading-operation:${operationId}:coffee-v3`, `reading-operation:${operationId}`],
        });
      };
    };
    let claimedAttemptId: string | undefined;
    // A reserved spend decision pays like a paid credit: the free daily quota
    // is neither checked nor charged and an unknown outcome is held.
    const paidOrSpend = paidCredit || spendReserved;
    logWorkerStage(log, 'provider_started', { operationId, feature });
    logWorkerStage(log, 'validation_started', { operationId, feature });
    let data: Record<string, unknown>;
    let generationTrace = input.generationTrace;
    let ritualHold: RitualHold | null = null;
    // Returns a free-reading hold an earlier delivery took but never settled.
    const releaseEarlierRitualHold = async () => {
      if (paidOrSpend || !input.ritualQuota?.store) return;
      await releaseRitualQuotaForOperation(input.ritualQuota.store, operation.ownerUserId, feature, operationId);
    };
    try {
      const checkpoint = input.providerStages
        ? await input.providerStages.claimAttempt(operationId, operation.ownerUserId, input.generationTrace)
        : undefined;
      generationTrace = checkpoint?.generationTrace ?? generationTrace;
      if (checkpoint?.initiate) claimedAttemptId = checkpoint.attemptId;
      if (checkpoint?.state === 'provider_outcome_unknown') {
        log.error({ event: 'provider_outcome_unknown', operationId, feature, attemptId: checkpoint.attemptId, paidCredit });
        // Conservative release policy: ambiguity is terminal for this logical
        // operation and NEVER starts a second provider call. failFinal owns
        // the authoritative credit / Gem refund; the free daily hold the
        // first delivery took is returned too (the user received nothing).
        await releaseEarlierRitualHold();
        if (paidOrSpend) {
          // E-07 (D-32): a paid credit is HELD, never refunded on ambiguity and
          // never retried at the provider. The operation stays processing; the
          // reconcile task / owner recovery consumes it on a stored result or
          // fences and refunds it once due.
          await input.flow.failFinal({
            ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable', creditOutcome: 'unknown',
          });
          log.info({ event: 'paid_credit_held', operationId, feature });
          // The held reading never runs again, so its staged input is not kept.
          await cleanupAfterSuccess();
          return 'paid_held';
        }
        await input.flow.failFinal({ ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' });
        await cleanupAfterSuccess();
        return 'failed';
      }
      if (checkpoint?.state === 'rejected_terminal') {
        // Replay of a definitive output rejection whose terminal write did not
        // finish: settle it the same way, no provider call.
        log.info({ event: 'provider_rejected_terminal_replayed', operationId, feature, errorCode: safeDiagnostic(checkpoint.providerErrorCode) });
        await releaseEarlierRitualHold();
        if (spendReserved && checkpoint.providerErrorCode === 'spend_guard') {
          // D-222 TX-C — a reserved decision next to a spend-guard terminal
          // stage (e.g. written before D-222): released in ONE transaction that
          // re-verifies the terminal stage of the same attempt (no-op stage
          // write); never the legacy restore / refund path.
          await input.flow.failSpendBudgetRejected(
            { ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' },
            budgetRejectPrepare(checkpoint.attemptId),
          );
          await cleanupAfterSuccess();
          return 'failed';
        }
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
        if (paidOrSpend) {
          log.info({ event: 'ritual_quota_skipped_paid_credit', operationId, feature });
        }
        const ritual = input.ritualQuota && !paidOrSpend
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
          const runCoffeeV3 = () =>
            spendReservationScope.run(`reading-operation:${operationId}:coffee-v3`, () => {
              if (!input.ai.coffeeV3) throw new Error('coffee_v3_entry_unavailable');
              return input.ai.coffeeV3({
                operationId,
                identity: operation.ownerUserId,
                language: operation.language,
                intention: operation.coffeeIntention!,
                parentKey: `reading-operation:${operationId}`,
              });
            });
          // D-221 TX-C — a decision-paid reading binds the binding budget
          // reservation to its owner: the spend guard reads the account-deletion
          // barrier first in the SAME transaction (identity never stored).
          // Every other reading is unchanged.
          data = await spendWaitAllowance.run({ remainingMs: READING_SPEND_WAIT_BUDGET_MS }, () =>
            spendReserved ? spendOwnerScope.run(operation.ownerUserId, runCoffeeV3) : runCoffeeV3());
        } else {
          // One shared allowance for this reading's observer / writer / repair:
          // wait only for other requests' OPEN reservations, never past it.
          const runHandle = () => input.ai.handle(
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
          );
          // D-221 TX-C (auditor P1) — every decision-paid coffee path (V2 /
          // legacy included) reserves its budget under the owner scope, so the
          // spend guard reads the account-deletion barrier first. Unchanged
          // for every reading without a reserved spend decision.
          data = await spendWaitAllowance.run({ remainingMs: READING_SPEND_WAIT_BUDGET_MS }, () =>
            spendReserved ? spendOwnerScope.run(operation.ownerUserId, runHandle) : runHandle());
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
        // D-222 TX-C (replaces the D-221 two-transaction mark + release) — a
        // decision-paid reading refused by the spend guard: the refused request
        // never reached the provider (the guard refuses before the request; for
        // Coffee V3 an earlier stage may have run — its cost stays recorded in
        // the spend ledger, nothing is deleted, and the reading is never shown
        // as successful). ONE transaction: operation failed + decision released
        // (existing reading-flow release) + provider stage rejected_terminal.
        //  - the stage is no longer THIS in-flight attempt (a concurrent claim
        //    made it provider_outcome_unknown): nothing written, the outcome is
        //    unknown → held (failFinal creditOutcome 'unknown'), NEVER refunded;
        //  - any other failure: nothing written, thrown → retry;
        //  - account deletion: owner_deleted (outer catch).
        // Legacy / free readings are unchanged.
        if (spendReserved) {
          try {
            await input.flow.failSpendBudgetRejected(
              { ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable' },
              budgetRejectPrepare(claimedAttemptId),
            );
          } catch (rejectError) {
            if (!(rejectError instanceof ProviderStageNotRejectableError)) throw rejectError;
            log.error({ event: 'spend_guard_reject_not_atomic', operationId, feature, observed: safeDiagnostic(rejectError.observedState) });
            await input.flow.failFinal({
              ownerUserId: operation.ownerUserId, operationId, failureCode: 'unavailable', creditOutcome: 'unknown',
            });
            await cleanupAfterSuccess();
            return 'paid_held';
          }
          await cleanupAfterSuccess();
          return 'failed';
        }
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
      if (error instanceof CoffeeSpendHeldError) {
        // D-213 — late success of a held spend decision (no fence): the result
        // is durable (delivery evidence); the operation is not made ready and
        // the decision is not committed here. No retry, no provider call.
        log.info({ event: 'coffee_spend_held_late_result', operationId, feature });
        await cleanupAfterSuccess();
        return 'paid_held';
      }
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
    // E-07 — the paid operation was refunded and fenced: a late delivery stops
    // here, with no retry, no refund and no completion.
    if (findFencedError(error)) {
      log.info({ event: 'paid_operation_fenced', operationId, feature });
      return 'failed';
    }
    if (error instanceof PaidCreditInconsistent) return 'paid_inconsistent';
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

function findFencedError(error: unknown): ReadingFencedError | null {
  let current: unknown = error;
  for (let i = 0; i < 6 && current != null; i++) {
    if (current instanceof ReadingFencedError) return current;
    current = current instanceof Error ? current.cause : null;
  }
  return null;
}
