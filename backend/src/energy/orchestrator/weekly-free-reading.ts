/**
 * D-207 / D-208 — weekly free reading right (PO §5): coffee only, ad-free,
 * no mandatory ad. One free reading per week, the
 * week starting Monday 00:00 Europe/Istanbul (server clock). An unused right
 * does not carry over: each week is its own document
 * `weeklyFreeReading/{sha256("weekly-free\0"+identityKey+"\0"+weekKey)}`, and
 * only the current week's document is ever offered. It is independent of the
 * first free reading (both can be used in the same week) and is NOT an
 * energy lot.
 *
 * The week key is fixed at reservation and stored on the decision; commit /
 * release touch exactly that document, so a late settlement of last week's
 * operation never changes this week's right.
 */
import type { FirestoreDocRefLike, FirestoreLike, FirestoreTransactionLike } from '../../billing/entitlement-repository.js';
import { SpendError, WEEKLY_FREE_READING, weeklyFreeIdFor, parseFreeRight, type FreeRightDoc } from './spend-decision-model.js';
import type { FreeRightPrepared } from './free-first-reading.js';

/**
 * D-208 (PO §5) product rule, not a commercial amount: the weekly free right
 * covers ONLY coffee readings, and it never requires an ad (ad-free).
 */
export const WEEKLY_FREE_ALLOWED_KINDS = Object.freeze(['coffee'] as const);

/**
 * The configured weekly scope must be a Set and a subset of
 * WEEKLY_FREE_ALLOWED_KINDS: empty = weekly right off, {coffee} = on.
 * Anything else (e.g. tarot) is `not_configured`.
 */
export function checkWeeklyFreeKinds(value: unknown): ReadonlySet<string> {
  if (!(value instanceof Set)) throw new SpendError('not_configured');
  for (const kind of value) {
    if (typeof kind !== 'string' || !(WEEKLY_FREE_ALLOWED_KINDS as readonly string[]).includes(kind)) {
      throw new SpendError('not_configured');
    }
  }
  return new Set(value as Set<string>);
}

export function weeklyFreeRef(firestore: FirestoreLike, identityKey: string, weekKey: string): FirestoreDocRefLike {
  return firestore.collection(WEEKLY_FREE_READING).doc(weeklyFreeIdFor(identityKey, weekKey));
}

/** Reads only. Null → this week's right is already reserved / consumed. */
export async function prepareWeeklyFreeReserve(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  input: { identityKey: string; operationId: string; decisionId: string; weekKey: string; nowMs: number },
): Promise<FreeRightPrepared | null> {
  const ref = weeklyFreeRef(firestore, input.identityKey, input.weekKey);
  const snap = await tx.get(ref);
  if (snap.exists) {
    parseFreeRight(snap.data(), input.identityKey, input.weekKey);
    return null;
  }
  const doc: FreeRightDoc = {
    schemaVersion: 1, identityKey: input.identityKey, state: 'reserved', weekKey: input.weekKey,
    operationId: input.operationId, decisionId: input.decisionId, updatedAtMs: input.nowMs,
  };
  return { ref: weeklyFreeIdFor(input.identityKey, input.weekKey), apply: () => { tx.set(ref, { ...doc }); } };
}
