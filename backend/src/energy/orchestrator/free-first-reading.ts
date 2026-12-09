/**
 * D-207 / D-208 — first free reading (PO §5): the first COFFEE reading of an
 * account is free, ad-free and of full interpretation quality. No account-age
 * condition. It is NOT an energy lot.
 *
 * `freeFirstReading/{sha256("free-first\0"+identityKey)}`:
 *   no document → available; `reserved` → held by exactly one operation;
 *   `consumed` → used, PERMANENTLY. Release DELETES the document (the right is
 *   available again: a failed reading never consumes it); commit marks it
 *   consumed.
 *
 * D-208 policy `oncePerAccountPilot` (PO §5): every account — including
 * accounts that existed before the pilot — has exactly one first free coffee
 * reading. Nothing is distributed in bulk: no document is written ahead of
 * time; the right is materialised only when it is reserved by a real coffee
 * operation. A `consumed` document is never recreated, so an app update or a
 * redeploy cannot hand the right out again. The default policy stays
 * `ineligible` (fail closed); the pilot policy must be chosen by name.
 *
 * Optional global daily cap (PO §5 "genel harcama tavanları"): a single
 * identity-free counter per Istanbul calendar day
 * `freeReadingDailyCounters/{first_free-D2026-12-09}` counts first-free
 * reservations of that day. When the cap is reached the first free right is
 * simply not offered today (it stays available for another day). The counter
 * holds no identity, no device data and is never linked to an account; it is
 * not a tombstone. No identity tombstone is written on account deletion (see
 * spend-owner-sweep.ts).
 */
import type { FirestoreDocRefLike, FirestoreLike, FirestoreTransactionLike } from '../../billing/entitlement-repository.js';
import {
  FREE_FIRST_READING,
  FREE_READING_DAY_COUNTERS,
  firstFreeIdFor,
  parseFreeRight,
  SPEND_SCHEMA_VERSION,
  spendCorrupt,
  SpendError,
  type FreeRightDoc,
} from './spend-decision-model.js';

export const FIRST_FREE_READING_KIND = 'coffee';

export type FirstFreeEligibilityInput = { identityKey: string; readingKind: string; nowMs: number };
export type FirstFreeEligibility = (input: FirstFreeEligibilityInput) => 'eligible' | 'ineligible' | Promise<'eligible' | 'ineligible'>;

/** Default until the PO transition decision: nobody is eligible. */
export const failClosedFirstFreeEligibility: FirstFreeEligibility = () => 'ineligible';

/**
 * D-208 pilot policy: every account is eligible ONCE. The once-only rule is
 * enforced by the permanent `consumed` document, not by this function.
 */
export const oncePerAccountPilotEligibility: FirstFreeEligibility = () => 'eligible';

export const FIRST_FREE_POLICIES = Object.freeze({
  ineligible: failClosedFirstFreeEligibility,
  oncePerAccountPilot: oncePerAccountPilotEligibility,
} as const);
export type FirstFreePolicyName = keyof typeof FIRST_FREE_POLICIES;

export function firstFreePolicyByName(name: unknown): FirstFreeEligibility {
  if (name === undefined) return failClosedFirstFreeEligibility;
  if (typeof name !== 'string' || !Object.prototype.hasOwnProperty.call(FIRST_FREE_POLICIES, name)) {
    throw new SpendError('not_configured');
  }
  return FIRST_FREE_POLICIES[name as FirstFreePolicyName];
}

/** Global, identity-free cap of first-free reservations per Istanbul day. */
export type FirstFreeDailyCap = { limit: number; dayKey: string };

export type FreeRightPrepared = { readonly ref: string; apply(): void };

export function firstFreeRef(firestore: FirestoreLike, identityKey: string): FirestoreDocRefLike {
  return firestore.collection(FREE_FIRST_READING).doc(firstFreeIdFor(identityKey));
}

const DAY_KEY = /^D\d{4}-\d{2}-\d{2}$/;

export function firstFreeDailyCounterId(dayKey: string): string {
  if (!DAY_KEY.test(dayKey)) throw new SpendError('unavailable');
  return `first_free-${dayKey}`;
}

type DailyCounterDoc = { schemaVersion: 1; right: 'first_free'; dayKey: string; reserved: number; updatedAtMs: number };

function parseDailyCounter(raw: Record<string, unknown> | undefined, dayKey: string): DailyCounterDoc {
  const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (!raw || raw.schemaVersion !== SPEND_SCHEMA_VERSION || raw.right !== 'first_free' || raw.dayKey !== dayKey) {
    throw spendCorrupt();
  }
  if (!count(raw.reserved) || !count(raw.updatedAtMs)) throw spendCorrupt();
  // Exactly these keys: the counter must never carry an identity.
  const keys = Object.keys(raw).sort().join(',');
  if (keys !== 'dayKey,reserved,right,schemaVersion,updatedAtMs') throw spendCorrupt();
  return { schemaVersion: 1, right: 'first_free', dayKey, reserved: raw.reserved, updatedAtMs: raw.updatedAtMs };
}

/**
 * Reads only. Null → not available (wrong kind, policy says no, already
 * reserved / consumed, or today's global cap reached).
 */
export async function prepareFirstFreeReserve(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  eligibility: FirstFreeEligibility,
  input: { identityKey: string; operationId: string; readingKind: string; decisionId: string; nowMs: number },
  dailyCap: FirstFreeDailyCap | null = null,
): Promise<FreeRightPrepared | null> {
  if (input.readingKind !== FIRST_FREE_READING_KIND) return null;
  const verdict = await eligibility({ identityKey: input.identityKey, readingKind: input.readingKind, nowMs: input.nowMs });
  if (verdict !== 'eligible') return null;
  const ref = firstFreeRef(firestore, input.identityKey);
  const snap = await tx.get(ref);
  if (snap.exists) {
    parseFreeRight(snap.data(), input.identityKey, null);
    return null;
  }
  // The global counter is read only when the right would otherwise be given.
  let counterWrite: (() => void) | null = null;
  if (dailyCap) {
    const counterRef = firestore.collection(FREE_READING_DAY_COUNTERS).doc(firstFreeDailyCounterId(dailyCap.dayKey));
    const counterSnap = await tx.get(counterRef);
    const reserved = counterSnap.exists ? parseDailyCounter(counterSnap.data(), dailyCap.dayKey).reserved : 0;
    if (reserved >= dailyCap.limit) return null;
    const next: DailyCounterDoc = {
      schemaVersion: 1, right: 'first_free', dayKey: dailyCap.dayKey, reserved: reserved + 1, updatedAtMs: input.nowMs,
    };
    counterWrite = () => { tx.set(counterRef, { ...next }); };
  }
  const doc: FreeRightDoc = {
    schemaVersion: 1, identityKey: input.identityKey, state: 'reserved',
    operationId: input.operationId, decisionId: input.decisionId, updatedAtMs: input.nowMs,
  };
  return {
    ref: firstFreeIdFor(input.identityKey),
    apply: () => {
      tx.set(ref, { ...doc });
      counterWrite?.();
    },
  };
}

/**
 * Reads only. The document must be `reserved` by exactly this decision;
 * anything else is corrupt (the decision and the right are always written in
 * one transaction).
 */
export async function prepareFreeRightSettle(
  tx: FirestoreTransactionLike,
  ref: FirestoreDocRefLike,
  input: { identityKey: string; decisionId: string; weekKey: string | null; action: 'commit' | 'release'; nowMs: number },
): Promise<{ apply(): void }> {
  const snap = await tx.get(ref);
  if (!snap.exists) throw spendCorrupt();
  const doc = parseFreeRight(snap.data(), input.identityKey, input.weekKey);
  if (doc.state !== 'reserved' || doc.decisionId !== input.decisionId) throw spendCorrupt();
  return {
    apply: () => {
      if (input.action === 'release') tx.delete(ref);
      else tx.set(ref, { ...doc, state: 'consumed', updatedAtMs: input.nowMs });
    },
  };
}
