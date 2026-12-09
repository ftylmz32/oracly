/**
 * D-222 TX-0 — AI budget ADMISSION of a spend-paid (pilot) Coffee operation,
 * checked BEFORE the user's spend source (energy / free right / protected
 * right) is reserved.
 *
 * Contract (the EXISTING spend guard reservation contract, no new ledger):
 *  - create: one deterministic hold K0 per operation,
 *    key `reading-operation:<operationId>:budget-admission`, NO scope (it is
 *    never a provider request, so the per-operation `aiSpendScopes` counters
 *    used as E1 evidence stay untouched). `FirestoreSpendGuard.reserve` is
 *    atomic and idempotent per key: a replayed create never makes a second
 *    budget reservation (an existing hold, open or settled, is a no-op);
 *  - worker: once the spend decision is `reserved` and BEFORE the provider
 *    stage is claimed, K0 is settled with `actualMicros: 0` (idempotent);
 *    a failure throws before any stage write (ordinary retry);
 *  - refusal (`spend_guard`): nothing was written by the guard; the create
 *    ends failed with no decision, no energy, no stage (`unavailable`).
 *
 * NOT a spend guarantee: K0 proves that the daily budget had room for the
 * configured ceiling when the user's right was reserved. Between the K0
 * release and the provider request's own reservation another request may use
 * that room; that window is closed by TX-C (a budget refusal of the provider
 * request closes the provider stage and refunds the right in ONE transaction).
 *
 * Fail-closed: no spend guard, or no configured ceiling (no value is decided
 * here — `ORACLY_COFFEE_BUDGET_ADMISSION_CEILING_USD` is unset by default) →
 * every admission is refused, so no spend-paid coffee operation can start.
 */
import type { SpendGuard } from '../ai/spend-guard.js';
import { spendOwnerScope } from '../ai/spend-context.js';
import { ErrorCode, ProxyError } from '../errors.js';

export function coffeeBudgetAdmissionKey(operationId: string): string {
  return `reading-operation:${operationId}:budget-admission`;
}

/** The admission was refused (budget / kill switch / not configured). Nothing was reserved. */
export class CoffeeBudgetAdmissionRefused extends Error {
  constructor(readonly reason: 'spend_guard' | 'not_configured') {
    super(`coffee_budget_admission_refused:${reason}`);
    this.name = 'CoffeeBudgetAdmissionRefused';
  }
}

export type CoffeeBudgetAdmission = Readonly<{
  /** True only when a guard and a positive ceiling are configured. */
  configured: boolean;
  /** Reserves K0 under the owner scope (account-deletion barrier read first). */
  admit(input: { ownerUserId: string; operationId: string }): Promise<void>;
  /** Settles K0 with 0 actual cost; idempotent; a missing hold is a no-op. */
  release(input: { operationId: string }): Promise<void>;
}>;

export function createCoffeeBudgetAdmission(
  guard: SpendGuard | null,
  ceilingMicros: number | null,
): CoffeeBudgetAdmission {
  const configured = !!guard && typeof guard.reserve === 'function' && typeof guard.settle === 'function' &&
    typeof ceilingMicros === 'number' && Number.isSafeInteger(ceilingMicros) && ceilingMicros > 0;
  return Object.freeze({
    configured,
    admit: async (input: { ownerUserId: string; operationId: string }): Promise<void> => {
      if (!configured || !guard || ceilingMicros === null) throw new CoffeeBudgetAdmissionRefused('not_configured');
      try {
        await spendOwnerScope.run(input.ownerUserId, () =>
          guard.reserve({ key: coffeeBudgetAdmissionKey(input.operationId), ceilingMicros }));
      } catch (error) {
        if (error instanceof ProxyError && error.code === ErrorCode.spendGuard) {
          throw new CoffeeBudgetAdmissionRefused('spend_guard');
        }
        throw error;
      }
    },
    release: async (input: { operationId: string }): Promise<void> => {
      // No guard: no hold can exist for this process (admission was refused).
      if (!guard || typeof guard.settle !== 'function') return;
      await guard.settle({ key: coffeeBudgetAdmissionKey(input.operationId), actualMicros: 0 });
    },
  });
}
