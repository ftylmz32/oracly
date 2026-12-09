/**
 * E-07 (D-32) — owner-scoped reconciliation of unfinished paid readings.
 *
 * Triggered only by the signed-in owner's own access / recovery request (the
 * owner is the verified identity, never a request field). Rate limited per
 * owner BEFORE any read, with separate budgets for access and recovery (an
 * access burst never makes a recovery answer `unavailable`). The shared
 * window store is used when configured; the in-memory fallback is bounded.
 * Each operation is settled by FirestoreReadingCreditLedger.reconcileOperation,
 * which re-checks the owner and the server-time threshold in its transaction
 * and never calls a provider. A limited or failing sweep writes nothing.
 */
import type { SharedWindowStore } from '../rate-limit/shared-window-store.js';
import type {
  FirestoreReadingCreditLedger,
  ReconcileOutcome,
} from '../reading/reading-credit-ledger.js';

export const OWNER_RECONCILE_MAX = 6;
export const OWNER_RECONCILE_WINDOW_MS = 10 * 60 * 1000;
/** Bounded work per request; the delayed task covers the rest. */
export const OWNER_RECONCILE_MAX_OPERATIONS = 10;
/** Upper bound of tracked keys in the in-memory fallback. */
export const OWNER_RECONCILE_MAX_KEYS = 10_000;

export type ReconcileLog = (fields: Record<string, unknown>) => void;

export type OwnerReconcileSweep = {
  /** Access budget: all of this owner's open paid operations. False when limited. */
  sweep(ownerUserId: string): Promise<boolean>;
  /** Recovery budget, checked before the route reads anything. */
  admitRecover(ownerUserId: string): Promise<boolean>;
  /** One operation of this owner (call only after admitRecover). */
  reconcile(ownerUserId: string, operationId: string): Promise<ReconcileOutcome>;
  /** Tracked in-memory keys (tests / bound check). */
  trackedKeys(): number;
};

export function createOwnerReconcileSweep(
  ledger: FirestoreReadingCreditLedger,
  options: {
    shared?: SharedWindowStore;
    max?: number;
    windowMs?: number;
    maxKeys?: number;
    nowMs?: () => number;
    log?: ReconcileLog;
  } = {},
): OwnerReconcileSweep {
  const max = options.max ?? OWNER_RECONCILE_MAX;
  const windowMs = options.windowMs ?? OWNER_RECONCILE_WINDOW_MS;
  const maxKeys = options.maxKeys ?? OWNER_RECONCILE_MAX_KEYS;
  const nowMs = options.nowMs ?? Date.now;
  const hits = new Map<string, number[]>();
  const prune = (now: number) => {
    for (const [key, times] of hits) {
      if (times.every((at) => now - at >= windowMs)) hits.delete(key);
    }
    // Still full: drop the oldest-inserted keys (Map keeps insertion order).
    for (const key of hits.keys()) {
      if (hits.size < maxKeys) break;
      hits.delete(key);
    }
  };
  const allow = async (scope: 'access' | 'recover', owner: string): Promise<boolean> => {
    const key = `fortune-reconcile-${scope}:${owner}`;
    if (options.shared) return options.shared.consume(`fortune-reconcile-${scope}`, key, max, windowMs);
    const now = nowMs();
    const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= max) return false;
    if (!hits.has(key) && hits.size >= maxKeys) prune(now);
    recent.push(now);
    hits.delete(key);
    hits.set(key, recent);
    return true;
  };
  const settle = async (owner: string, operationId: string): Promise<ReconcileOutcome> => {
    const outcome = await ledger.reconcileOperation({ ownerUserId: owner, operationId });
    logOutcome(options.log, operationId, outcome);
    return outcome;
  };
  return {
    async sweep(ownerUserId) {
      const owner = ownerUserId.trim();
      if (!owner || !(await allow('access', owner))) return false;
      const open = await ledger.listOpenPaidOperations(owner, undefined, options.log);
      for (const operationId of open.slice(0, OWNER_RECONCILE_MAX_OPERATIONS)) await settle(owner, operationId);
      return true;
    },
    async admitRecover(ownerUserId) {
      const owner = ownerUserId.trim();
      return Boolean(owner) && allow('recover', owner);
    },
    async reconcile(ownerUserId, operationId) {
      return settle(ownerUserId.trim(), operationId);
    },
    trackedKeys() {
      return hits.size;
    },
  };
}

/** Structured events (operationId only) for alerting; no owner, no content. */
export function logOutcome(log: ReconcileLog | undefined, operationId: string, outcome: ReconcileOutcome): void {
  if (!log) return;
  if (outcome.anomaly === 'mismatched_result') log({ event: 'paid_reconcile_mismatched_result', operationId });
  if (outcome.anomaly === 'inconsistent') log({ event: 'paid_reconcile_inconsistent', operationId });
  if (outcome.anomaly === 'resolved_consume') log({ event: 'paid_reconcile_resolved_consume', operationId });
  if (outcome.anomaly === 'evidence_query_failed') log({ event: 'paid_reconcile_evidence_query_failed', operationId });
  if (outcome.disposition === 'not_due') log({ event: 'paid_reconcile_still_unknown', operationId });
}
