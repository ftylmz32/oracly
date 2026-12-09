/**
 * One UTC-day spend ledger. Reservations are atomic and idempotent per key.
 * An unknown outcome keeps the reserved ceiling. It is never written down to zero.
 */
import { createHash } from 'node:crypto';
import { ErrorCode, fail, ProxyError } from '../errors.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { assertNoDeletionBarrier } from '../account/deletion-barrier.js';
import { spendOwnerScope } from './spend-context.js';

const DAYS = 'aiSpendDays';
const HOLDS = 'aiSpendHolds';
/** Per-operation totals (e.g. one reading's observer + writer + repair). */
const SCOPES = 'aiSpendScopes';

export type SpendGuard = {
  /**
   * `key` identifies ONE provider request (reserve/settle are idempotent per
   * key). `scope` names the logical operation the request belongs to (e.g. one
   * reading); only its hash is stored, so a scope may carry any text.
   */
  reserve(input: { key: string; ceilingMicros: number; scope?: string }): Promise<void>;
  settle(input: { key: string; actualMicros: number | null }): Promise<void>;
};

/** Settled spend alone leaves no room: final for the day, never waited on. */
export const SPEND_CAP_REACHED = 'cap_reached';
/** Only still-open reservations are in the way: transient, may be waited on. */
export const SPEND_RESERVATIONS_IN_FLIGHT = 'reservations_in_flight';

export function isTransientSpendRejection(error: unknown): boolean {
  return error instanceof ProxyError &&
    error.code === ErrorCode.spendGuard &&
    error.details?.spendGuardReason === SPEND_RESERVATIONS_IN_FLIGHT;
}

/** Stored instead of the raw scope, which may contain request text. */
export function spendScopeHash(scope: string): string {
  return createHash('sha256').update(`scope\0${scope}`).digest('hex');
}

export function createClosedSpendGuard(): SpendGuard {
  return {
    async reserve() {
      fail(ErrorCode.spendGuard, 503);
    },
    async settle() {},
  };
}

export class FirestoreSpendGuard implements SpendGuard {
  constructor(
    private readonly store: FirestoreLike,
    private readonly capMicros: number,
    private readonly killed: boolean,
    private readonly now: () => Date,
  ) {}

  async reserve(input: { key: string; ceilingMicros: number; scope?: string }): Promise<void> {
    if (this.killed || this.capMicros <= 0 || input.ceilingMicros <= 0) {
      fail(ErrorCode.spendGuard, 503);
    }
    const day = utcDay(this.now());
    const holdId = docId(input.key);
    const scopeHash = input.scope ? spendScopeHash(input.scope) : null;
    // D-221 TX-C — owner of a decision-paid reading (worker context only).
    const owner = spendOwnerScope.getStore();
    await this.store.runTransaction(async (tx) => {
      // Read before every other read and every write: a deleted / deleting
      // owner never gets a budget reservation (and so never a provider call).
      if (owner !== undefined) await assertNoDeletionBarrier(tx, this.store, owner);
      const holdRef = this.store.collection(HOLDS).doc(holdId);
      const dayRef = this.store.collection(DAYS).doc(day);
      const scopeRef = scopeHash ? this.store.collection(SCOPES).doc(scopeHash) : null;
      const hold = await tx.get(holdRef);
      if (hold.exists) return;
      const current = await tx.get(dayRef);
      const scope = scopeRef ? (await tx.get(scopeRef)).data() : undefined;
      const total = numberField(current.data(), 'totalMicros');
      // `total` = settled spend + ceilings of still-open reservations. A day
      // written before heldMicros existed counts wholly as settled (stricter).
      const held = Math.min(total, numberField(current.data(), 'heldMicros'));
      const settled = total - held;
      if (settled + input.ceilingMicros > this.capMicros) {
        fail(ErrorCode.spendGuard, 503, { spendGuardReason: SPEND_CAP_REACHED });
      }
      if (total + input.ceilingMicros > this.capMicros) {
        // Only open reservations are in the way; they shrink when they settle.
        fail(ErrorCode.spendGuard, 503, { spendGuardReason: SPEND_RESERVATIONS_IN_FLIGHT });
      }
      const nowMs = this.now().getTime();
      tx.set(dayRef, {
        totalMicros: total + input.ceilingMicros,
        heldMicros: held + input.ceilingMicros,
        capMicros: this.capMicros,
        updatedAtMs: nowMs,
      });
      tx.set(holdRef, {
        day,
        ceilingMicros: input.ceilingMicros,
        countedMicros: input.ceilingMicros,
        status: 'held',
        ...(scopeHash ? { scopeHash } : {}),
      });
      if (scopeRef) {
        tx.set(scopeRef, {
          totalMicros: numberField(scope, 'totalMicros') + input.ceilingMicros,
          requests: numberField(scope, 'requests') + 1,
          settledRequests: numberField(scope, 'settledRequests'),
          updatedAtMs: nowMs,
        });
      }
    });
  }

  async settle(input: { key: string; actualMicros: number | null }): Promise<void> {
    const holdId = docId(input.key);
    await this.store.runTransaction(async (tx) => {
      const holdRef = this.store.collection(HOLDS).doc(holdId);
      const hold = await tx.get(holdRef);
      const data = hold.data();
      if (!hold.exists || !data || data.status === 'settled') return;
      const ceiling = numberField(data, 'ceilingMicros');
      const counted = numberField(data, 'countedMicros');
      // Unknown, negative or non-finite (NaN / Infinity) usage keeps the full
      // ceiling. A non-finite total would read back as 0 and reopen the cap.
      const next = input.actualMicros == null ||
        !Number.isFinite(input.actualMicros) ||
        input.actualMicros < 0
        ? ceiling
        : input.actualMicros;
      const day = typeof data.day === 'string' ? data.day : utcDay(this.now());
      const dayRef = this.store.collection(DAYS).doc(day);
      const scopeRef = typeof data.scopeHash === 'string'
        ? this.store.collection(SCOPES).doc(data.scopeHash)
        : null;
      const current = await tx.get(dayRef);
      const scope = scopeRef ? (await tx.get(scopeRef)).data() : undefined;
      const total = numberField(current.data(), 'totalMicros');
      const held = numberField(current.data(), 'heldMicros');
      const nowMs = this.now().getTime();
      tx.set(dayRef, {
        totalMicros: Math.max(0, total - counted + next),
        // This reservation is no longer open; its amount is now settled spend.
        heldMicros: Math.max(0, held - ceiling),
        capMicros: this.capMicros,
        updatedAtMs: nowMs,
      });
      tx.set(holdRef, { ...data, countedMicros: next, status: 'settled' });
      if (scopeRef) {
        tx.set(scopeRef, {
          totalMicros: Math.max(0, numberField(scope, 'totalMicros') - counted + next),
          requests: numberField(scope, 'requests'),
          settledRequests: numberField(scope, 'settledRequests') + 1,
          updatedAtMs: nowMs,
        });
      }
    });
  }

  /** Counted cost of every provider request of one logical operation. */
  async scopeTotal(scope: string): Promise<{ totalMicros: number; requests: number; settledRequests: number }> {
    const data = (await this.store.collection(SCOPES).doc(spendScopeHash(scope)).get()).data();
    return {
      totalMicros: numberField(data, 'totalMicros'),
      requests: numberField(data, 'requests'),
      settledRequests: numberField(data, 'settledRequests'),
    };
  }
}

function utcDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

function docId(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function numberField(data: Record<string, unknown> | undefined, key: string): number {
  const value = data?.[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}
