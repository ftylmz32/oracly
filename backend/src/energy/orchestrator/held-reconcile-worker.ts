/**
 * D-210 §5 — BOUNDED reconciliation worker of held spend decisions and the
 * operator authority model. This module never imports the orchestrator and
 * holds no engine. FIX 26 binds the existing factory on Play QA only through
 * `POST /v1/internal/spend/held-reconcile` (OIDC via `verifyCloudTask`);
 * production `oracly-api` stays closed. Operator authority minting remains
 * test-runner only (`test_factory_not_allowed` elsewhere).
 *
 * Worker contract:
 *  - batch limit 1..HELD_RECONCILE_MAX_BATCH (hard cap), never unbounded;
 *  - deterministic scan: candidates strictly after the cursor, ascending by
 *    decisionId, de-duplicated; extra candidates beyond the limit are ignored;
 *  - every candidate is reconciled in its OWN transaction (engine), one
 *    failure never stops the batch and is reported with its code;
 *  - idempotent: an already settled decision reports `not_held`; persisted
 *    `unknown` evidence leaves the decision held (`still_held`).
 *
 * Operator authority: an operator step needs an issued authority object (a
 * module-private WeakSet), never a user identity, a plain string or a
 * `{ identityKey }` auth object. There is NO approved production operator
 * boundary (D-208 §3), so authorities can be minted only in the local test
 * runner context (`test_factory_not_allowed` elsewhere).
 */
import type { FirestoreQueryStoreLike } from '../../billing/entitlement-repository.js';
import { findAccountDeletedError } from '../../account/deletion-barrier.js';
import { SPEND_DECISIONS, SpendError, spendTestContextActive } from './spend-decision-model.js';

export const HELD_RECONCILE_MAX_BATCH = 25;

export type HeldCandidate = Readonly<{ decisionId: string; identityKey: string; operationId: string }>;

/** Lists held candidates strictly after `afterDecisionId`, ascending, at most `limit`. */
export type HeldCandidateSource = (afterDecisionId: string | null, limit: number) => Promise<readonly HeldCandidate[]>;

export type HeldReconcileOutcome = 'committed' | 'released' | 'still_held' | 'not_held' | 'skipped_deleted' | 'failed';

export type HeldReconcileItem = Readonly<{ decisionId: string; outcome: HeldReconcileOutcome; code: string | null }>;

export type HeldReconcileReport = Readonly<{
  scanned: number;
  items: readonly HeldReconcileItem[];
  /** decisionId of the last scanned candidate; null when the scan reached the end. */
  nextCursor: string | null;
}>;

export type HeldReconcileOne = (candidate: HeldCandidate) => Promise<'committed' | 'released' | 'still_held' | 'not_held'>;

const HEX64 = /^[a-f0-9]{64}$/;

/** Firestore source (equality on `state` + order by `decisionId`; needs a composite index — none is deployed). */
export function firestoreHeldCandidateSource(store: FirestoreQueryStoreLike): HeldCandidateSource {
  if (!store || typeof store.collection !== 'function') throw new SpendError('not_configured');
  return async (afterDecisionId, limit) => {
    let query = store.collection(SPEND_DECISIONS).where('state', '==', 'held_unknown').orderBy('decisionId', 'asc');
    if (afterDecisionId !== null) query = query.startAfter(afterDecisionId);
    const snap = await query.limit(limit).get();
    return snap.docs.flatMap((doc) => {
      const data = doc.data();
      if (!data || data.decisionId !== doc.id || typeof data.identityKey !== 'string' || typeof data.operationId !== 'string') {
        return [];
      }
      return [Object.freeze({ decisionId: doc.id, identityKey: data.identityKey, operationId: data.operationId })];
    });
  };
}

export async function runHeldReconcileBatch(input: {
  source: HeldCandidateSource;
  reconcileOne: HeldReconcileOne;
  limit: number;
  afterDecisionId?: string | null;
}): Promise<HeldReconcileReport> {
  const { source, reconcileOne, limit } = input;
  const after = input.afterDecisionId ?? null;
  if (typeof source !== 'function' || typeof reconcileOne !== 'function') throw new SpendError('not_configured');
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > HELD_RECONCILE_MAX_BATCH) {
    throw new SpendError('invalid_input');
  }
  if (after !== null && (typeof after !== 'string' || !HEX64.test(after))) throw new SpendError('invalid_input');
  const listed = await source(after, limit);
  if (!Array.isArray(listed)) throw new SpendError('unavailable');
  const seen = new Set<string>();
  const candidates = listed
    .filter((c): c is HeldCandidate => !!c && typeof c.decisionId === 'string' && HEX64.test(c.decisionId)
      && (after === null || c.decisionId > after))
    .filter((c) => (seen.has(c.decisionId) ? false : (seen.add(c.decisionId), true)))
    .sort((a, b) => (a.decisionId < b.decisionId ? -1 : a.decisionId > b.decisionId ? 1 : 0))
    .slice(0, limit);
  const items: HeldReconcileItem[] = [];
  for (const candidate of candidates) {
    try {
      const outcome = await reconcileOne(Object.freeze({ ...candidate }));
      items.push(Object.freeze({ decisionId: candidate.decisionId, outcome, code: null }));
    } catch (error) {
      if (findAccountDeletedError(error)) {
        items.push(Object.freeze({ decisionId: candidate.decisionId, outcome: 'skipped_deleted' as const, code: 'account_deleted' }));
        continue;
      }
      const code = error instanceof SpendError ? error.code : 'unavailable';
      items.push(Object.freeze({ decisionId: candidate.decisionId, outcome: 'failed' as const, code }));
    }
  }
  const nextCursor = candidates.length === limit ? candidates[candidates.length - 1].decisionId : null;
  return Object.freeze({ scanned: candidates.length, items: Object.freeze(items), nextCursor });
}

// ---------------------------------------------------------------- operator authority

export type HeldOperatorAuthority = Readonly<{ kind: 'held_operator'; operatorId: string }>;

/** Operator principals are namespaced; a user identity (e.g. `sub:…`) never matches. */
const OPERATOR_ID = /^operator:[a-z0-9][a-z0-9._-]{2,63}$/;
const REASON_MIN = 12;
const REASON_MAX = 500;
const authorities = new WeakSet<object>();

/**
 * Mints an operator authority. No production operator boundary is approved,
 * so this works ONLY inside the local test runner context.
 */
export function issueHeldOperatorAuthority(operatorId: string): HeldOperatorAuthority {
  if (!spendTestContextActive()) throw new SpendError('test_factory_not_allowed');
  if (typeof operatorId !== 'string' || !OPERATOR_ID.test(operatorId)) throw new SpendError('operator_not_authorized');
  const authority = Object.freeze({ kind: 'held_operator' as const, operatorId });
  authorities.add(authority);
  return authority;
}

/** The operator id of an ISSUED authority; never the subject identity itself. */
export function requireHeldOperatorAuthority(value: unknown, subjectIdentityKey: string): string {
  if (!spendTestContextActive()) throw new SpendError('operator_not_authorized');
  if (typeof value !== 'object' || value === null || !authorities.has(value)) throw new SpendError('operator_not_authorized');
  const operatorId = (value as HeldOperatorAuthority).operatorId;
  if (!OPERATOR_ID.test(operatorId) || operatorId === subjectIdentityKey) throw new SpendError('operator_not_authorized');
  return operatorId;
}

/** Mandatory, bounded, single-line reason of a manual decision. */
export function requireOperatorReason(value: unknown): string {
  if (typeof value !== 'string') throw new SpendError('invalid_input');
  const reason = value.trim();
  // eslint-disable-next-line no-control-regex
  if (reason.length < REASON_MIN || reason.length > REASON_MAX || /[\u0000-\u001f\u007f]/.test(reason)) {
    throw new SpendError('invalid_input');
  }
  return reason;
}
