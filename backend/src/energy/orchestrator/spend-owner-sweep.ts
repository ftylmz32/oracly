/**
 * D-207 — account deletion for the spend orchestrator (energy-owner-sweep
 * model). Runs strictly AFTER the deletion barrier committed: every
 * orchestrator mutation asserts the barrier inside its own transaction, so
 * nothing new appears for this owner while or after the sweep runs.
 *
 * Collections — all DELETED, nothing anonymized, NO tombstone:
 *  - spendEvents, spendRecoveries, spendDecisions (field identityKey);
 *  - weeklyFreeReading (field identityKey; the id also derives from the week);
 *  - freeFirstReading (id derived from the identity).
 * Deleting the first-free document is deliberate (PO D-208 §5: no new
 * indefinite personal data, device fingerprint or identity tombstone).
 * Abuse through delete + re-register is measured during the pilot and bounded
 * only by GLOBAL, identity-free limits (the optional first-free daily cap
 * `freeReadingDailyCounters/*` and the existing spend ceilings) — never by
 * keeping data of a deleted account. The day counters hold no identity and
 * are therefore not part of this owner sweep.
 *
 * D-213: `spendHeldReviews/{decisionId}` (identity-free durable held record)
 * is deleted together with its decision. The identity-free commercial risk
 * counter `spendCommercialRisk/*` (no identity, no decision id) is NOT swept.
 *
 * Owner safety: every document is reached by an exact owner-field query or a
 * derived id and re-read + owner-checked inside its own transaction; other
 * accounts are never touched. Idempotent; any failure propagates (the
 * deletion receipt stays `deleting`, a retry resumes). An account without
 * spend data opens no transaction.
 */
import type { CommerceSweepStore } from '../../account/owner-commerce-sweep.js';
import type { FirestoreDocRefLike } from '../../billing/entitlement-repository.js';
import {
  FREE_FIRST_READING,
  firstFreeIdFor,
  SPEND_DECISIONS,
  SPEND_EVENTS,
  SPEND_RECOVERIES,
  WEEKLY_FREE_READING,
} from './spend-decision-model.js';
import { SPEND_HELD_REVIEWS } from './held-support.js';

export type SpendSweepResult = {
  deletedDocuments: number;
  /** D-213 B-4: decisions whose stored decisionId is not their document id (review left untouched). */
  reviewMismatches?: number;
};

export async function sweepOwnerSpendRecords(store: CommerceSweepStore, identityKey: string): Promise<SpendSweepResult> {
  const owner = typeof identityKey === 'string' ? identityKey.trim() : '';
  if (!owner || owner !== identityKey) throw new Error('spend_sweep_owner_required');
  let deletedDocuments = 0;
  const reviewMismatches = new Set<string>();

  for (const collection of [SPEND_EVENTS, SPEND_RECOVERIES, SPEND_DECISIONS, WEEKLY_FREE_READING]) {
    const docs = (await store.collection(collection).where('identityKey', '==', owner).get()).docs;
    for (const doc of docs) {
      const ref = doc.ref as unknown as FirestoreDocRefLike;
      deletedDocuments += await store.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data()?.identityKey !== owner) return 0;
        // D-213: the identity-free durable held review shares the decision id;
        // it is deleted with its decision, in the same transaction (reads first).
        // B-4: only when the stored decisionId IS the document id of this
        // decision; otherwise the decision is still deleted (owner-checked) but
        // no review is touched and the mismatch is counted.
        let reviewRef: FirestoreDocRefLike | null = null;
        if (collection === SPEND_DECISIONS) {
          const decisionId = snap.data()?.decisionId;
          const ownPath = typeof doc.ref?.path === 'string' ? doc.ref.path : '';
          if (typeof decisionId === 'string' && decisionId.length > 0 && ownPath === `${SPEND_DECISIONS}/${decisionId}`) {
            reviewRef = store.collection(SPEND_HELD_REVIEWS).doc(decisionId) as unknown as FirestoreDocRefLike;
          } else {
            reviewMismatches.add(ownPath); // a Set: a transaction retry never counts twice
          }
        }
        const review = reviewRef ? await tx.get(reviewRef) : null;
        tx.delete(ref);
        if (reviewRef && review?.exists) {
          tx.delete(reviewRef);
          return 2;
        }
        return 1;
      });
    }
  }

  // First free reading (derived id). Plain read first: none → no transaction.
  const firstRef = store.collection(FREE_FIRST_READING).doc(firstFreeIdFor(owner));
  if ((await firstRef.get()).exists) {
    deletedDocuments += await store.runTransaction(async (tx) => {
      const snap = await tx.get(firstRef);
      if (!snap.exists) return 0;
      if (snap.data()?.identityKey !== owner) throw new Error('spend_sweep_first_free_owner_mismatch');
      tx.delete(firstRef);
      return 1;
    });
  }

  // B-4: reported only when non-zero (the result shape is otherwise unchanged).
  return reviewMismatches.size > 0 ? { deletedDocuments, reviewMismatches: reviewMismatches.size } : { deletedDocuments };
}
