/**
 * D-208 §3 — binding of a spend decision to a REAL, server-created reading
 * operation. The reading kind is never taken from the client: it is derived
 * here, inside the orchestrator transaction, from the operation document.
 *
 * Source of truth (read-only, never written from here):
 *  - collection `readingOperations`, document id = operationId
 *    (backend/src/reading/operation-repository.ts: `OPERATIONS`, `.doc(record.operationId)`);
 *  - schema / strict parser `parseStoredRecord` and fields `ownerUserId`,
 *    `readingType`, `status` (backend/src/reading/operation-model.ts);
 *  - `ownerUserId` is the verified identity key (account deletion sweeps
 *    `readingOperations` by `ownerUserId == identityKey`).
 *
 * Kind mapping (never guessed):
 *  - D-210 §6 (PO: the unconditional coffee mapping of the retired four-view
 *    contract is NOT accepted): readingType `coffee` maps to `coffee` ONLY
 *    with SAFE kind evidence — an `OperationKindEvidence` function that
 *    returns exactly `true` for the parsed, server-persisted record. Without
 *    evidence (retired four-view, legacy / V2, unknown, or no evidence
 *    source) the operation is refused with `unsupported_kind` (fail closed).
 *    The orchestrator itself never reads the photo-set contract: the accepted
 *    LIS1/LIS2 ownership boundary (coffee-v3-staging-contract test) keeps the
 *    contract inside the listed reading files, and no file inside that
 *    boundary exports a record-level helper. Consequently the PRODUCTION
 *    factories have NO evidence source and refuse EVERY coffee operation
 *    (Coffee pilot BLOCKED on the orchestrator path until a PO decision adds
 *    such a helper inside the LIS boundary). Only the local test runner
 *    context may inject a synthetic evidence function. No historical mapping;
 *  - `palm`, `soulmate` → `unsupported_reading`.
 *  - Tarot / Deep Tarot: there is NO server-created tarot reading operation
 *    (tarot ids are client idempotency keys, reading/tarot-billing-id.ts), so
 *    a tarot spend cannot be bound and is refused (fail closed).
 *
 * Ownership: an operation of another identity (or a missing one) is
 * `not_found` at reservation — existence is not leaked. After a decision
 * exists, a changed owner / type is `corrupt_state`.
 *
 * D-211 (PO contract with reading/operation-model.ts): the PRODUCTION kind
 * evidence is `coffeeReadingKindProof(record, ownerUserId, operationId)` —
 * a record-level proof owned by the LIS boundary file; this module only calls
 * it with the authenticated identity and the bound operation id and checks
 * `kind === 'coffee'` (no contract name or value is read or written here).
 * `PRODUCTION_KIND_EVIDENCE` is the evidence every factory uses unless the
 * local test runner context injects a synthetic one. The statement above
 * ("production factories have NO evidence source") is superseded.
 */
import type { FirestoreLike, FirestoreTransactionLike } from '../../billing/entitlement-repository.js';
import {
  coffeeReadingKindProof,
  parseStoredRecord,
  type ReadingOperationRecord,
  type ReadingOperationStatus,
} from '../../reading/operation-model.js';
import { ENERGY_RESERVATIONS, reservationIdFor } from '../energy-ledger-model.js';
import {
  spendCorrupt,
  SpendError,
  type DecisionDoc,
  type ProtectedAdapterId,
  type SpendKind,
} from './spend-decision-model.js';

/** Mirrors the non-exported `OPERATIONS` constant of reading/operation-repository.ts (drift-tested). */
export const READING_OPERATIONS_COLLECTION = 'readingOperations';

export type OrchestratorReadingKind = 'coffee';

export type BoundOperation = {
  readonly operationId: string;
  readonly ownerUserId: string;
  /** `readingType` of the operation document. */
  readonly operationKind: string;
  /** Orchestrator kind derived on the server. */
  readonly readingKind: OrchestratorReadingKind;
  readonly status: ReadingOperationStatus;
  /** D-210 G-1: the operation already carries a gem debit (an older payment binding). */
  readonly hasGemDebit: boolean;
};

/** Mirrors the non-exported `BY_OP` constant of reading/reading-credit-ledger.ts (drift-tested). */
export const READING_CREDIT_BY_OPERATION_COLLECTION = 'readingCreditByOperation';

/**
 * Mirrors `READING_ENTITLEMENT_COLLECTIONS` of reading/reading-entitlement-ledger.ts
 * (drift-tested; the orchestrator directory never imports a legacy ledger module).
 */
export const LEGACY_ENTITLEMENT_COLLECTIONS = Object.freeze({
  holds: 'readingEntitlementHolds',
  byOperation: 'readingEntitlementByOperation',
  open: 'readingEntitlementOpen',
} as const);

/**
 * D-210 §6 — safe kind evidence of a parsed, server-persisted operation.
 * Must return exactly `true` only when the record PROVES a supported coffee
 * operation; anything else (false, a truthy non-boolean) is "no evidence".
 * D-211: production uses `PRODUCTION_KIND_EVIDENCE` (the LIS-owned
 * `coffeeReadingKindProof`); a thrown error fails closed.
 */
export type OperationKindEvidence = (
  record: Readonly<ReadingOperationRecord>,
  subject: Readonly<{ identityKey: string; operationId: string }>,
) => boolean;

/**
 * D-211 — the production kind evidence: the LIS-owned record-level proof,
 * called with the AUTHENTICATED identity and the bound operation id (never a
 * client-declared type). Exactly `true` only for a proof of kind `coffee`.
 */
export const PRODUCTION_KIND_EVIDENCE: OperationKindEvidence = Object.freeze(
  (record: Readonly<ReadingOperationRecord>, subject: Readonly<{ identityKey: string; operationId: string }>): boolean => {
    const proof = coffeeReadingKindProof(record as ReadingOperationRecord, subject.identityKey, subject.operationId);
    return proof !== null && proof.kind === 'coffee';
  },
);

export type KindClassification =
  | Readonly<{ kind: OrchestratorReadingKind }>
  | Readonly<{ refusal: 'unsupported_kind' | 'unsupported_reading' }>;

/** Validated evidence argument: a function or null (anything else → not_configured). */
export function checkKindEvidence(value: unknown): OperationKindEvidence | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'function') throw new SpendError('not_configured');
  return value as OperationKindEvidence;
}

/**
 * D-210 §6: coffee only WITH safe evidence; every other reading type is
 * unsupported. `evidence = null` is "no evidence" (unsupported_kind); the
 * engines pass `PRODUCTION_KIND_EVIDENCE` unless a test evidence is injected.
 * `subject` defaults to the record's own owner / id (the binding readers pass
 * the authenticated identity and the requested operation id).
 */
export function classifyOperationKind(
  record: ReadingOperationRecord,
  evidence: OperationKindEvidence | null,
  subject?: Readonly<{ identityKey: string; operationId: string }>,
): KindClassification {
  if (record.readingType !== 'coffee') return Object.freeze({ refusal: 'unsupported_reading' as const });
  if (evidence === null) return Object.freeze({ refusal: 'unsupported_kind' as const });
  const who = Object.freeze({
    identityKey: subject?.identityKey ?? record.ownerUserId,
    operationId: subject?.operationId ?? record.operationId,
  });
  const proven: unknown = evidence(Object.freeze({ ...record }), who);
  return proven === true
    ? Object.freeze({ kind: 'coffee' as const })
    : Object.freeze({ refusal: 'unsupported_kind' as const });
}

/** Server-side kind of a parsed operation; null → no orchestrator kind (D-210: no evidence → null). */
export function orchestratorKindFor(
  record: ReadingOperationRecord,
  evidence: OperationKindEvidence | null = null,
): OrchestratorReadingKind | null {
  const classified = classifyOperationKind(record, evidence);
  return 'kind' in classified ? classified.kind : null;
}

type OperationRead =
  | { state: 'missing' }
  | { state: 'foreign' }
  | { state: 'bound'; operation: BoundOperation }
  | { state: 'unsupported'; refusal: 'unsupported_kind' | 'unsupported_reading' };

async function readOperation(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  identityKey: string,
  operationId: string,
  evidence: OperationKindEvidence | null,
): Promise<OperationRead> {
  const snap = await tx.get(firestore.collection(READING_OPERATIONS_COLLECTION).doc(operationId));
  if (!snap.exists) return { state: 'missing' };
  const raw = snap.data();
  // Owner first: nothing about another identity's document is revealed.
  if (!raw || typeof raw !== 'object' || raw.ownerUserId !== identityKey) return { state: 'foreign' };
  const record = parseStoredRecord(raw);
  if (!record || record.operationId !== operationId || record.ownerUserId !== identityKey) throw spendCorrupt();
  const classified = classifyOperationKind(record, evidence, { identityKey, operationId });
  if ('refusal' in classified) return { state: 'unsupported', refusal: classified.refusal };
  return {
    state: 'bound',
    operation: Object.freeze({
      operationId, ownerUserId: identityKey, operationKind: record.readingType, readingKind: classified.kind,
      status: record.status, hasGemDebit: typeof record.gemDebitId === 'string' && record.gemDebitId.length > 0,
    }),
  };
}

/**
 * Reads only. Reservation: missing / foreign → not_found; coffee without safe
 * kind evidence → unsupported_kind (D-210 §6); other types → unsupported_reading.
 */
export async function readOperationForReserve(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  identityKey: string,
  operationId: string,
  evidence: OperationKindEvidence | null = null,
): Promise<BoundOperation> {
  const read = await readOperation(tx, firestore, identityKey, operationId, evidence);
  if (read.state === 'missing' || read.state === 'foreign') throw new SpendError('not_found');
  if (read.state === 'unsupported') throw new SpendError(read.refusal);
  return read.operation;
}

/**
 * D-210 G-1 (PO §4: one reading is never paid by both a fortune pack and
 * Oracle Energy / another source). Reads only, before any write; refuses with
 * `corrupt_state` (nothing written) when the operation already carries an
 * OLDER payment binding that does not belong to `ownAdapter`:
 *  - a fortune credit link `readingCreditByOperation/{operationId}`
 *    (own only for a `fortune_pack` decision);
 *  - a reading-entitlement link `readingEntitlementByOperation/{operationId}`
 *    (own only for a `reading_commerce` decision);
 *  - `checkGemDebit`: a gem debit on the operation (`gemDebitId`).
 * Reservation: `ownAdapter = null` (no decision exists yet, so every existing
 * binding is foreign) and all three are checked. Commit of an existing
 * decision: the two links are re-checked (a credit bound AFTER the
 * reservation must not be consumed next to the decision's own source).
 */
export async function assertNoForeignPaymentBinding(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  operation: Pick<BoundOperation, 'operationId' | 'hasGemDebit'>,
  ownAdapter: ProtectedAdapterId | null,
  checkGemDebit: boolean,
): Promise<void> {
  if (checkGemDebit && operation.hasGemDebit) throw spendCorrupt();
  if (ownAdapter !== 'fortune_pack') {
    const link = await tx.get(firestore.collection(READING_CREDIT_BY_OPERATION_COLLECTION).doc(operation.operationId));
    if (link.exists) throw spendCorrupt();
  }
  if (ownAdapter !== 'reading_commerce') {
    const link = await tx.get(firestore.collection(LEGACY_ENTITLEMENT_COLLECTIONS.byOperation).doc(operation.operationId));
    if (link.exists) throw spendCorrupt();
  }
}

/** D-211 — the source a decision owns (null at reservation: no decision exists yet). */
export type OwnSpendSource = Readonly<{ kind: SpendKind; adapterId: ProtectedAdapterId | null; ref: string }> | null;

/**
 * D-211 §3 / Görev 2 — commit re-validation (and reservation check) of EVERY
 * older or parallel payment binding of one reading. Reads only; refuses with
 * `corrupt_state` (nothing written). The binding of the decision's OWN source
 * is skipped; everything else is foreign:
 *  - gem debit on the operation (`hasGemDebit === true`; `null` = operation
 *    record no longer readable → cannot be checked, the links still are);
 *  - fortune credit link `readingCreditByOperation/{operationId}`
 *    (own only for a `fortune_pack` decision);
 *  - reading-entitlement link `readingEntitlementByOperation/{operationId}`
 *    (own only for a `reading_commerce` decision);
 *  - Oracle Energy reservation `energyReservations/{reservationIdFor(identity, op)}`
 *    (own only for an `energy` decision whose ref IS that reservation).
 * A decision is unique per (identity, operation) (deterministic id), so a
 * "second decision" of the same reading can only surface as one of these.
 */
export async function assertNoForeignBinding(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  subject: Readonly<{ identityKey: string; operationId: string; hasGemDebit: boolean | null }>,
  own: OwnSpendSource,
): Promise<void> {
  if (subject.hasGemDebit === true) throw spendCorrupt();
  const ownAdapter = own !== null && own.kind === 'protected' ? own.adapterId : null;
  if (ownAdapter !== 'fortune_pack') {
    const link = await tx.get(firestore.collection(READING_CREDIT_BY_OPERATION_COLLECTION).doc(subject.operationId));
    if (link.exists) throw spendCorrupt();
  }
  if (ownAdapter !== 'reading_commerce') {
    const link = await tx.get(firestore.collection(LEGACY_ENTITLEMENT_COLLECTIONS.byOperation).doc(subject.operationId));
    if (link.exists) throw spendCorrupt();
  }
  const reservationId = reservationIdFor(subject.identityKey, subject.operationId);
  const energy = await tx.get(firestore.collection(ENERGY_RESERVATIONS).doc(reservationId));
  if (energy.exists && !(own !== null && own.kind === 'energy' && own.ref === reservationId)) throw spendCorrupt();
}

/** Only a freshly created, not yet processed operation can get a spend source. */
export function assertReservable(operation: BoundOperation): void {
  if (operation.status !== 'waiting') throw new SpendError('invalid_state');
}

/** An existing decision must still describe the same operation (owner, type, kind). */
export function assertSameBinding(operation: BoundOperation, decision: DecisionDoc): void {
  if (operation.ownerUserId !== decision.identityKey
    || operation.operationId !== decision.operationDocId
    || operation.operationKind !== decision.operationKindAtReserve
    || operation.readingKind !== decision.readingKind) {
    throw spendCorrupt();
  }
}

/**
 * Reads only. Settlement of an existing decision: the operation is re-read;
 * a changed owner / type / kind (or unparsable data) → corrupt_state. A
 * missing operation (e.g. expired by its TTL) returns null: the caller allows
 * an idempotent replay of an already settled decision, parks a still
 * reserved decision as held_unknown (D-209 C, `operation_gone`) and never
 * refunds or consumes on that basis alone.
 */
export async function readOperationForSettle(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  decision: DecisionDoc,
  evidence: OperationKindEvidence | null = null,
): Promise<BoundOperation | null> {
  const read = await readOperation(tx, firestore, decision.identityKey, decision.operationDocId, evidence);
  if (read.state === 'missing') return null;
  if (read.state !== 'bound') throw spendCorrupt();
  assertSameBinding(read.operation, decision);
  return read.operation;
}

/**
 * D-210 F4 — the operation record the reading flow writes in THIS
 * transaction (after its transition) must describe the decision's operation
 * (owner, id, type, kind evidence) and must match the step:
 *  - commit (ledger consume) ONLY with `ready` and a result id;
 *  - release (ledger refund) ONLY with `failed`.
 * Anything else → invalid_state (binding mismatch → corrupt_state).
 */
export function assertReadingFlowTransition(
  after: ReadingOperationRecord,
  decision: DecisionDoc,
  action: 'commit' | 'release',
  evidence: OperationKindEvidence | null,
): void {
  if (!after || typeof after !== 'object') throw spendCorrupt();
  if (after.operationId !== decision.operationDocId || after.ownerUserId !== decision.identityKey
    || after.readingType !== decision.operationKindAtReserve) {
    throw spendCorrupt();
  }
  const classified = classifyOperationKind(after, evidence, {
    identityKey: decision.identityKey, operationId: decision.operationDocId,
  });
  if (!('kind' in classified) || classified.kind !== decision.readingKind) throw spendCorrupt();
  if (action === 'commit') {
    if (after.status !== 'ready' || typeof after.resultId !== 'string' || after.resultId.length === 0) {
      throw new SpendError('invalid_state');
    }
    return;
  }
  if (after.status !== 'failed') throw new SpendError('invalid_state');
}

/**
 * D-213 PO-2 — the hold never changes the operation: the record handed over
 * must describe the decision's operation (owner, id, type, kind evidence) and
 * still be `processing` (else invalid_state; binding mismatch → corrupt_state).
 */
export function assertReadingFlowHold(
  after: ReadingOperationRecord,
  decision: DecisionDoc,
  evidence: OperationKindEvidence | null,
): void {
  if (!after || typeof after !== 'object') throw spendCorrupt();
  if (after.operationId !== decision.operationDocId || after.ownerUserId !== decision.identityKey
    || after.readingType !== decision.operationKindAtReserve) {
    throw spendCorrupt();
  }
  const classified = classifyOperationKind(after, evidence, {
    identityKey: decision.identityKey, operationId: decision.operationDocId,
  });
  if (!('kind' in classified) || classified.kind !== decision.readingKind) throw spendCorrupt();
  if (after.status !== 'processing') throw new SpendError('invalid_state');
}

/** Mirrors the non-exported `RECOVERIES` constant of reading/reading-credit-ledger.ts (drift-tested, D-213). */
export const READING_CREDIT_RECOVERIES_COLLECTION = 'readingCreditRecoveries';

/**
 * D-209 D — operation state allowed for a settlement step (allow-list):
 *  - commit ONLY when the reading was delivered (`ready`);
 *  - release ONLY when the provider never started (`waiting`) or the reading
 *    failed (`failed`, the pipeline outcome that refunds);
 *  - `processing` (provider call in flight) → neither: `invalid_state`. Its
 *    outcome is either `ready` (commit) or `failed` (release); an outcome that
 *    can no longer be read is parked as held_unknown by the orchestrator.
 * Commit and release therefore never both succeed for one operation state;
 * the decision document (read in both transactions) plus the terminal
 * committed / released rule serialize a commit / release race.
 */
export function assertSettleState(operation: BoundOperation, action: 'commit' | 'release'): void {
  if (action === 'commit') {
    if (operation.status !== 'ready') throw new SpendError('invalid_state');
    return;
  }
  if (operation.status !== 'waiting' && operation.status !== 'failed') throw new SpendError('invalid_state');
}
