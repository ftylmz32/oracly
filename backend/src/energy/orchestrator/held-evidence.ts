/**
 * D-210 §5 — PERSISTENT evidence model for held spend decisions, and a
 * read-only classifier of legacy reading-entitlement holds.
 *
 * LOCAL INFRASTRUCTURE ONLY: not routed, no scheduler, no worker is enabled.
 * Nothing in this module writes.
 *
 * Evidence is derived ONLY from server-persisted records (never from a
 * client, never from time):
 *  - `readingOperations/{operationId}` (status, owner, resultId);
 *  - `readingOperationResults/{operationId}` (the stored result);
 *  - `readingProviderStages/{operationId}` (provider checkpoint state).
 *
 * Rules (first match wins):
 *   operation record missing                  → unknown  (no new balance / right)
 *   operation foreign / unparsable            → unknown
 *   provider stage of another owner           → unknown
 *   stage `provider_outcome_unknown`          → unknown
 *   stage `in_flight`                         → unknown  (stricter than the brief: a call may be running)
 *   operation `waiting` / `processing`        → unknown  (not finished)
 *   `ready` + matching stored result          → delivered      (supports consume only)
 *   `ready` without a matching stored result  → unknown
 *   `failed` + a stored result                → unknown  (contradiction)
 *   `failed`, no stored result                → not_delivered  (supports refund only)
 *
 * The age of a hold / an expired TTL is NEVER evidence: no rule reads a
 * timestamp. `unknown` keeps a held decision held.
 */
import type { FirestoreDocRefLike, FirestoreDocSnapshotLike, FirestoreLike } from '../../billing/entitlement-repository.js';
import { parseStoredRecord } from '../../reading/operation-model.js';
import { readingDocId } from '../../reading/reading-entitlement-ids.js';
import {
  LEGACY_ENTITLEMENT_COLLECTIONS as READING_ENTITLEMENT_COLLECTIONS,
  READING_OPERATIONS_COLLECTION,
} from './spend-operation-binding.js';

/** Mirrors the literal collection of reading/reading-credit-ledger.ts (drift-tested). */
export const READING_OPERATION_RESULTS_COLLECTION = 'readingOperationResults';
/** Mirrors the private collection of reading/provider-stage-repository.ts (drift-tested). */
export const READING_PROVIDER_STAGES_COLLECTION = 'readingProviderStages';

export type HeldEvidenceOutcome = 'delivered' | 'not_delivered' | 'unknown';

export type HeldEvidenceBasis =
  | 'operation_missing'
  | 'operation_foreign_or_unparsable'
  | 'stage_foreign'
  | 'provider_outcome_unknown'
  | 'provider_in_flight'
  | 'operation_in_progress'
  | 'ready_with_result'
  | 'ready_without_result'
  | 'failed_with_result'
  | 'failed_not_delivered';

export type DerivedHeldEvidence = Readonly<{
  outcome: HeldEvidenceOutcome;
  basis: HeldEvidenceBasis;
  /**
   * Only with an explicit `HeldEvidenceWindow`: true once the evidence window
   * has elapsed since the hold. INFORMATIONAL — it never changes `outcome`
   * (an elapsed window / TTL is not evidence). null without a window.
   */
  windowElapsed: boolean | null;
}>;

/**
 * D-210 Economy SLA proposal (PO decision pending, nothing applied): the
 * caller may pass the evidence window as a parameter. There is NO default.
 */
export type HeldEvidenceWindow = Readonly<{ evidenceWindowMs: number; heldAtMs: number; nowMs: number }>;

function windowElapsedOf(window: HeldEvidenceWindow | undefined): boolean | null {
  if (window === undefined) return null;
  const ok = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!window || !ok(window.evidenceWindowMs) || window.evidenceWindowMs < 1 || !ok(window.heldAtMs) || !ok(window.nowMs)) {
    throw new Error('held_evidence_window_invalid');
  }
  return window.nowMs - window.heldAtMs >= window.evidenceWindowMs;
}

/** A read function: `(ref) => tx.get(ref)` inside a transaction, `(ref) => ref.get()` outside. */
export type EvidenceReader = (ref: FirestoreDocRefLike) => Promise<FirestoreDocSnapshotLike>;

/** Reads only (operation, then result, then provider stage). See the module rules. */
export async function deriveHeldEvidence(
  read: EvidenceReader,
  firestore: FirestoreLike,
  subject: Readonly<{ identityKey: string; operationId: string }>,
  window?: HeldEvidenceWindow,
): Promise<DerivedHeldEvidence> {
  const windowElapsed = windowElapsedOf(window);
  const evidence = (outcome: HeldEvidenceOutcome, basis: HeldEvidenceBasis): DerivedHeldEvidence =>
    Object.freeze({ outcome, basis, windowElapsed });
  const { identityKey, operationId } = subject;
  const opSnap = await read(firestore.collection(READING_OPERATIONS_COLLECTION).doc(operationId));
  if (!opSnap.exists) return evidence('unknown', 'operation_missing');
  const record = parseStoredRecord(opSnap.data());
  if (!record || record.ownerUserId !== identityKey || record.operationId !== operationId) {
    return evidence('unknown', 'operation_foreign_or_unparsable');
  }
  const resultSnap = await read(firestore.collection(READING_OPERATION_RESULTS_COLLECTION).doc(operationId));
  const stageSnap = await read(firestore.collection(READING_PROVIDER_STAGES_COLLECTION).doc(operationId));
  const stage = stageSnap.exists ? stageSnap.data() : undefined;
  if (stage && typeof stage.ownerUserId === 'string' && stage.ownerUserId !== identityKey) {
    return evidence('unknown', 'stage_foreign');
  }
  if (stage?.state === 'provider_outcome_unknown') return evidence('unknown', 'provider_outcome_unknown');
  if (stage?.state === 'in_flight') return evidence('unknown', 'provider_in_flight');
  if (record.status === 'waiting' || record.status === 'processing') return evidence('unknown', 'operation_in_progress');
  const result = resultSnap.exists ? resultSnap.data() : undefined;
  if (record.status === 'ready') {
    const matches = !!result && result.ownerUserId === identityKey && result.operationId === operationId
      && result.readingType === record.readingType && typeof record.resultId === 'string'
      && record.resultId.length > 0 && result.resultId === record.resultId;
    return matches ? evidence('delivered', 'ready_with_result') : evidence('unknown', 'ready_without_result');
  }
  // failed
  if (resultSnap.exists) return evidence('unknown', 'failed_with_result');
  return evidence('not_delivered', 'failed_not_delivered');
}

// ---------------------------------------------------------------- legacy reading-entitlement holds (read only)

/**
 * D-210 §5 — classification of ONE legacy `readingEntitlementHolds` document
 * (e.g. a hold stuck before the R5 read-before-write fix). READ ONLY: no
 * migration, no bulk refund, no data fix, no counting; it never writes and
 * never decides. A `refund_candidate` is a report for a PO decision only.
 */
export type LegacyHoldClass =
  | 'not_found'
  | 'invalid'
  | 'not_held'
  | 'no_operation_keep'
  | 'delivered_keep'
  | 'refund_candidate'
  | 'unknown_keep';

export type LegacyHoldClassification = Readonly<{
  holdId: string;
  classification: LegacyHoldClass;
  basis: HeldEvidenceBasis | 'hold_missing' | 'hold_invalid' | 'hold_closed' | 'hold_without_operation';
  /** `readingEntitlementByOperation` points at this hold for the same owner. */
  operationBound: boolean;
  /** The owner's open list still names the hold's source request. */
  openListed: boolean;
}>;

const LEGACY_HOLD_ID = /^[A-Za-z0-9_-]{1,128}$/;
const OPERATION_ID = /^[a-f0-9]{32}$/;

/** Plain reads (no transaction, no write). One hold per call; never a scan. */
export async function classifyLegacyEntitlementHold(
  firestore: FirestoreLike,
  holdId: string,
): Promise<LegacyHoldClassification> {
  if (typeof holdId !== 'string' || !LEGACY_HOLD_ID.test(holdId)) throw new Error('legacy_hold_id_invalid');
  const read: EvidenceReader = (ref) => ref.get();
  const result = (
    classification: LegacyHoldClass,
    basis: LegacyHoldClassification['basis'],
    operationBound = false,
    openListed = false,
  ): LegacyHoldClassification => Object.freeze({ holdId, classification, basis, operationBound, openListed });

  const holdSnap = await read(firestore.collection(READING_ENTITLEMENT_COLLECTIONS.holds).doc(holdId));
  if (!holdSnap.exists) return result('not_found', 'hold_missing');
  const hold = holdSnap.data();
  if (!hold || typeof hold.ownerUserId !== 'string' || hold.ownerUserId.length === 0
    || (hold.feature !== 'coffee' && hold.feature !== 'palm') || typeof hold.sourceRequestId !== 'string') {
    return result('invalid', 'hold_invalid');
  }
  if (hold.state !== 'held') return result('not_held', 'hold_closed');
  const owner = hold.ownerUserId;
  // Same id derivation as the ledger's open list (`readingDocId(ownerUserId)`).
  const openSnap = await read(firestore.collection(READING_ENTITLEMENT_COLLECTIONS.open).doc(readingDocId(owner)));
  const items = openSnap.exists ? openSnap.data()?.items : undefined;
  const openListed = Array.isArray(items) && items.some((item) => !!item && typeof item === 'object'
    && (item as Record<string, unknown>).sourceRequestId === hold.sourceRequestId);
  const operationId = typeof hold.operationId === 'string' && OPERATION_ID.test(hold.operationId) ? hold.operationId : null;
  if (operationId === null) return result('no_operation_keep', 'hold_without_operation', false, openListed);
  const pointer = await read(firestore.collection(READING_ENTITLEMENT_COLLECTIONS.byOperation).doc(operationId));
  const operationBound = pointer.exists && pointer.data()?.holdId === holdId && pointer.data()?.ownerUserId === owner;
  const derived = await deriveHeldEvidence(read, firestore, { identityKey: owner, operationId });
  if (derived.outcome === 'delivered') return result('delivered_keep', derived.basis, operationBound, openListed);
  if (derived.outcome === 'not_delivered') return result('refund_candidate', derived.basis, operationBound, openListed);
  return result('unknown_keep', derived.basis, operationBound, openListed);
}
