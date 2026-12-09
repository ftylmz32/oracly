/**
 * D-211 §4 — held readiness: SLA parameters (auto ≤ 1 h, manual ≤ 72 h,
 * evidence window 5 days) are information only; user-visible read-only
 * status (held / under_review); identity-free operator review record design;
 * the worker / operator stay in the local test runner context (PO-2 / PO-4 /
 * PO-5 not approved).
 *
 * LOCAL ONLY: MemoryDocumentStore (serialized transactions, not Firestore
 * behaviour), synthetic owners / energy. The "production context" is
 * simulated by environment stubs only.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import {
  assessHeldSla,
  buildHeldReviewRecord,
  PO_D211_HELD_SLA_TARGETS,
  readSpendUserStatus,
  SPEND_HELD_REVIEWS,
} from '../src/energy/orchestrator/held-support.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, parseDecision, SpendError } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createHeldOperatorPort,
  createHeldReconcileWorker,
  createSpendOrchestrator,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT } from '../src/reading/operation-model.js';

const A = 'sub:d211-held-owner-a';
const B = 'sub:d211-held-owner-b';
const HOUR = 3_600_000;
const T0 = Date.parse('2026-12-09T09:00:00Z');
const clock = { now: () => new Date(T0) };
const op = (n: number) => n.toString(16).padStart(32, 'b');
type Store = FirestoreLike & { docs: Map<string, Record<string, unknown>> };
const snapshot = (s: Store) => JSON.stringify([...s.docs.entries()].sort());

afterEach(() => {
  vi.unstubAllEnvs();
});

function seedOperation(store: Store, operationId: string, status: string) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: A, readingType: 'coffee', language: 'tr', status,
    createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
}

function seedEnergy(store: Store, units: number) {
  const sourceRef = 'synthetic\0d211-held-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  store.docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey: A, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
  });
  store.docs.set(`energyBalances/${balanceId(A)}`, {
    schemaVersion: 1, identityKey: A, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

const standIn = (adapterId: 'fortune_pack' | 'reading_commerce' | 'deep_tarot_pass'): ProtectedRightAdapter => Object.freeze({
  adapterId, supports: () => false, prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); }, getHolding: async () => 0,
});

function baseDeps(store: Store): Partial<SpendOrchestratorDeps> {
  return {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d211-held', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [standIn('fortune_pack'), standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: {},
  };
}

/** A reserved energy decision parked held_unknown at `heldAtMs` (operation still processing). */
async function heldDecision(n: number, heldAtMs: number) {
  const store = new MemoryDocumentStore() as unknown as Store;
  seedEnergy(store, 13);
  seedOperation(store, op(n), 'waiting');
  const port = createSpendOrchestrator(store, clock, baseDeps(store));
  await port.reserve({ identityKey: A }, { operationId: op(n) });
  store.docs.set(`readingOperations/${op(n)}`, { ...store.docs.get(`readingOperations/${op(n)}`)!, status: 'processing' });
  const decisionId = decisionIdFor(A, op(n));
  const path = `spendDecisions/${decisionId}`;
  store.docs.set(path, { ...store.docs.get(path)!, state: 'held_unknown', heldAtMs });
  return { store, port, decisionId, operationId: op(n) };
}

describe('D-211 §4 — SLA parameters are information, never authority', () => {
  it('PO targets: automatic ≤ 1 h, manual ≤ 72 h, evidence window 5 days', () => {
    expect(PO_D211_HELD_SLA_TARGETS).toEqual({ autoReconcileMs: HOUR, manualReviewMs: 72 * HOUR, evidenceWindowMs: 120 * HOUR });
    expect(Object.isFrozen(PO_D211_HELD_SLA_TARGETS)).toBe(true);
  });

  it('assessHeldSla: elapsed flags per target; authorizesSettlement is always false', () => {
    const at = (age: number) => assessHeldSla(PO_D211_HELD_SLA_TARGETS, { heldAtMs: T0, nowMs: T0 + age });
    expect(at(HOUR - 1)).toEqual({ autoWindowElapsed: false, escalateToManual: false, manualDeadlineElapsed: false, windowElapsed: false, authorizesSettlement: false });
    expect(at(HOUR)).toMatchObject({ autoWindowElapsed: true, escalateToManual: true, manualDeadlineElapsed: false, windowElapsed: false });
    expect(at(72 * HOUR)).toMatchObject({ manualDeadlineElapsed: true, windowElapsed: false });
    expect(at(120 * HOUR)).toMatchObject({ windowElapsed: true, authorizesSettlement: false });
    expect(() => assessHeldSla({ autoReconcileMs: 0, manualReviewMs: 1, evidenceWindowMs: 2 }, { heldAtMs: 0, nowMs: 0 })).toThrow();
    expect(() => assessHeldSla({ autoReconcileMs: 3, manualReviewMs: 2, evidenceWindowMs: 4 }, { heldAtMs: 0, nowMs: 0 })).toThrow();
  });

  it('an elapsed window never settles: the local worker leaves an unknown-evidence decision held (no refund, no consumption)', async () => {
    const h = await heldDecision(1, T0 - 200 * HOUR);
    expect(assessHeldSla(PO_D211_HELD_SLA_TARGETS, { heldAtMs: T0 - 200 * HOUR, nowMs: T0 }).windowElapsed).toBe(true);
    const before = snapshot(h.store);
    const worker = createHeldReconcileWorker(h.store, clock, {
      ...baseDeps(h.store),
      candidates: async () => [{ decisionId: h.decisionId, identityKey: A, operationId: h.operationId }],
    });
    const report = await worker.runBatch({ limit: 5 });
    expect(report.items).toEqual([{ decisionId: h.decisionId, outcome: 'still_held', code: null }]);
    expect(snapshot(h.store)).toBe(before);
  });

  it('PO-2 / PO-4 / PO-5 not approved: worker and operator port refused in a simulated production context', () => {
    const store = new MemoryDocumentStore() as unknown as Store;
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    const code = (fn: () => unknown) => {
      try { fn(); return 'ok'; } catch (e) { return e instanceof SpendError ? e.code : 'other'; }
    };
    expect(code(() => createHeldReconcileWorker(store, clock, { ...baseDeps(store), candidates: async () => [] }))).toBe('test_factory_not_allowed');
    expect(code(() => createHeldOperatorPort(store, clock, baseDeps(store)))).toBe('test_factory_not_allowed');
  });
});

describe('D-211 §4 — support path: user-visible status and operator review record', () => {
  it('status: none → in_progress → held → under_review (auto target elapsed or review record) → completed / returned', async () => {
    const at = { nowMs: T0, sla: PO_D211_HELD_SLA_TARGETS };
    const store = new MemoryDocumentStore() as unknown as Store;
    seedEnergy(store, 13);
    seedOperation(store, op(2), 'waiting');
    expect(await readSpendUserStatus(store, { identityKey: A, operationId: op(2) }, at)).toEqual({ status: 'none', supportReference: null });
    const port = createSpendOrchestrator(store, clock, baseDeps(store));
    await port.reserve({ identityKey: A }, { operationId: op(2) });
    expect(await readSpendUserStatus(store, { identityKey: A, operationId: op(2) }, at)).toEqual({ status: 'in_progress', supportReference: op(2) });
    await port.release({ identityKey: A, operationId: op(2) });
    expect((await readSpendUserStatus(store, { identityKey: A, operationId: op(2) }, at)).status).toBe('returned');

    const fresh = await heldDecision(3, T0 - 10 * 60_000);
    const before = snapshot(fresh.store);
    expect(await readSpendUserStatus(fresh.store, { identityKey: A, operationId: op(3) }, at)).toEqual({ status: 'held', supportReference: op(3) });
    fresh.store.docs.set(`${SPEND_HELD_REVIEWS}/${fresh.decisionId}`, { status: 'open' });
    expect((await readSpendUserStatus(fresh.store, { identityKey: A, operationId: op(3) }, at)).status).toBe('under_review');
    const old = await heldDecision(4, T0 - 2 * HOUR);
    expect((await readSpendUserStatus(old.store, { identityKey: A, operationId: op(4) }, at)).status).toBe('under_review');
    // read only
    fresh.store.docs.delete(`${SPEND_HELD_REVIEWS}/${fresh.decisionId}`);
    expect(snapshot(fresh.store)).toBe(before);
    // another identity sees nothing
    expect(await readSpendUserStatus(fresh.store, { identityKey: B, operationId: op(3) }, at)).toEqual({ status: 'none', supportReference: null });
  });

  it('review record: identity-free (no identityKey / operationId / uid), due times from the SLA parameters, only for held decisions', async () => {
    const h = await heldDecision(5, T0 - HOUR);
    const decision = parseDecision(h.store.docs.get(`spendDecisions/${h.decisionId}`), h.decisionId, A);
    const record = buildHeldReviewRecord(decision, PO_D211_HELD_SLA_TARGETS, 'operation_in_progress', T0);
    expect(record).toEqual({
      schemaVersion: 1, decisionId: h.decisionId, readingKind: 'coffee', kind: 'energy', adapterId: null,
      heldAtMs: T0 - HOUR, enqueuedAtMs: T0, autoDueAtMs: T0, manualDueAtMs: T0 + 71 * HOUR,
      evidenceWindowEndsAtMs: T0 + 119 * HOUR, evidenceBasis: 'operation_in_progress', status: 'open',
    });
    const json = JSON.stringify(record);
    expect(json).not.toContain(A);
    expect(json).not.toContain(h.operationId);
    expect(Object.keys(record)).not.toContain('identityKey');
    expect(() => buildHeldReviewRecord({ ...decision, state: 'reserved', heldAtMs: null }, PO_D211_HELD_SLA_TARGETS, 'operation_in_progress', T0)).toThrow();
  });
});
