/**
 * Daily ceiling for paid coffee and palm provider calls.
 * The day is the UTC calendar date. Amounts are integer USD micros.
 * A reservation is a cautious ceiling, not an OpenAI invoice. Unknown
 * usage stays reserved. The same operation does not reserve twice.
 */
import { createHash } from 'node:crypto';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import type { ProviderCallUsage } from '../ai/provider-usage.js';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';

const DAYS = 'readingAiSpendDays';
const RESERVATIONS = 'readingAiSpendReservations';
const OPERATION_ID = /^[a-f0-9]{32}$/;

export type SpendReserveResult =
  | { ok: true; created: boolean }
  | { ok: false; reason: 'exhausted' | 'unavailable' | 'misconfigured' };

export interface FortuneSpendBudget {
  readonly enforced: boolean;
  reserve(operationId: string): Promise<SpendReserveResult>;
  releaseUnsent(operationId: string): Promise<void>;
  reconcile(operationId: string, actualUsdMicros: number): Promise<void>;
  /** The provider answered, and this process has no measured token price. */
  noteUnmeasured(operationId: string): Promise<void>;
  /** One provider response. The same callId does not add tokens twice. */
  recordProviderCall(operationId: string, call: ProviderCallUsage): Promise<void>;
  acceptsNewCall(): Promise<boolean>;
}

export const disabledFortuneSpendGate: FortuneSpendBudget = {
  enforced: false,
  async reserve() { return { ok: true, created: false }; },
  async releaseUnsent() {},
  async reconcile() {},
  async noteUnmeasured() {},
  async recordProviderCall() {},
  async acceptsNewCall() { return true; },
};

export const failClosedFortuneSpendGate: FortuneSpendBudget = {
  enforced: true,
  async reserve() { return { ok: false, reason: 'misconfigured' }; },
  async releaseUnsent() {},
  async reconcile() {},
  async noteUnmeasured() {},
  async recordProviderCall() {},
  async acceptsNewCall() { return false; },
};

export function parseUsdMicros(value: string | undefined): number | null {
  const text = value?.trim() ?? '';
  if (!/^\d+(\.\d{1,6})?$/.test(text)) return null;
  const [whole, frac = ''] = text.split('.');
  const micros = Number(whole) * 1_000_000 + Number(frac.padEnd(6, '0'));
  if (!Number.isSafeInteger(micros) || micros <= 0) return null;
  return micros;
}

export function utcSpendDay(now: Date): string {
  return now.toISOString().slice(0, 10);
}

export function fortuneBudgetActive(amounts: {
  dailyUsdMicros: number | null;
  reserveUsdMicros: number | null;
}): boolean {
  const daily = amounts.dailyUsdMicros;
  const reserve = amounts.reserveUsdMicros;
  return daily != null && reserve != null && reserve <= daily;
}

export function createFortuneSpendBudget(
  enabled: boolean,
  firestore: FirestoreLike | null,
  clock: ServerClock,
  amounts: { dailyUsdMicros: number | null; reserveUsdMicros: number | null },
): FortuneSpendBudget {
  if (!enabled) return disabledFortuneSpendGate;
  const daily = amounts.dailyUsdMicros;
  const reserve = amounts.reserveUsdMicros;
  if (!firestore || daily == null || reserve == null || reserve > daily) {
    return failClosedFortuneSpendGate;
  }
  return new FirestoreFortuneSpendBudget(firestore, clock, {
    limitUsdMicros: daily,
    reserveUsdMicros: reserve,
  });
}

export class FirestoreFortuneSpendBudget implements FortuneSpendBudget {
  readonly enforced = true;

  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
    private readonly amounts: { limitUsdMicros: number; reserveUsdMicros: number },
  ) {}

  async reserve(operationId: string): Promise<SpendReserveResult> {
    if (!OPERATION_ID.test(operationId)) return { ok: false, reason: 'misconfigured' };
    try {
      return await this.firestore.runTransaction(async (tx) => {
        const reservationRef = this.firestore.collection(RESERVATIONS).doc(operationId);
        const existing = (await tx.get(reservationRef)).data();
        if (existing?.state === 'held' || existing?.state === 'metered') {
          return { ok: true as const, created: false };
        }
        const dayKey = utcSpendDay(this.clock.now());
        const dayRef = this.firestore.collection(DAYS).doc(dayKey);
        const dayUsed = micros((await tx.get(dayRef)).data()?.reservedMicros);
        if (dayUsed + this.amounts.reserveUsdMicros > this.amounts.limitUsdMicros) {
          return { ok: false as const, reason: 'exhausted' as const };
        }
        const now = toEpochMs(this.clock.now());
        tx.set(reservationRef, {
          schemaVersion: 1,
          operationId,
          dayKey,
          reservedMicros: this.amounts.reserveUsdMicros,
          state: 'held',
          updatedAtMs: now,
        });
        tx.set(dayRef, {
          schemaVersion: 1,
          dayKey,
          reservedMicros: dayUsed + this.amounts.reserveUsdMicros,
          limitMicros: this.amounts.limitUsdMicros,
          updatedAtMs: now,
        });
        return { ok: true as const, created: true };
      });
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
  }

  async releaseUnsent(operationId: string): Promise<void> {
    if (!OPERATION_ID.test(operationId)) return;
    await this.firestore.runTransaction(async (tx) => {
      const reservationRef = this.firestore.collection(RESERVATIONS).doc(operationId);
      const existing = (await tx.get(reservationRef)).data();
      if (existing?.state !== 'held') return;
      const dayKey = typeof existing.dayKey === 'string' ? existing.dayKey : utcSpendDay(this.clock.now());
      const dayRef = this.firestore.collection(DAYS).doc(dayKey);
      const dayUsed = micros((await tx.get(dayRef)).data()?.reservedMicros);
      const held = micros(existing.reservedMicros);
      const now = toEpochMs(this.clock.now());
      tx.set(dayRef, {
        schemaVersion: 1,
        dayKey,
        reservedMicros: Math.max(0, dayUsed - held),
        limitMicros: this.amounts.limitUsdMicros,
        updatedAtMs: now,
      });
      tx.set(reservationRef, {
        ...existing,
        state: 'released',
        reservedMicros: 0,
        updatedAtMs: now,
      });
    });
  }

  async reconcile(operationId: string, actualUsdMicros: number): Promise<void> {
    if (!OPERATION_ID.test(operationId) || !Number.isSafeInteger(actualUsdMicros) || actualUsdMicros < 0) return;
    await this.firestore.runTransaction(async (tx) => {
      const reservationRef = this.firestore.collection(RESERVATIONS).doc(operationId);
      const existing = (await tx.get(reservationRef)).data();
      if (existing?.state !== 'held') return;
      const dayKey = typeof existing.dayKey === 'string' ? existing.dayKey : utcSpendDay(this.clock.now());
      const dayRef = this.firestore.collection(DAYS).doc(dayKey);
      const dayUsed = micros((await tx.get(dayRef)).data()?.reservedMicros);
      const held = micros(existing.reservedMicros);
      const now = toEpochMs(this.clock.now());
      tx.set(dayRef, {
        schemaVersion: 1,
        dayKey,
        reservedMicros: Math.max(0, dayUsed - held + actualUsdMicros),
        limitMicros: this.amounts.limitUsdMicros,
        updatedAtMs: now,
      });
      tx.set(reservationRef, {
        ...existing,
        state: 'metered',
        reservedMicros: actualUsdMicros,
        actualMicros: actualUsdMicros,
        updatedAtMs: now,
      });
    });
  }

  async noteUnmeasured(operationId: string): Promise<void> {
    if (!OPERATION_ID.test(operationId)) return;
    await this.firestore.runTransaction(async (tx) => {
      const reservationRef = this.firestore.collection(RESERVATIONS).doc(operationId);
      const existing = (await tx.get(reservationRef)).data();
      if (existing?.state !== 'held') return;
      if (existing.usage === 'measured' || existing.usage === 'unmeasured' || hasCalls(existing.calls)) return;
      tx.set(reservationRef, {
        ...existing,
        usage: 'unmeasured',
        usd: 'unknown',
        usdMicros: null,
        overage: 'unknown',
        updatedAtMs: toEpochMs(this.clock.now()),
      });
    });
  }

  async recordProviderCall(operationId: string, call: ProviderCallUsage): Promise<void> {
    if (!OPERATION_ID.test(operationId) || !call?.callId) return;
    const key = createHash('sha256').update(call.callId).digest('hex').slice(0, 32);
    try {
      await this.firestore.runTransaction(async (tx) => {
      const reservationRef = this.firestore.collection(RESERVATIONS).doc(operationId);
      const existing = (await tx.get(reservationRef)).data();
      if (existing?.state !== 'held' && existing?.state !== 'metered') return;
      const prior = callMap(existing.calls);
      if (prior[key]) return;
      const calls = { ...prior, [key]: storedCall(call) };
      const summary = summarizeCalls(Object.values(calls));
      tx.set(reservationRef, {
        ...existing,
        calls,
        usage: summary.usage,
        tokenTotals: summary.totals,
        measuredCalls: summary.measuredCalls,
        unmeasuredCalls: summary.unmeasuredCalls,
        usd: 'unknown',
        usdMicros: null,
        overage: 'unknown',
        updatedAtMs: toEpochMs(this.clock.now()),
      });
      });
    } catch {
      return;
    }
  }

  async acceptsNewCall(): Promise<boolean> {
    try {
      const dayKey = utcSpendDay(this.clock.now());
      const data = (await this.firestore.collection(DAYS).doc(dayKey).get()).data();
      return micros(data?.reservedMicros) + this.amounts.reserveUsdMicros <= this.amounts.limitUsdMicros;
    } catch {
      return false;
    }
  }
}

function micros(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** A verified price is not available in this source. Null means the difference is unknown. */
export function reportedUsdOverageMicros(
  reservedMicros: number,
  measuredUsdMicros: number | null,
): number | null {
  if (measuredUsdMicros == null) return null;
  if (!Number.isSafeInteger(measuredUsdMicros) || measuredUsdMicros < 0) return null;
  if (!Number.isSafeInteger(reservedMicros) || reservedMicros < 0) return null;
  return Math.max(0, measuredUsdMicros - reservedMicros);
}

function hasCalls(value: unknown): boolean {
  return value != null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length > 0;
}

function callMap(value: unknown): Record<string, ProviderCallUsage> {
  if (!hasCalls(value)) return {};
  return { ...(value as Record<string, ProviderCallUsage>) };
}

function storedCall(call: ProviderCallUsage): ProviderCallUsage {
  return {
    callId: call.callId.slice(0, 128),
    callIdSource: call.callIdSource,
    providerRequestId: call.providerRequestId,
    completionId: call.completionId,
    model: call.model,
    usage: call.usage,
    inputTokens: call.inputTokens,
    outputTokens: call.outputTokens,
    reasoningTokens: call.reasoningTokens,
    cachedInputTokens: call.cachedInputTokens,
    usd: 'unknown',
  };
}

function summarizeCalls(calls: ProviderCallUsage[]): {
  usage: 'measured' | 'unmeasured';
  measuredCalls: number;
  unmeasuredCalls: number;
  totals: {
    inputTokens: number | null;
    outputTokens: number | null;
    reasoningTokens: number | null;
    cachedInputTokens: number | null;
  };
} {
  const measured = calls.filter((call) => call.usage === 'measured');
  const unmeasuredCalls = calls.length - measured.length;
  const inputTokens = measured.length ? sum(measured.map((call) => call.inputTokens)) : null;
  const outputTokens = measured.length ? sum(measured.map((call) => call.outputTokens)) : null;
  return {
    usage: calls.length > 0 && unmeasuredCalls === 0 ? 'measured' : 'unmeasured',
    measuredCalls: measured.length,
    unmeasuredCalls,
    totals: {
      inputTokens,
      outputTokens,
      reasoningTokens: completeSum(measured.map((call) => call.reasoningTokens)),
      cachedInputTokens: completeSum(measured.map((call) => call.cachedInputTokens)),
    },
  };
}

function sum(values: Array<number | null>): number | null {
  if (values.some((value) => value == null)) return null;
  let total = 0;
  for (const value of values) total += value ?? 0;
  return total;
}

function completeSum(values: Array<number | null>): number | null {
  if (values.length === 0 || values.some((value) => value == null)) return null;
  let total = 0;
  for (const value of values) total += value ?? 0;
  return total;
}
