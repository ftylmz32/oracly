/**
 * D-211 §4 — readiness of the held handling: SLA parameters, a user-visible
 * read-only status and the operator review-queue record DESIGN.
 *
 * D-213 (PO-2 / PO-4 / PO-5 approved; LOCAL, no route, no scheduler, no
 * production worker / operator): the DURABLE held review record
 * `spendHeldReviews/{decisionId}` (schemaVersion 2) is written by the
 * orchestrator in the SAME transaction as the first held transition and
 * closed in the same transaction as the decision's resolution. Its
 * `firstHeldAtMs` is server time, fixed at the first write and NEVER changed
 * (a repeated hold, a retry or a caller clock never resets it). The 1 h /
 * 72 h / 5 d deadlines are derived from it. This module only builds, parses
 * and reads; the orchestrator performs the writes.
 *
 * The SLA values are OPERATIONAL TARGETS (PO D-211 §4), never an authority:
 * an elapsed target never refunds, never consumes and never changes a
 * decision. Only live persisted evidence (held-evidence.ts), a final
 * fortune-ledger outcome (PO-4) or the operator-run controlled refund after
 * the 5-day window (PO-5 (b), separate policy exception) settles a held
 * decision. The record snapshot is information: it never yields delivered /
 * not_delivered.
 */
import type { FirestoreLike, FirestoreTransactionLike } from '../../billing/entitlement-repository.js';
import {
  deriveHeldEvidence,
  READING_OPERATION_RESULTS_COLLECTION,
  READING_PROVIDER_STAGES_COLLECTION,
  type EvidenceReader,
  type HeldEvidenceBasis,
} from './held-evidence.js';
import {
  decisionIdFor,
  parseDecision,
  requireIdentityKey,
  requireOperationId,
  SPEND_DECISIONS,
  spendCorrupt,
  SpendError,
  type DecisionDoc,
} from './spend-decision-model.js';
import { READING_OPERATIONS_COLLECTION } from './spend-operation-binding.js';

/** Durable held review records (D-213 writer: the orchestrator, same transaction as the hold). */
export const SPEND_HELD_REVIEWS = 'spendHeldReviews';

/**
 * D-213 — IDENTITY-FREE commercial risk counter of controlled refunds
 * (`{yyyy-mm-dd}_{readingKind}_{sourceKind}`, UTC day): the provider may
 * already have produced a cost. No identity, no decision id; it is NOT part of
 * the owner sweep and survives an account deletion.
 */
export const SPEND_COMMERCIAL_RISK = 'spendCommercialRisk';

export type HeldSlaParams = Readonly<{
  /** Automatic reconciliation target (PO: at most 1 hour). */
  autoReconcileMs: number;
  /** Manual review target (PO: at most 72 hours). */
  manualReviewMs: number;
  /** Evidence review window (PO: 5 days). */
  evidenceWindowMs: number;
}>;

const HOUR_MS = 3_600_000;

/** PO D-211 §4 operational targets (parameters only, no authority). */
export const PO_D211_HELD_SLA_TARGETS: HeldSlaParams = Object.freeze({
  autoReconcileMs: 1 * HOUR_MS,
  manualReviewMs: 72 * HOUR_MS,
  // 5 days = 120 hours.
  evidenceWindowMs: 120 * HOUR_MS,
});

export type HeldSlaAssessment = Readonly<{
  /** The automatic reconciliation target has passed while still held. */
  autoWindowElapsed: boolean;
  /** Informational: hand over to manual review (support / operator queue). */
  escalateToManual: boolean;
  /** Informational: the manual review target has passed (SLA breach to report). */
  manualDeadlineElapsed: boolean;
  /** Informational: the evidence review window has passed. */
  windowElapsed: boolean;
  /** Always false: no SLA value authorizes a refund or a consumption. */
  authorizesSettlement: false;
}>;

function checkSla(params: HeldSlaParams): HeldSlaParams {
  const ok = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
  if (!params || !ok(params.autoReconcileMs) || !ok(params.manualReviewMs) || !ok(params.evidenceWindowMs)
    || params.autoReconcileMs > params.manualReviewMs || params.manualReviewMs > params.evidenceWindowMs) {
    throw new Error('held_sla_invalid');
  }
  return params;
}

const isEpoch = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Pure: elapsed targets of one hold. Never an instruction to settle. */
export function assessHeldSla(params: HeldSlaParams, at: Readonly<{ heldAtMs: number; nowMs: number }>): HeldSlaAssessment {
  const sla = checkSla(params);
  if (!at || !isEpoch(at.heldAtMs) || !isEpoch(at.nowMs)) throw new Error('held_sla_invalid');
  const age = Math.max(0, at.nowMs - at.heldAtMs);
  const autoWindowElapsed = age >= sla.autoReconcileMs;
  return Object.freeze({
    autoWindowElapsed,
    escalateToManual: autoWindowElapsed,
    manualDeadlineElapsed: age >= sla.manualReviewMs,
    windowElapsed: age >= sla.evidenceWindowMs,
    authorizesSettlement: false as const,
  });
}

// ---------------------------------------------------------------- operator review queue (DESIGN)

/**
 * Review-queue record `spendHeldReviews/{decisionId}` — IDENTITY-FREE: no
 * identityKey, no operationId, no uid-derived value except the decision id
 * (a sha256 the operator resolves through the decision document, which the
 * owner sweep deletes with the account; an orphan record then resolves to
 * `not_found` and is closed). No personal or provider content.
 */
export type HeldReviewRecord = Readonly<{
  schemaVersion: 1;
  decisionId: string;
  readingKind: string;
  kind: DecisionDoc['kind'];
  adapterId: DecisionDoc['adapterId'];
  heldAtMs: number;
  enqueuedAtMs: number;
  autoDueAtMs: number;
  manualDueAtMs: number;
  evidenceWindowEndsAtMs: number;
  evidenceBasis: HeldEvidenceBasis;
  status: 'open';
}>;

/** Pure builder (nothing writes it this round). Only for a held decision. */
export function buildHeldReviewRecord(
  decision: DecisionDoc,
  params: HeldSlaParams,
  evidenceBasis: HeldEvidenceBasis,
  nowMs: number,
): HeldReviewRecord {
  const sla = checkSla(params);
  if (!decision || decision.state !== 'held_unknown' || !isEpoch(decision.heldAtMs) || !isEpoch(nowMs)) {
    throw new Error('held_review_invalid');
  }
  const heldAtMs = decision.heldAtMs;
  return Object.freeze({
    schemaVersion: 1 as const,
    decisionId: decision.decisionId,
    readingKind: decision.readingKind,
    kind: decision.kind,
    adapterId: decision.adapterId,
    heldAtMs,
    enqueuedAtMs: nowMs,
    autoDueAtMs: heldAtMs + sla.autoReconcileMs,
    manualDueAtMs: heldAtMs + sla.manualReviewMs,
    evidenceWindowEndsAtMs: heldAtMs + sla.evidenceWindowMs,
    evidenceBasis,
    status: 'open' as const,
  });
}

// ---------------------------------------------------------------- D-213 durable held review record

/** PO D-213 §2 deadlines (same values as the D-211 targets; derived from `firstHeldAtMs`). */
export const PO_D213_HELD_DEADLINES: HeldSlaParams = PO_D211_HELD_SLA_TARGETS;

/** D-213 scope of hold / ledger sync / controlled refund: Oracle Energy and the fortune pack only. */
export type HeldSourceKind = 'energy' | 'fortune_pack';

/** Source kind of a decision inside the D-213 scope; null → out of scope (reading commerce, free rights, deep tarot). */
export function heldSourceKindOf(decision: Pick<DecisionDoc, 'kind' | 'adapterId'>): HeldSourceKind | null {
  if (decision.kind === 'energy') return 'energy';
  if (decision.kind === 'protected' && decision.adapterId === 'fortune_pack') return 'fortune_pack';
  return null;
}

/** Information only (never evidence): what the persisted records showed at the first hold. */
export type HeldReviewSnapshot = Readonly<{
  evidenceBasisAtHold: HeldEvidenceBasis;
  stageStateAtHold: string | null;
  stageAttemptCountAtHold: number | null;
  operationStatusAtHold: string | null;
  resultPresentAtHold: boolean;
}>;

/** Closure of a durable record; the free-text reason is NEVER here (only on the owner-bound recovery). */
export type HeldReviewClosure = Readonly<Record<string, unknown> & {
  type: 'evidence' | 'operator' | 'ledger_sync' | 'controlled_refund';
  decidedAtMs: number;
}>;

export type HeldDurableRecord = Readonly<{
  schemaVersion: 2;
  decisionId: string;
  readingKind: string;
  kind: DecisionDoc['kind'];
  adapterId: DecisionDoc['adapterId'];
  sourceKind: HeldSourceKind;
  sourceUnits: number;
  /** Server time of the FIRST held transition; never changes. */
  firstHeldAtMs: number;
  enqueuedAtMs: number;
  autoDueAtMs: number;
  manualDueAtMs: number;
  evidenceWindowEndsAtMs: number;
  snapshot: HeldReviewSnapshot;
  status: 'open' | 'closed';
  closure: HeldReviewClosure | null;
}>;

const HELD_RECORD_KEYS: ReadonlySet<string> = new Set([
  'schemaVersion', 'decisionId', 'readingKind', 'kind', 'adapterId', 'sourceKind', 'sourceUnits', 'firstHeldAtMs',
  'enqueuedAtMs', 'autoDueAtMs', 'manualDueAtMs', 'evidenceWindowEndsAtMs', 'snapshot', 'status', 'closure',
]);

export function heldReviewRef(store: FirestoreLike, decisionId: string) {
  return store.collection(SPEND_HELD_REVIEWS).doc(decisionId);
}

/**
 * Reads only (operation, result, provider stage): the snapshot stored with the
 * first hold. Information for the review queue; never consulted as evidence.
 */
export async function readHeldSnapshot(
  read: EvidenceReader,
  store: FirestoreLike,
  subject: Readonly<{ identityKey: string; operationId: string }>,
): Promise<HeldReviewSnapshot> {
  const derived = await deriveHeldEvidence(read, store, subject);
  const opSnap = await read(store.collection(READING_OPERATIONS_COLLECTION).doc(subject.operationId));
  const op = opSnap.exists ? opSnap.data() : undefined;
  const stageSnap = await read(store.collection(READING_PROVIDER_STAGES_COLLECTION).doc(subject.operationId));
  const stage = stageSnap.exists ? stageSnap.data() : undefined;
  const resultSnap = await read(store.collection(READING_OPERATION_RESULTS_COLLECTION).doc(subject.operationId));
  const ownOp = !!op && op.ownerUserId === subject.identityKey;
  const ownStage = !!stage && (typeof stage.ownerUserId !== 'string' || stage.ownerUserId === subject.identityKey);
  return Object.freeze({
    evidenceBasisAtHold: derived.basis,
    stageStateAtHold: ownStage && typeof stage?.state === 'string' ? stage.state : null,
    stageAttemptCountAtHold: ownStage && isEpoch(stage?.attemptCount) ? stage.attemptCount as number : null,
    operationStatusAtHold: ownOp && typeof op?.status === 'string' ? op.status : null,
    resultPresentAtHold: resultSnap.exists,
  });
}

/** Pure builder of the FIRST durable record of a held decision (deadlines from `firstHeldAtMs`). */
export function buildHeldDurableRecord(
  decision: DecisionDoc,
  source: Readonly<{ sourceKind: HeldSourceKind; sourceUnits: number }>,
  snapshot: HeldReviewSnapshot,
  nowMs: number,
): HeldDurableRecord {
  const sla = checkSla(PO_D213_HELD_DEADLINES);
  if (!decision || decision.state !== 'held_unknown' || !isEpoch(decision.heldAtMs) || !isEpoch(nowMs)) {
    throw new Error('held_review_invalid');
  }
  if (heldSourceKindOf(decision) !== source.sourceKind || !Number.isSafeInteger(source.sourceUnits) || source.sourceUnits < 1) {
    throw new Error('held_review_invalid');
  }
  const firstHeldAtMs = decision.heldAtMs;
  return Object.freeze({
    schemaVersion: 2 as const,
    decisionId: decision.decisionId,
    readingKind: decision.readingKind,
    kind: decision.kind,
    adapterId: decision.adapterId,
    sourceKind: source.sourceKind,
    sourceUnits: source.sourceUnits,
    firstHeldAtMs,
    enqueuedAtMs: nowMs,
    autoDueAtMs: firstHeldAtMs + sla.autoReconcileMs,
    manualDueAtMs: firstHeldAtMs + sla.manualReviewMs,
    evidenceWindowEndsAtMs: firstHeldAtMs + sla.evidenceWindowMs,
    snapshot: Object.freeze({ ...snapshot }),
    status: 'open' as const,
    closure: null,
  });
}

/** Strict parser; anything malformed is corrupt_state (never treated as "absent"). */
export function parseHeldDurableRecord(raw: Record<string, unknown> | undefined, decisionId: string): HeldDurableRecord {
  if (!raw || typeof raw !== 'object') throw spendCorrupt();
  if (Object.keys(raw).some((k) => !HELD_RECORD_KEYS.has(k))) throw spendCorrupt();
  if (raw.schemaVersion !== 2 || raw.decisionId !== decisionId) throw spendCorrupt();
  if (raw.sourceKind !== 'energy' && raw.sourceKind !== 'fortune_pack') throw spendCorrupt();
  if (heldSourceKindOf({ kind: raw.kind as DecisionDoc['kind'], adapterId: raw.adapterId as DecisionDoc['adapterId'] }) !== raw.sourceKind) {
    throw spendCorrupt();
  }
  if (typeof raw.readingKind !== 'string' || !Number.isSafeInteger(raw.sourceUnits) || (raw.sourceUnits as number) < 1) throw spendCorrupt();
  const first = raw.firstHeldAtMs;
  if (!isEpoch(first) || !isEpoch(raw.enqueuedAtMs)) throw spendCorrupt();
  const sla = PO_D213_HELD_DEADLINES;
  if (raw.autoDueAtMs !== first + sla.autoReconcileMs || raw.manualDueAtMs !== first + sla.manualReviewMs
    || raw.evidenceWindowEndsAtMs !== first + sla.evidenceWindowMs) {
    throw spendCorrupt();
  }
  const snap = raw.snapshot as Record<string, unknown> | undefined;
  if (!snap || typeof snap !== 'object' || typeof snap.evidenceBasisAtHold !== 'string' || typeof snap.resultPresentAtHold !== 'boolean') {
    throw spendCorrupt();
  }
  if (raw.status === 'open') {
    if (raw.closure !== null) throw spendCorrupt();
  } else if (raw.status === 'closed') {
    const c = raw.closure as Record<string, unknown> | null;
    if (!c || typeof c !== 'object' || typeof c.type !== 'string' || !isEpoch(c.decidedAtMs)) throw spendCorrupt();
  } else {
    throw spendCorrupt();
  }
  return Object.freeze({ ...(raw as unknown as HeldDurableRecord) });
}

/** Reads the durable record of a decision inside a transaction; null when absent. */
export async function readHeldDurableRecordWithin(
  tx: FirestoreTransactionLike,
  store: FirestoreLike,
  decisionId: string,
): Promise<HeldDurableRecord | null> {
  const snap = await tx.get(heldReviewRef(store, decisionId));
  return snap.exists ? parseHeldDurableRecord(snap.data(), decisionId) : null;
}

/** The closed form of a record (status closed + closure); `firstHeldAtMs` and the deadlines unchanged. */
export function closeHeldDurableRecord(record: HeldDurableRecord, closure: HeldReviewClosure): HeldDurableRecord {
  if (record.status !== 'open' || !closure || !isEpoch(closure.decidedAtMs)) throw spendCorrupt();
  return Object.freeze({ ...record, status: 'closed' as const, closure: Object.freeze({ ...closure }) });
}

const REASON_CODE = /^[a-z][a-z0-9_]{2,47}$/;

/** Controlled-refund reason code (machine readable, stored on the identity-free record). */
export function requireReasonCode(value: unknown): string {
  if (typeof value !== 'string' || !REASON_CODE.test(value)) throw new SpendError('invalid_input');
  return value;
}

/** Identity-free commercial risk counter id: `{yyyy-mm-dd (UTC)}_{readingKind}_{sourceKind}`. */
export function commercialRiskIdFor(nowMs: number, readingKind: string, sourceKind: HeldSourceKind): string {
  if (!isEpoch(nowMs) || !/^[a-z][a-z0-9_]{0,31}$/.test(readingKind)) throw spendCorrupt();
  return `${new Date(nowMs).toISOString().slice(0, 10)}_${readingKind}_${sourceKind}`;
}

/**
 * D-213 — READ ONLY state of the spend decision of one operation (for the
 * reading-flow binding): `reserved` | `committed` | `released` |
 * `held_unknown`, or null when no decision exists. A malformed / foreign
 * decision is corrupt_state (fail closed, never "no decision").
 */
export async function readDecisionState(
  store: FirestoreLike,
  subject: Readonly<{ identityKey: string; operationId: string }>,
): Promise<DecisionDoc['state'] | null> {
  const identityKey = requireIdentityKey(subject?.identityKey);
  const operationId = requireOperationId(subject?.operationId);
  const decisionId = decisionIdFor(identityKey, operationId);
  const snap = await store.collection(SPEND_DECISIONS).doc(decisionId).get();
  if (!snap.exists) return null;
  return parseDecision(snap.data(), decisionId, identityKey).state;
}

// ---------------------------------------------------------------- user-visible status (read only)

export type SpendUserStatus = 'none' | 'in_progress' | 'completed' | 'returned' | 'held' | 'under_review';

export type SpendUserStatusView = Readonly<{
  status: SpendUserStatus;
  /** Support reference the user can quote (the operation id they already own). */
  supportReference: string | null;
}>;

/**
 * READ ONLY status of the user's own spend for one operation (no route this
 * round). `held` → the outcome is being verified; `under_review` → handed to
 * manual review (a review record exists, or the automatic target elapsed).
 * A foreign / malformed decision is reported as `none` (nothing is revealed).
 */
export async function readSpendUserStatus(
  store: FirestoreLike,
  subject: Readonly<{ identityKey: string; operationId: string }>,
  at: Readonly<{ nowMs: number; sla: HeldSlaParams }>,
): Promise<SpendUserStatusView> {
  const identityKey = requireIdentityKey(subject?.identityKey);
  const operationId = requireOperationId(subject?.operationId);
  const decisionId = decisionIdFor(identityKey, operationId);
  const snap = await store.collection(SPEND_DECISIONS).doc(decisionId).get();
  if (!snap.exists) return Object.freeze({ status: 'none' as const, supportReference: null });
  let decision: DecisionDoc;
  try {
    decision = parseDecision(snap.data(), decisionId, identityKey);
  } catch {
    return Object.freeze({ status: 'none' as const, supportReference: null });
  }
  const view = (status: SpendUserStatus) => Object.freeze({ status, supportReference: operationId });
  if (decision.state === 'reserved') return view('in_progress');
  if (decision.state === 'committed') return view('completed');
  if (decision.state === 'released') return view('returned');
  const review = await store.collection(SPEND_HELD_REVIEWS).doc(decisionId).get();
  if (review.exists) {
    // D-213: the durable record is written with every hold; its age (from the
    // fixed firstHeldAtMs) decides held → under_review. Any other record
    // (D-211 design / manual queue entry) keeps meaning "under review".
    if (review.data()?.schemaVersion === 2) {
      try {
        const record = parseHeldDurableRecord(review.data(), decisionId);
        const age = assessHeldSla(at.sla, { heldAtMs: record.firstHeldAtMs, nowMs: at.nowMs });
        return view(age.escalateToManual ? 'under_review' : 'held');
      } catch {
        return view('under_review');
      }
    }
    return view('under_review');
  }
  const sla = assessHeldSla(at.sla, { heldAtMs: decision.heldAtMs as number, nowMs: at.nowMs });
  return view(sla.escalateToManual ? 'under_review' : 'held');
}
