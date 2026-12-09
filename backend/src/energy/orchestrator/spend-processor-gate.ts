/**
 * D-211 Görev 4 — processor gate of the spend orchestrator (SÖZLEŞME: the
 * reading processor imports it before it starts a PAID provider call).
 *
 * READ ONLY: never writes, never opens a write transaction, never settles.
 * Not routed; nothing in src calls it this round (the processor wiring is the
 * reading layer's, behind its default-off flag).
 *
 * Result:
 *  - 'reserved'     — a `reserved` decision of THIS identity for THIS
 *                     operation, whose operation still matches the binding
 *                     (owner, type, production kind proof), is still
 *                     `waiting` / `processing`, and carries no foreign payment
 *                     binding (gem debit, fortune / entitlement link, energy
 *                     reservation that is not the decision's own source);
 *  - 'not_required' — no decision, the operation exists and belongs to this
 *                     identity, and there is no orchestrator trace of it
 *                     (no energy reservation, no first-free right naming it):
 *                     the existing (legacy) flow decides, unchanged;
 *                     D-221: never for an operation carrying `spendRequired`;
 *  - 'refuse'       — everything else: released / committed / held_unknown,
 *                     corrupt or foreign decision, operation gone / changed /
 *                     not in progress, foreign binding, orphan orchestrator
 *                     trace without a decision, account-deletion barrier,
 *                     malformed input.
 * A store failure (not a refusal) is thrown as `SpendError('unavailable')`
 * so the caller can retry without starting the provider.
 */
import { deletionBarrierExists, findAccountDeletedError } from '../../account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../../billing/entitlement-repository.js';
import { ENERGY_RESERVATIONS, reservationIdFor } from '../energy-ledger-model.js';
import {
  decisionIdFor,
  firstFreeIdFor,
  FREE_FIRST_READING,
  parseDecision,
  requireIdentityKey,
  requireOperationId,
  SPEND_DECISIONS,
  SpendError,
  type DecisionDoc,
} from './spend-decision-model.js';
import {
  assertNoForeignBinding,
  PRODUCTION_KIND_EVIDENCE,
  READING_OPERATIONS_COLLECTION,
  readOperationForSettle,
} from './spend-operation-binding.js';

export type SpendProcessingVerdict = 'reserved' | 'not_required' | 'refuse';

export type SpendProcessingSubject = Readonly<{ identityKey: string; operationId: string }>;

/** A transaction-shaped reader that refuses every write (plain document reads). */
function readOnly(): FirestoreTransactionLike {
  const refuse = (): never => {
    throw new SpendError('corrupt_state');
  };
  return {
    get: (ref) => ref.get(),
    set: refuse,
    update: refuse,
    delete: refuse,
  };
}

export async function readSpendDecisionForProcessing(
  store: FirestoreLike,
  subject: SpendProcessingSubject,
): Promise<SpendProcessingVerdict> {
  if (!store || typeof store.collection !== 'function') throw new SpendError('not_configured');
  let identityKey: string;
  let operationId: string;
  try {
    identityKey = requireIdentityKey(subject?.identityKey);
    operationId = requireOperationId(subject?.operationId);
  } catch {
    return 'refuse';
  }
  const tx = readOnly();
  try {
    if (await deletionBarrierExists(tx, store, identityKey)) return 'refuse';
    const decisionId = decisionIdFor(identityKey, operationId);
    const snap = await tx.get(store.collection(SPEND_DECISIONS).doc(decisionId));
    if (!snap.exists) {
      // The operation must exist and belong to this identity (never "not required" for a foreign one).
      const opSnap = await tx.get(store.collection(READING_OPERATIONS_COLLECTION).doc(operationId));
      const raw = opSnap.exists ? opSnap.data() : undefined;
      if (!raw || raw.ownerUserId !== identityKey || raw.operationId !== operationId) return 'refuse';
      // D-221 K9 / G3 — a server-marked spend-required operation without its
      // decision (orphaned create) is never "not required": it never reaches
      // the legacy free / paid flow. Any present value (corrupt too) refuses.
      if (Object.prototype.hasOwnProperty.call(raw, 'spendRequired')) return 'refuse';
      return (await hasOrphanTrace(tx, store, identityKey, operationId)) ? 'refuse' : 'not_required';
    }
    let decision: DecisionDoc;
    try {
      decision = parseDecision(snap.data(), decisionId, identityKey);
    } catch {
      return 'refuse';
    }
    if (decision.state !== 'reserved') return 'refuse';
    const operation = await readOperationForSettle(tx, store, decision, PRODUCTION_KIND_EVIDENCE);
    if (!operation) return 'refuse';
    if (operation.status !== 'waiting' && operation.status !== 'processing') return 'refuse';
    await assertNoForeignBinding(tx, store, {
      identityKey, operationId: decision.operationDocId, hasGemDebit: operation.hasGemDebit,
    }, { kind: decision.kind, adapterId: decision.adapterId, ref: decision.ref });
    return 'reserved';
  } catch (error) {
    if (error instanceof SpendError) return 'refuse';
    if (findAccountDeletedError(error)) return 'refuse';
    throw new SpendError('unavailable', error);
  }
}

/** An orchestrator source naming this operation without a decision is never "not required". */
async function hasOrphanTrace(
  tx: FirestoreTransactionLike,
  store: FirestoreLike,
  identityKey: string,
  operationId: string,
): Promise<boolean> {
  const energy = await tx.get(store.collection(ENERGY_RESERVATIONS).doc(reservationIdFor(identityKey, operationId)));
  if (energy.exists) return true;
  const first = await tx.get(store.collection(FREE_FIRST_READING).doc(firstFreeIdFor(identityKey)));
  return first.exists && first.data()?.operationId === operationId;
}
