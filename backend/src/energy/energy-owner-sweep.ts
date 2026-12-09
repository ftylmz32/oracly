/**
 * D-206 — account deletion for the energy ledger (owner-commerce-sweep model).
 *
 * Runs strictly AFTER the deletion barrier committed: every ledger mutation
 * (credit / reserve / commit / release) checks the barrier inside its own
 * transaction, so nothing new appears for this owner while or after it runs.
 *
 * Collections (decision per collection):
 *  - energyEvents (field identityKey)        → DELETED (personal history).
 *  - energyReservations (field identityKey)  → DELETED. A late commit /
 *    release of a deleted reservation answers `not_found` and writes nothing
 *    (while the barrier exists it answers AccountDeletedError first).
 *  - energyLots (field identityKey)          → owner-less SHELL: identity
 *    removed, `ownerRemoved: true`, unspent (remaining + reserved) becomes
 *    `forfeited`; kept: lotId, source, sourceRefHash, amount, committed,
 *    revoked, forfeited, createdAtMs. The shell blocks a second grant of the
 *    same store transaction (credit → `source_owned_by_other`). It holds no
 *    identity and no identity hash (no identity tombstone). lotId and
 *    sourceRefHash are UNSALTED hashes of a store reference: pseudonymous,
 *    not anonymous. Legal retention period: open (PO decision).
 *  - energyBalances (id derived from identity) → DELETED.
 *  - energySourceAliases                      → KEPT (no identity field;
 *    `{lotId}` pointer = transaction-level replay guard only).
 *  - energyPackDeliveries (field identityKey) → DELETED (D-210). A pending
 *    Play consume of a deleted owner is never retried (the delivery record is
 *    gone and the barrier is checked before every consume).
 *  - energyPackRefunds                        → KEPT (D-210; no identity
 *    field: lotId pointer + counters = refund replay guard only).
 *
 * Owner safety: every document is reached by an exact owner-field query or a
 * derived id, and re-read + owner-checked inside its own transaction; other
 * accounts are never touched. Every step is idempotent; any failure
 * propagates (the deletion receipt stays `deleting`, a retry resumes). An
 * account without energy data opens no transaction at all.
 */
import type { CommerceSweepStore } from '../account/owner-commerce-sweep.js';
import type { FirestoreDocRefLike } from '../billing/entitlement-repository.js';
import {
  balanceId,
  ENERGY_BALANCES,
  ENERGY_EVENTS,
  ENERGY_LOTS,
  ENERGY_STORE_DELIVERIES,
  ENERGY_RESERVATIONS,
  parseLot,
  retireLot,
} from './energy-ledger-model.js';

export type EnergySweepResult = {
  /** Events, reservations and the balance document. */
  deletedDocuments: number;
  /** Lots turned into owner-less shells. */
  anonymizedRecords: number;
};

export async function sweepOwnerEnergyRecords(
  store: CommerceSweepStore,
  identityKey: string,
  nowMs: () => number = Date.now,
): Promise<EnergySweepResult> {
  const owner = typeof identityKey === 'string' ? identityKey.trim() : '';
  if (!owner || owner !== identityKey) throw new Error('energy_sweep_owner_required');
  let deletedDocuments = 0;
  let anonymizedRecords = 0;

  // 1. Events, 2. reservations, 2b. (D-210) energy pack delivery records:
  // one transaction per document, owner re-check.
  for (const collection of [ENERGY_EVENTS, ENERGY_RESERVATIONS, ENERGY_STORE_DELIVERIES]) {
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

  // 3. Lots → owner-less shells (strict parse: a corrupt lot stops the sweep).
  const lots = (await store.collection(ENERGY_LOTS).where('identityKey', '==', owner).get()).docs;
  for (const doc of lots) {
    const ref = doc.ref as unknown as FirestoreDocRefLike;
    const lotId = lastSegment(doc.ref.path);
    anonymizedRecords += await store.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const raw = snap.exists ? snap.data() : undefined;
      if (!raw || raw.identityKey !== owner) return 0;
      const lot = parseLot(raw, lotId, owner);
      tx.set(ref, { ...retireLot(lot, nowMs()) });
      return 1;
    });
  }

  // 4. Balance (derived id). Plain read first: no energy → no transaction.
  const balanceRef = store.collection(ENERGY_BALANCES).doc(balanceId(owner));
  if ((await balanceRef.get()).exists) {
    deletedDocuments += await store.runTransaction(async (tx) => {
      const snap = await tx.get(balanceRef);
      if (!snap.exists) return 0;
      if (snap.data()?.identityKey !== owner) throw new Error('energy_sweep_balance_owner_mismatch');
      tx.delete(balanceRef);
      return 1;
    });
  }

  return { deletedDocuments, anonymizedRecords };
}

function lastSegment(path: string): string {
  const id = path.slice(path.lastIndexOf('/') + 1);
  if (!id) throw new Error('energy_sweep_invalid_path');
  return id;
}
