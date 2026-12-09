/**
 * D-209 — account deletion for the rewarded-ad energy records
 * (energy-owner-sweep model). Runs strictly AFTER the deletion barrier
 * committed: attempt issuing and the credit transaction both assert the
 * barrier inside their own transaction, so nothing new appears for this
 * owner while or after the sweep runs.
 *
 * Collections:
 *  - energyAdAttempts (field identityKey) → DELETED. A late SSV callback for
 *    a deleted attempt finds no attempt (and the barrier / the owner-less
 *    ledger shell) and writes nothing.
 *  - energyAdDaily (field identityKey)    → DELETED (personal day counters).
 *  - energyAdDailyGlobal                  → KEPT (no identity; global ceiling).
 * Ledger lots / aliases of ad rewards are handled by `energy-owner-sweep.ts`.
 *
 * Owner safety: exact owner-field query, then one transaction per document
 * with an owner re-check; other accounts are never touched. Idempotent; any
 * failure propagates (the deletion receipt stays `deleting`, a retry
 * resumes). An account without such records opens no transaction.
 */
import type { CommerceSweepStore } from '../../account/owner-commerce-sweep.js';
import type { FirestoreDocRefLike } from '../../billing/entitlement-repository.js';
import { ENERGY_AD_DAILY } from './energy-ad-caps.js';
import { ENERGY_AD_ATTEMPTS } from './energy-ad-attempts.js';

export type EnergyAdSweepResult = { deletedDocuments: number };

export async function sweepOwnerEnergyAdRecords(store: CommerceSweepStore, identityKey: string): Promise<EnergyAdSweepResult> {
  const owner = typeof identityKey === 'string' ? identityKey.trim() : '';
  if (!owner || owner !== identityKey) throw new Error('energy_ad_sweep_owner_required');
  let deletedDocuments = 0;
  for (const collection of [ENERGY_AD_ATTEMPTS, ENERGY_AD_DAILY]) {
    const docs = (await store.collection(collection).where('identityKey', '==', owner).get()).docs;
    for (const doc of docs) {
      const ref = doc.ref as unknown as FirestoreDocRefLike;
      deletedDocuments += await store.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (!snap.exists || snap.data()?.identityKey !== owner) return 0;
        tx.delete(ref);
        return 1;
      });
    }
  }
  return { deletedDocuments };
}
