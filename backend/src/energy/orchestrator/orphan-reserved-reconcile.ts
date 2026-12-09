/**
 * D-222 E1 / KİLİT 1 — evidence-based reconciliation of a RESERVED spend
 * decision whose reading operation already ended without a settlement
 * (e.g. failed next to a still-reserved decision, or ready without a commit).
 *
 * LOCAL ONLY: no route, no scheduler, no Cloud Run job; the batch worker
 * factory works only inside the local test runner context
 * (`test_factory_not_allowed` elsewhere). Nothing here is enabled.
 *
 * E1 — provider evidence classes (server-persisted records only; time / TTL
 * is NEVER evidence — a missing provider stage alone proves nothing because
 * stages expire):
 *   not_started        the provider call provably never started:
 *                        no stage AND the operation was never claimed
 *                        (`executionStartedAtMs` null), OR
 *                        no stage AND both spend scopes of the operation show
 *                        0 admitted requests AND a spend guard is installed, OR
 *                        stage rejected_terminal / spend_guard with
 *                        `spendScopeRequestsAtReject` 0
 *   started            stage in_flight (a call may be running)
 *   succeeded          operation ready + matching stored result
 *   failed_definitive  stage rejected_terminal (any other code) or
 *                        rejected_retryable with its budget exhausted, no
 *                        stored result, operation failed
 *   unknown            provider_outcome_unknown, provider output not
 *                        delivered, no stage but admitted requests (or no
 *                        guard), failed + stored result, ready without a
 *                        matching result, foreign / unparsable stage
 *   record_missing     the operation record is missing / foreign / unparsable
 *
 * KİLİT 1 — one candidate (identity + operation) per call:
 *   decision not reserved           → nothing (`not_reserved` / `still_held`)
 *   operation failed + not_started | failed_definitive
 *                                   → refund: the EXISTING reading-flow
 *                                     release (`binding.settle`, disposition
 *                                     refund, operation unchanged) with the
 *                                     evidence RE-READ in the same transaction
 *                                     (`alsoWithin`, read only): changed
 *                                     evidence → nothing written
 *   operation ready + succeeded     → consumption completed (commit, same rule)
 *   anything else                   → nothing (`still_reserved`); never a new
 *                                     balance, never a new right, never a
 *                                     second payment.
 * A held decision is not touched here (held-reconcile-worker / operator).
 */
import type {
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../../billing/entitlement-repository.js';
import { findAccountDeletedError } from '../../account/deletion-barrier.js';
import { spendScopeHash } from '../../ai/spend-guard.js';
import { parseStoredRecord, type ReadingOperationRecord } from '../../reading/operation-model.js';
import type { PaidReadingSettleInput } from '../../reading/paid-reading-settlement.js';
import { READING_OPERATION_RESULTS_COLLECTION, READING_PROVIDER_STAGES_COLLECTION } from './held-evidence.js';
import { HELD_RECONCILE_MAX_BATCH } from './held-reconcile-worker.js';
import { SpendError, spendTestContextActive } from './spend-decision-model.js';
import { READING_OPERATIONS_COLLECTION } from './spend-operation-binding.js';

/** Mirrors the private collection of ai/spend-guard.ts (per-operation spend totals). */
export const AI_SPEND_SCOPES_COLLECTION = 'aiSpendScopes';

export type ProviderEvidenceClass =
  | 'not_started'
  | 'started'
  | 'succeeded'
  | 'failed_definitive'
  | 'unknown'
  | 'record_missing';

export type ProviderEvidence = Readonly<{ class: ProviderEvidenceClass; basis: string }>;

/** The spend scopes of one coffee operation (V3 worker scope, V2 / legacy parent key). */
export function coffeeOperationSpendScopes(operationId: string): readonly string[] {
  return Object.freeze([`reading-operation:${operationId}:coffee-v3`, `reading-operation:${operationId}`]);
}

type Reader = (ref: FirestoreDocRefLike) => Promise<FirestoreDocSnapshotLike>;

function evidence(cls: ProviderEvidenceClass, basis: string): ProviderEvidence {
  return Object.freeze({ class: cls, basis });
}

/**
 * Reads only (operation → result → stage → spend scopes when the stage is
 * missing). `read` is `(ref) => tx.get(ref)` inside a transaction.
 */
export async function readProviderEvidence(
  read: Reader,
  firestore: FirestoreLike,
  subject: Readonly<{ identityKey: string; operationId: string }>,
  options: Readonly<{ spendGuardInstalled: boolean }>,
): Promise<ProviderEvidence> {
  const { identityKey, operationId } = subject;
  const opSnap = await read(firestore.collection(READING_OPERATIONS_COLLECTION).doc(operationId));
  if (!opSnap.exists) return evidence('record_missing', 'operation_missing');
  const op = parseStoredRecord(opSnap.data());
  if (!op || op.ownerUserId !== identityKey || op.operationId !== operationId) {
    return evidence('record_missing', 'operation_foreign_or_unparsable');
  }
  const resultSnap = await read(firestore.collection(READING_OPERATION_RESULTS_COLLECTION).doc(operationId));
  const stageSnap = await read(firestore.collection(READING_PROVIDER_STAGES_COLLECTION).doc(operationId));
  const result = resultSnap.exists ? resultSnap.data() : undefined;
  const stage = stageSnap.exists ? stageSnap.data() : undefined;
  if (stage && typeof stage.ownerUserId === 'string' && stage.ownerUserId !== identityKey) {
    return evidence('unknown', 'stage_foreign');
  }
  if (op.status === 'ready') {
    const matches = !!result && result.ownerUserId === identityKey && result.operationId === operationId &&
      result.readingType === op.readingType && typeof op.resultId === 'string' && op.resultId.length > 0 &&
      result.resultId === op.resultId;
    return matches ? evidence('succeeded', 'ready_with_result') : evidence('unknown', 'ready_without_result');
  }
  if (result) return evidence('unknown', 'result_without_ready');
  if (stage) {
    const state = stage.state;
    if (state === 'in_flight') return evidence('started', 'provider_in_flight');
    if (state === 'provider_outcome_unknown') return evidence('unknown', 'provider_outcome_unknown');
    if (state === 'provider_completed' || state === 'persisted') return evidence('unknown', 'provider_output_not_delivered');
    if (state === 'rejected_terminal') {
      if (stage.providerErrorCode === 'spend_guard' && stage.spendScopeRequestsAtReject === 0) {
        return evidence('not_started', 'budget_refused_no_request');
      }
      return op.status === 'failed'
        ? evidence('failed_definitive', 'rejected_terminal')
        : evidence('unknown', 'rejected_terminal_open_operation');
    }
    if (state === 'rejected_retryable') {
      const count = typeof stage.attemptCount === 'number' ? stage.attemptCount : 1;
      const max = typeof stage.maxAttempts === 'number' ? stage.maxAttempts : count;
      return count >= max && op.status === 'failed'
        ? evidence('failed_definitive', 'rejected_retryable_exhausted')
        : evidence('unknown', 'rejected_retryable_open');
    }
    return evidence('unknown', 'stage_unparsable');
  }
  // No stage: TTL may have removed it — never evidence on its own.
  if (op.executionStartedAtMs == null) return evidence('not_started', 'never_claimed');
  if (!options.spendGuardInstalled) return evidence('unknown', 'no_stage_no_guard');
  let requests = 0;
  for (const scope of coffeeOperationSpendScopes(operationId)) {
    const n = (await read(firestore.collection(AI_SPEND_SCOPES_COLLECTION).doc(spendScopeHash(scope)))).data()?.requests;
    if (typeof n !== 'number' || !Number.isFinite(n)) continue;
    requests += n;
  }
  return requests === 0
    ? evidence('not_started', 'no_stage_no_request')
    : evidence('unknown', 'no_stage_requests_admitted');
}

export type OrphanReservedOutcome =
  | 'released'
  | 'committed'
  | 'still_reserved'
  | 'still_held'
  | 'not_reserved'
  | 'record_missing';

export type OrphanReservedResult = Readonly<{ outcome: OrphanReservedOutcome; evidence: ProviderEvidence | null }>;

export type OrphanReconcileDeps = Readonly<{
  firestore: FirestoreLike;
  /** The reading-flow settlement of the binding (`bindPaidReadingSettlement`). */
  settle: (input: PaidReadingSettleInput) => Promise<ReadingOperationRecord | null>;
  /** Stored decision state of THIS identity / operation; null when none (held-support.readDecisionState). */
  decisionState: (subject: { identityKey: string; operationId: string }) => Promise<string | null>;
  /** True only when every provider request of the service goes through a spend guard. */
  spendGuardInstalled: boolean;
}>;

/** The evidence read in the settlement transaction no longer supports the step: nothing written. */
class EvidenceChanged extends Error {
  constructor() {
    super('orphan_reserved_evidence_changed');
    this.name = 'EvidenceChanged';
  }
}

const REFUNDABLE: ReadonlySet<ProviderEvidenceClass> = new Set(['not_started', 'failed_definitive']);

/** KİLİT 1 — one candidate. See the module rules. */
export async function reconcileOrphanReserved(
  deps: OrphanReconcileDeps,
  subject: Readonly<{ identityKey: string; operationId: string }>,
): Promise<OrphanReservedResult> {
  if (!deps || !deps.firestore || typeof deps.settle !== 'function' || typeof deps.decisionState !== 'function' ||
      typeof deps.spendGuardInstalled !== 'boolean') {
    throw new SpendError('not_configured');
  }
  const identityKey = subject?.identityKey;
  const operationId = subject?.operationId;
  if (typeof identityKey !== 'string' || identityKey.length === 0 || typeof operationId !== 'string' ||
      !/^[a-f0-9]{32}$/.test(operationId)) {
    throw new SpendError('invalid_input');
  }
  const state = await deps.decisionState({ identityKey, operationId });
  if (state === 'held_unknown') return Object.freeze({ outcome: 'still_held', evidence: null });
  if (state !== 'reserved') return Object.freeze({ outcome: 'not_reserved', evidence: null });
  const options = { spendGuardInstalled: deps.spendGuardInstalled };
  const plain = await readProviderEvidence((ref) => ref.get(), deps.firestore, { identityKey, operationId }, options);
  if (plain.class === 'record_missing') return Object.freeze({ outcome: 'record_missing', evidence: plain });
  const opStatus = parseStoredRecord(
    (await deps.firestore.collection(READING_OPERATIONS_COLLECTION).doc(operationId).get()).data(),
  )?.status;
  let disposition: 'consume' | 'refund' | null = null;
  if (opStatus === 'ready' && plain.class === 'succeeded') disposition = 'consume';
  if (opStatus === 'failed' && REFUNDABLE.has(plain.class)) disposition = 'refund';
  if (disposition === null) return Object.freeze({ outcome: 'still_reserved', evidence: plain });
  const expected = disposition;
  const recheck = async (tx: FirestoreTransactionLike) => {
    const again = await readProviderEvidence((ref) => tx.get(ref), deps.firestore, { identityKey, operationId }, options);
    const ok = expected === 'consume' ? again.class === 'succeeded' : REFUNDABLE.has(again.class);
    if (!ok) throw new EvidenceChanged();
    return Object.freeze({ apply: () => undefined });
  };
  let settled: ReadingOperationRecord | null;
  try {
    settled = await deps.settle({
      ownerUserId: identityKey,
      operationId,
      disposition: expected,
      // The operation already carries its final state: it is not changed.
      apply: (current) => {
        if (expected === 'refund' && current.status !== 'failed') throw new EvidenceChanged();
        if (expected === 'consume' && current.status !== 'ready') throw new EvidenceChanged();
        return current;
      },
      alsoWithin: recheck,
    });
  } catch (error) {
    if (findAccountDeletedError(error)) throw error;
    if (error instanceof EvidenceChanged) return Object.freeze({ outcome: 'still_reserved', evidence: plain });
    if (error instanceof SpendError) {
      if (error.code === 'reservation_held') return Object.freeze({ outcome: 'still_held', evidence: plain });
      if (error.code === 'reservation_released' || error.code === 'reservation_committed') {
        return Object.freeze({ outcome: 'not_reserved', evidence: plain });
      }
    }
    throw error;
  }
  if (!settled) return Object.freeze({ outcome: 'not_reserved', evidence: plain });
  return Object.freeze({ outcome: expected === 'consume' ? 'committed' : 'released', evidence: plain });
}

// ---------------------------------------------------------------- bounded local worker

export type OrphanReservedCandidate = Readonly<{ candidateId: string; identityKey: string; operationId: string }>;

/** Lists candidates strictly after `afterCandidateId`, ascending, at most `limit` (injected). */
export type OrphanReservedCandidateSource = (
  afterCandidateId: string | null,
  limit: number,
) => Promise<readonly OrphanReservedCandidate[]>;

export type OrphanReservedItem = Readonly<{
  candidateId: string;
  outcome: OrphanReservedOutcome | 'skipped_deleted' | 'failed';
  evidence: ProviderEvidenceClass | null;
  code: string | null;
}>;

export type OrphanReservedReport = Readonly<{
  scanned: number;
  items: readonly OrphanReservedItem[];
  nextCursor: string | null;
}>;

export type OrphanReservedReconcileWorker = Readonly<{
  runBatch(input: { limit: number; afterCandidateId?: string | null }): Promise<OrphanReservedReport>;
}>;

const CANDIDATE_ID = /^[A-Za-z0-9:_-]{1,128}$/;

/**
 * LOCAL bounded worker (same contract as runHeldReconcileBatch): limit
 * 1..HELD_RECONCILE_MAX_BATCH, deterministic ascending scan after the cursor,
 * de-duplicated, every candidate in its OWN transaction, one failure never
 * stops the batch. Refused outside the local test runner context: no
 * scheduler and no production candidate source exist.
 */
export function createOrphanReservedReconcileWorker(
  deps: OrphanReconcileDeps & { candidates: OrphanReservedCandidateSource },
): OrphanReservedReconcileWorker {
  if (!spendTestContextActive()) throw new SpendError('test_factory_not_allowed');
  if (!deps || typeof deps.candidates !== 'function') throw new SpendError('not_configured');
  const { candidates: source, ...rest } = deps;
  return Object.freeze({
    runBatch: async (input: { limit: number; afterCandidateId?: string | null }): Promise<OrphanReservedReport> => {
      const limit = input?.limit;
      const after = input?.afterCandidateId ?? null;
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > HELD_RECONCILE_MAX_BATCH) {
        throw new SpendError('invalid_input');
      }
      if (after !== null && (typeof after !== 'string' || !CANDIDATE_ID.test(after))) throw new SpendError('invalid_input');
      const listed = await source(after, limit);
      if (!Array.isArray(listed)) throw new SpendError('unavailable');
      const seen = new Set<string>();
      const list = listed
        .filter((c): c is OrphanReservedCandidate => !!c && typeof c.candidateId === 'string' &&
          CANDIDATE_ID.test(c.candidateId) && (after === null || c.candidateId > after))
        .filter((c) => (seen.has(c.candidateId) ? false : (seen.add(c.candidateId), true)))
        .sort((a, b) => (a.candidateId < b.candidateId ? -1 : a.candidateId > b.candidateId ? 1 : 0))
        .slice(0, limit);
      const items: OrphanReservedItem[] = [];
      for (const c of list) {
        try {
          const r = await reconcileOrphanReserved(rest, { identityKey: c.identityKey, operationId: c.operationId });
          items.push(Object.freeze({ candidateId: c.candidateId, outcome: r.outcome, evidence: r.evidence?.class ?? null, code: null }));
        } catch (error) {
          if (findAccountDeletedError(error)) {
            items.push(Object.freeze({ candidateId: c.candidateId, outcome: 'skipped_deleted' as const, evidence: null, code: 'account_deleted' }));
            continue;
          }
          const code = error instanceof SpendError ? error.code : 'unavailable';
          items.push(Object.freeze({ candidateId: c.candidateId, outcome: 'failed' as const, evidence: null, code }));
        }
      }
      const nextCursor = list.length === limit ? list[list.length - 1].candidateId : null;
      return Object.freeze({ scanned: list.length, items: Object.freeze(items), nextCursor });
    },
  });
}
