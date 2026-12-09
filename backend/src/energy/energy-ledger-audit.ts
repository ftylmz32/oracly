/**
 * D-205 — read-only invariant audit for one owner (test / operator helper).
 *
 * Checks, without writing:
 *  - the balance parses (no negatives, sorted unique openLots);
 *  - every open lot parses, belongs to the owner and is still open;
 *  - available = Σ open lot.remaining, reserved = Σ open lot.reserved;
 *  - for supplied reservation ids: owner, Σ allocations, and
 *    Σ reserved-state reservations = balance.reserved (when all are supplied).
 * Firestore has no owner query on this narrow interface, so closed lots and
 * reservations are only checked when their ids are supplied.
 */
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { EnergyLedgerError } from './energy-ledger-errors.js';
import {
  balanceId,
  ENERGY_BALANCES,
  ENERGY_LOTS,
  ENERGY_RESERVATIONS,
  parseBalance,
  parseLot,
  parseReservation,
} from './energy-ledger-model.js';

export type EnergyInvariantReport = {
  ok: boolean;
  violations: string[];
  available: number;
  reserved: number;
  version: number;
};

export async function verifyEnergyInvariants(
  firestore: FirestoreLike,
  identityKey: string,
  known: { lotIds?: string[]; reservationIds?: string[] },
): Promise<EnergyInvariantReport> {
  const violations: string[] = [];
  const snap = await firestore.collection(ENERGY_BALANCES).doc(balanceId(identityKey)).get();
  const balance = parseBalance(snap.exists ? snap.data() ?? {} : null, identityKey);
  let sumRemaining = 0;
  let sumReserved = 0;
  const checked = new Set<string>();
  for (const entry of balance.openLots) {
    checked.add(entry.lotId);
    const lot = await readLot(firestore, entry.lotId, identityKey, violations);
    if (!lot) continue;
    if (lot.source !== entry.source || lot.createdAtMs !== entry.createdAtMs) violations.push(`open_lot_mismatch:${entry.lotId}`);
    if (lot.remaining === 0 && lot.reserved === 0) violations.push(`closed_lot_listed_open:${entry.lotId}`);
    sumRemaining += lot.remaining;
    sumReserved += lot.reserved;
  }
  for (const lotId of known.lotIds ?? []) {
    if (checked.has(lotId)) continue;
    const lot = await readLot(firestore, lotId, identityKey, violations);
    if (lot && (lot.remaining > 0 || lot.reserved > 0)) violations.push(`open_lot_not_listed:${lotId}`);
  }
  if (sumRemaining !== balance.available) violations.push('available_mismatch');
  if (sumReserved !== balance.reserved) violations.push('reserved_mismatch');
  if (known.reservationIds) {
    let held = 0;
    for (const reservationId of known.reservationIds) {
      const res = await firestore.collection(ENERGY_RESERVATIONS).doc(reservationId).get();
      try {
        const reservation = parseReservation(res.data(), reservationId, identityKey);
        if (reservation.state === 'reserved') held += reservation.amount;
      } catch (error) {
        if (!(error instanceof EnergyLedgerError)) throw error;
        violations.push(`reservation_corrupt:${reservationId}`);
      }
    }
    if (held !== balance.reserved) violations.push('reservations_reserved_mismatch');
  }
  return {
    ok: violations.length === 0,
    violations,
    available: balance.available,
    reserved: balance.reserved,
    version: balance.version,
  };
}

async function readLot(firestore: FirestoreLike, lotId: string, identityKey: string, violations: string[]) {
  const snap = await firestore.collection(ENERGY_LOTS).doc(lotId).get();
  try {
    return parseLot(snap.data(), lotId, identityKey);
  } catch (error) {
    if (!(error instanceof EnergyLedgerError)) throw error;
    violations.push(`lot_corrupt:${lotId}`);
    return null;
  }
}
