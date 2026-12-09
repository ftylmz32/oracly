/**
 * D-222 BACKEND-2 — TX-C (atomic budget refusal: provider block + right refund in ONE
 * transaction), TX-0 (AI budget admission before the user's right is reserved), E1 / KİLİT 1
 * (evidence-based reconciliation of reserved decisions), Coffee V3 multi-stage refusal, K5 D,
 * flag-off settlement (G2 / §6).
 *
 * LOCAL ONLY: in-memory MemoryDocumentStore (serialized transactions: buffered writes, nothing on
 * throw — NOT real Firestore behaviour), the REAL FirestoreSpendGuard / provider stage repository /
 * operation repository / reading-flow settlement on that store, a FAKE orchestrator read phase that
 * mirrors the engine's reading-flow rules (barrier first, target state = no-op replay, held →
 * reservation_held, release refused once a result is stored) and FAKE provider entries (no AI /
 * network call). Not emulator evidence, not production evidence.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_RECEIPTS,
  accountDeletionReceiptId,
  assertNoDeletionBarrier,
} from '../src/account/deletion-barrier.js';
import type { FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreSpendGuard, spendScopeHash, type SpendGuard } from '../src/ai/spend-guard.js';
import { loadConfig } from '../src/config.js';
import { readSpendDecisionForProcessing } from '../src/energy/orchestrator/spend-processor-gate.js';
import { SpendError } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  coffeeOperationSpendScopes,
  createOrphanReservedReconcileWorker,
  readProviderEvidence,
  reconcileOrphanReserved,
} from '../src/energy/orchestrator/orphan-reserved-reconcile.js';
import { ErrorCode, ProxyError } from '../src/errors.js';
import type { ServerClock } from '../src/reading/clock.js';
import { coffeeBudgetAdmissionKey, createCoffeeBudgetAdmission } from '../src/reading/coffee-budget-admission.js';
import { resolveCoffeeSpendSettlementPort } from '../src/reading/coffee-spend-port-resolver.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { parseStoredRecord, toStoredDocument, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { createOperationTransitionPort, FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import {
  bindPaidReadingSettlement,
  PaidReadingSettlementPhaseError,
  type PaidReadingSettleInput,
} from '../src/reading/paid-reading-settlement.js';
import { createProductionReadingWiring } from '../src/reading/production-wiring.js';
import { FirestoreProviderStageRepository } from '../src/reading/provider-stage-repository.js';
import { ReadingFlow, type CoffeeSpendBinding, type CoffeeSpendReservePort } from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';

class FixedClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

/** Transaction reads of `aiSpendScopes/*` fail while `failScopes` is set (failure injection). */
class ScopeFailStore extends MemoryDocumentStore {
  failScopes = false;
  override runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return super.runTransaction((tx) => fn({
      ...tx,
      get: (ref) => {
        if (this.failScopes && String((ref as { path?: string }).path).startsWith('aiSpendScopes/')) {
          return Promise.reject(new Error('scope_read_failed'));
        }
        return tx.get(ref);
      },
    }));
  }
}

const OWNER = 'u'.repeat(32);
const IMAGE = Buffer.from('coffee-cup-image');
const T0 = Date.parse('2026-12-07T10:00:00.000Z');
const CAP = 1_000_000;
const CEILING = 100_000;
const POLICY = () => provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const k0Path = (operationId: string) => `aiSpendHolds/${sha(coffeeBudgetAdmissionKey(operationId))}`;
const spendGuardRefusal = () => new ProxyError(ErrorCode.spendGuard, 503, { spendGuardReason: 'cap_reached' });

/** Fake orchestrator (decision + source docs) whose read phase mirrors the engine rules. */
function fakeEngine(store: MemoryDocumentStore) {
  const calls = { reserve: 0, prepare: 0, applied: 0, hold: 0 };
  const order: string[] = [];
  const controls = {
    failPrepare: false, reserveThrows: false, decisionUnreadable: false,
    // D-222 P1-A fixtures: no spend source; a reservation that commits and then loses its response.
    noSource: false, throwAfterCommit: false,
  };
  const decisionRef = (operationId: string) => store.collection('spendDecisions').doc(operationId);
  const sourceRef = (operationId: string) => store.collection('spendSources').doc(operationId);

  const reserve = async ({ identityKey, operationId }: { identityKey: string; operationId: string }) => {
    calls.reserve += 1;
    if (controls.reserveThrows) throw new Error('lost_response');
    if (controls.noSource) return 'no_source' as const;
    const done = await store.runTransaction(async (tx) => {
      await assertNoDeletionBarrier(tx, store, identityKey);
      const existing = await tx.get(decisionRef(operationId));
      if (existing.exists) return 'reserved' as const;
      const op = parseStoredRecord((await tx.get(store.collection('readingOperations').doc(operationId))).data());
      if (!op || op.ownerUserId !== identityKey || op.status !== 'waiting') throw new Error('not_reservable');
      tx.set(decisionRef(operationId), { identityKey, state: 'reserved' });
      tx.set(sourceRef(operationId), { state: 'reserved' });
      return 'reserved' as const;
    });
    if (controls.throwAfterCommit) throw new Error('lost_response_after_commit');
    return done;
  };

  const prepare = async (
    tx: FirestoreTransactionLike,
    input: { identityKey: string; operationId: string; action: 'commit' | 'release' | 'hold' },
  ) => {
    calls.prepare += 1;
    order.push('orchestrator_read');
    await assertNoDeletionBarrier(tx, store, input.identityKey);
    const snap = await tx.get(decisionRef(input.operationId));
    if (!snap.exists) return null;
    const state = snap.data()?.state;
    const target = input.action === 'commit' ? 'committed' : 'released';
    if (state === target) return { apply: () => { order.push('orchestrator_noop'); } };
    if (state === 'released') throw new SpendError('reservation_released');
    if (state === 'committed') throw new SpendError('reservation_committed');
    if (state === 'held_unknown') throw new SpendError('reservation_held');
    if (state !== 'reserved') throw new SpendError('corrupt_state');
    if (controls.failPrepare) throw new Error('orchestrator_read_phase_failed');
    if (input.action === 'release' &&
        (await tx.get(store.collection('readingOperationResults').doc(input.operationId))).exists) {
      throw new SpendError('invalid_state');
    }
    return {
      apply: () => {
        calls.applied += 1;
        order.push('orchestrator_write');
        tx.set(decisionRef(input.operationId), { ...snap.data(), state: target });
        tx.set(sourceRef(input.operationId), { state: input.action === 'commit' ? 'consumed' : 'returned' });
      },
    };
  };

  const decisionState = async (operationId: string) =>
    ((await decisionRef(operationId).get()).data()?.state as string | undefined) ?? null;

  const hold = async (operationId: string) => {
    calls.hold += 1;
    return store.runTransaction(async (tx) => {
      const snap = await tx.get(decisionRef(operationId));
      if (snap.data()?.state === 'held_unknown') return 'replayed' as const;
      if (snap.data()?.state !== 'reserved') throw new SpendError('invalid_state');
      tx.set(decisionRef(operationId), { ...snap.data(), state: 'held_unknown' });
      return 'held' as const;
    });
  };

  const state = async (operationId: string) => ({
    decision: (await decisionRef(operationId).get()).data()?.state as string | undefined,
    source: (await sourceRef(operationId).get()).data()?.state as string | undefined,
  });
  return { calls, order, controls, reserve, prepare, decisionState, hold, state };
}

type Harness = ReturnType<typeof harness>;

function harness(options: {
  store?: MemoryDocumentStore;
  clock?: FixedClock;
  engine?: ReturnType<typeof fakeEngine>;
  /** Flag on: the create reserve port (with the TX-0 admission unless `admission: false`). */
  port?: boolean;
  binding?: boolean;
  admission?: boolean;
  guard?: SpendGuard | null;
  ceiling?: number | null;
  ai?: () => Promise<Record<string, unknown>>;
  coffeeV3?: (input: { operationId: string }) => Promise<Record<string, unknown>>;
} = {}) {
  const store = options.store ?? new MemoryDocumentStore();
  const clock = options.clock ?? new FixedClock(T0);
  const engine = options.engine ?? fakeEngine(store);
  const repository = new FirestoreReadingOperationRepository(store);
  const guard: SpendGuard | null = options.guard === undefined
    ? new FirestoreSpendGuard(store, CAP, false, () => clock.now())
    : options.guard;
  const admission = createCoffeeBudgetAdmission(guard, options.ceiling === undefined ? CEILING : options.ceiling);
  const ledger = { async prepareSettleOperationWithin() { return { next: null, bound: null, apply() {} }; } };
  const settle = bindPaidReadingSettlement(store, clock, ledger as never, engine.prepare as never, createOperationTransitionPort(repository));
  /** D-222 P1-A — K0 returns by the CREATE (reserve port), with failure injection. */
  const createRelease = { calls: 0, fail: false };
  const binding: CoffeeSpendBinding = {
    async decisionForProcessing({ identityKey, operationId }) {
      const state = await engine.decisionState(operationId);
      if (state === null) return readSpendDecisionForProcessing(store, { identityKey, operationId });
      return state === 'reserved' ? 'reserved' : 'refuse';
    },
    settle: (input: PaidReadingSettleInput) => settle(input),
    held: {
      decisionState: ({ operationId }) => engine.decisionState(operationId),
      hold: ({ operationId }) => engine.hold(operationId),
    },
    budgetAdmission: { release: (input) => admission.release(input) },
  };
  const port: CoffeeSpendReservePort = {
    reserve: (input) => engine.reserve(input),
    decisionForProcessing: async ({ operationId }) => {
      if (engine.controls.decisionUnreadable) throw new Error('decision_unreadable');
      return (await engine.decisionState(operationId)) === null ? 'not_required' : 'reserved';
    },
    settle: (input) => settle(input),
    ...(options.admission === false ? {} : {
      budgetAdmission: {
        admit: (input) => admission.admit(input),
        release: async (input) => {
          if (createRelease.fail) throw new Error('k0_release_failed');
          createRelease.calls += 1;
          return admission.release(input);
        },
      },
    }),
  };
  const operations = new ReadingOperationService(
    repository, clock, POLICY(), undefined, undefined, options.port ? port : null,
  );
  const legacy = {
    settleOperation: vi.fn(async () => null),
    restoreByOperation: vi.fn(async () => false),
    noteCompleted: vi.fn(async () => undefined),
  };
  const fortuneCredits = { inspectByOperation: async () => null, settleOperation: legacy.settleOperation, reconcileAfterMs: null };
  const entitlements = { restoreByOperation: legacy.restoreByOperation, noteCompleted: legacy.noteCompleted };
  const flow = new ReadingFlow(store, clock, operations, null, entitlements as never, fortuneCredits as never);
  if (options.binding) flow.setCoffeeSpendBinding(binding);
  const ai = {
    handle: vi.fn(options.ai ?? (async () => ({ overall: 'kahve okuması' }))),
    coffeeV3: vi.fn(options.coffeeV3 ?? (async () => ({ overall: 'kahve okuması v3' }))),
  };
  const results = {
    persistOnce: vi.fn(async (record: { resultId: string; operationId: string; ownerUserId: string; readingType: string }) => {
      await store.runTransaction(async (tx) => {
        tx.set(store.collection('readingOperationResults').doc(record.operationId), {
          ownerUserId: record.ownerUserId, operationId: record.operationId,
          readingType: record.readingType, resultId: record.resultId,
        });
      });
      return { resultId: record.resultId };
    }),
    claimNotificationDispatch: vi.fn(async () => 'claimed'),
    markNotificationSent: vi.fn(async () => undefined),
  };
  const stagedRepository = {
    get: async () => ({
      uploadState: 'complete',
      checksumSha256: sha256Buffer(IMAGE),
      contentType: 'image/jpeg',
      handSide: null,
    }),
  };
  const stagedImages = {
    hasAnyCoffeeV2Slot: async () => false,
    retrieveForProcessing: async () => ({ bytes: IMAGE }),
    retrieveCoffeeV3ForProcessing: async () => [
      { slot: 'a', bytes: IMAGE, mimeType: 'image/jpeg' },
      { slot: 'b', bytes: IMAGE, mimeType: 'image/jpeg' },
      { slot: 'c', bytes: IMAGE, mimeType: 'image/jpeg' },
    ],
    delete: vi.fn(async () => undefined),
    deleteCoffeeV3Slots: vi.fn(async () => undefined),
  };
  const notifier = { notifyCompleted: vi.fn(async () => undefined) };
  const stages = new FirestoreProviderStageRepository(store, clock);
  const processor = new ReadingProcessor(
    repository, flow, stagedRepository as never, stagedImages as never, results as never,
    ai as never, clock, notifier, false, stages,
  );
  const createCoffee = (sourceRequestId = 'coffee-src-0001') =>
    operations.create({ ownerUserId: OWNER, readingType: 'coffee', sourceRequestId });
  const createCoffeeV3 = (sourceRequestId = 'coffee-v3-src-0001') =>
    operations.create({
      ownerUserId: OWNER, readingType: 'coffee', sourceRequestId, coffeeIntention: 'aşk',
      coffeeInputContract: 'trusted_intention_v1', coffeeCaptureContract: 'three_view_v3',
    });
  const runWorker = async (operationId: string) => {
    clock.advance(60_000);
    return processor.process(operationId);
  };
  const raw = (operationId: string) => store.docs.get(`readingOperations/${operationId}`);
  const docsWith = (prefix: string) => [...store.docs.keys()].filter((k) => k.startsWith(prefix));
  const snapshot = () => JSON.stringify([...store.docs.entries()].sort(([a], [b]) => (a < b ? -1 : 1)));
  return {
    store, clock, engine, guard, admission, binding, settle, operations, createRelease, flow, ai, results, notifier, legacy,
    processor, stages, createCoffee, createCoffeeV3, runWorker, raw, docsWith, snapshot,
  };
}

function sha256Buffer(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function setOperation(h: Harness, operationId: string, patch: Partial<ReadingOperationRecord>): void {
  const current = parseStoredRecord(h.raw(operationId));
  if (!current) throw new Error('fixture_operation_missing');
  h.store.docs.set(`readingOperations/${operationId}`, toStoredDocument({ ...current, ...patch }));
}

function deletionBarrier(store: MemoryDocumentStore): void {
  store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });
}

// ===================================================================== TX-C

describe('D-222 TX-C — budget refusal: provider block + right refund in ONE transaction', () => {
  it('C1 refusal → operation failed + decision released + source returned + stage rejected_terminal (one commit)', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.raw(op.operationId)).toMatchObject({ status: 'failed', failureCode: 'unavailable' });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(await h.stages.get(op.operationId)).toMatchObject({
      state: 'rejected_terminal', providerErrorCode: 'spend_guard', spendScopeRequestsAtReject: 0,
    });
    expect(h.engine.calls.applied).toBe(1);
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  it('C2 a late worker never starts the provider again (claimAttempt never initiates)', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(await h.runWorker(op.operationId)).toBe('noop');
    expect(await h.stages.claimAttempt(op.operationId, OWNER)).toMatchObject({ state: 'rejected_terminal', initiate: false });
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.engine.calls.applied).toBe(1);
  });

  it('C3 a second release is a no-op: nothing changes, no second refund', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    const before = h.snapshot();
    const attemptId = (await h.stages.get(op.operationId)).attemptId!;
    const again = await h.flow.failSpendBudgetRejected(
      { ownerUserId: OWNER, operationId: op.operationId },
      (tx) => h.stages.prepareRejectTerminalWithin(tx, {
        operationId: op.operationId, ownerUserId: OWNER, attemptId, providerErrorCode: 'spend_guard',
        spendScopes: coffeeOperationSpendScopes(op.operationId),
      }),
    );
    expect(again.status).toBe('failed');
    expect(h.engine.calls.applied).toBe(1);
    expect(h.engine.order).toContain('orchestrator_noop');
    // Same content (the only rewrite is the unchanged operation document of the no-op transition).
    expect(h.snapshot()).toBe(before);
  });

  it('C4 concurrent claim (stage no longer this in-flight attempt) → nothing written, held, never refunded', async () => {
    let h: Harness;
    h = harness({
      port: true, binding: true,
      ai: async () => {
        // Another delivery's claim finds the attempt in flight → provider_outcome_unknown.
        const ids = h.docsWith('readingOperations/').map((k) => k.split('/')[1]!);
        await h.stages.claimAttempt(ids[0]!, OWNER);
        throw spendGuardRefusal();
      },
    });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed'); // paid_held → failed (processor mapping)
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'provider_outcome_unknown' });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'held_unknown', source: 'reserved' });
    expect(h.raw(op.operationId)?.status).toBe('processing');
    expect(h.engine.calls.applied).toBe(0);
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  it('C5 transient failure of the orchestrator read phase → nothing written (no partial refund, no partial block)', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    h.engine.controls.failPrepare = true;
    await expect(h.runWorker(op.operationId)).rejects.toBeDefined();
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'in_flight' });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.raw(op.operationId)?.status).toBe('processing');
    expect(h.engine.calls.applied).toBe(0);
  });

  it('C6 failure in the stage read phase (spend scope read) → nothing written', async () => {
    const store = new ScopeFailStore();
    const h = harness({ store, port: true, binding: true, ai: async () => { store.failScopes = true; throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    await expect(h.runWorker(op.operationId)).rejects.toBeDefined();
    store.failScopes = false;
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'in_flight' });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.raw(op.operationId)?.status).toBe('processing');
    expect(h.engine.calls.applied).toBe(0);
  });

  it('C7 account-deletion barrier → owner_deleted, nothing written (barrier read first in the transaction)', async () => {
    let h: Harness;
    h = harness({ port: true, binding: true, ai: async () => { deletionBarrier(h.store); throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('owner_deleted');
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'in_flight' });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.raw(op.operationId)?.status).toBe('processing');
  });

  it('C8 every read before every write; a read in the write phase writes nothing', async () => {
    const h = harness({ port: true });
    const op = await h.createCoffee();
    const order = h.engine.order;
    order.length = 0;
    await h.settle({
      ownerUserId: OWNER, operationId: op.operationId, disposition: 'refund',
      apply: (r) => ({ ...r, status: 'failed', failureCode: 'unavailable' }),
      alsoWithin: async () => { order.push('also_read'); return { apply: () => { order.push('also_write'); } }; },
    });
    expect(order).toEqual(['orchestrator_read', 'also_read', 'orchestrator_write', 'also_write']);

    const second = await h.createCoffee('coffee-src-0002');
    const before = h.snapshot();
    await expect(h.settle({
      ownerUserId: OWNER, operationId: second.operationId, disposition: 'refund',
      apply: (r) => ({ ...r, status: 'failed', failureCode: 'unavailable' }),
      alsoWithin: async (tx) => ({ apply: () => { void tx.get(h.store.collection('x').doc('y')); } }),
    })).rejects.toBeInstanceOf(PaidReadingSettlementPhaseError);
    expect(h.snapshot()).toBe(before);
  });

  it('C9 no decision (own === null) → alsoWithin is never called, nothing written', async () => {
    const h = harness();
    const op = await h.createCoffee();
    const also = vi.fn(async () => ({ apply: () => undefined }));
    const before = h.snapshot();
    expect(await h.settle({
      ownerUserId: OWNER, operationId: op.operationId, disposition: 'refund',
      apply: (r) => ({ ...r, status: 'failed', failureCode: 'unavailable' }), alsoWithin: also,
    })).toBeNull();
    expect(also).not.toHaveBeenCalled();
    expect(h.snapshot()).toBe(before);
  });

  it('C10 a held decision → failSpendBudgetRejected writes nothing', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    h.store.docs.set(`spendDecisions/${op.operationId}`, { identityKey: OWNER, state: 'held_unknown' });
    const before = h.snapshot();
    const out = await h.flow.failSpendBudgetRejected({ ownerUserId: OWNER, operationId: op.operationId }, null);
    expect(out.status).toBe('waiting');
    expect(h.snapshot()).toBe(before);
    expect(h.engine.calls.applied).toBe(0);
  });

  it('C11 a legacy (non-decision) reading keeps its previous path: no terminal mark, legacy settle', async () => {
    const h = harness({ binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'in_flight' });
    expect(h.legacy.settleOperation).toHaveBeenCalledTimes(1);
    expect(h.engine.calls.applied).toBe(0);
  });

  it('C12 a pre-D-222 residue (terminal spend_guard stage + reserved decision) is released once, re-verified in the same transaction, provider 0', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    h.store.docs.set(`readingProviderStages/${op.operationId}`, {
      operationId: op.operationId, ownerUserId: OWNER, state: 'rejected_terminal', providerErrorCode: 'spend_guard',
      attemptId: `${op.operationId}:provider:1`, attemptCount: 1, startedAtMs: T0, updatedAtMs: T0,
    });
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.engine.calls.applied).toBe(1);
    expect(await h.runWorker(op.operationId)).toBe('noop');
    expect(h.engine.calls.applied).toBe(1);
  });
});

// ===================================================================== TX-0

describe('D-222 TX-0 — AI budget admission before the user right is reserved', () => {
  it('A1 refused admission → no decision, no energy / source, no stage, no hold; the waiting operation fails (unavailable)', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(T0);
    const guard = new FirestoreSpendGuard(store, CEILING - 1, false, () => clock.now());
    const h = harness({ store, clock, guard, port: true, binding: true });
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'unavailable' });
    const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
    expect(h.raw(id)?.status).toBe('failed');
    expect(h.engine.calls.reserve).toBe(0);
    expect(await h.engine.state(id)).toEqual({ decision: undefined, source: undefined });
    expect(h.docsWith('aiSpendHolds/')).toEqual([]);
    expect(h.docsWith('readingProviderStages/')).toEqual([]);
    expect(h.ai.handle).not.toHaveBeenCalled();
  });

  it('A2 admitted → one deterministic K0 hold, no scope; a replayed create never makes a second budget reservation', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    expect(h.store.docs.get(k0Path(op.operationId))).toMatchObject({ status: 'held', ceilingMicros: CEILING });
    expect(h.store.docs.get(k0Path(op.operationId))).not.toHaveProperty('scopeHash');
    expect(h.docsWith('aiSpendScopes/')).toEqual([]);
    const again = await h.createCoffee();
    expect(again.operationId).toBe(op.operationId);
    expect(h.docsWith('aiSpendHolds/')).toEqual([k0Path(op.operationId)]);
    expect(h.docsWith('spendDecisions/')).toHaveLength(1);
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });

  it('A3 fail-closed: no guard / no configured ceiling refuses every spend-paid create; the config has no default value', async () => {
    expect(loadConfig({}).coffeeBudgetAdmissionCeilingMicros).toBeNull();
    expect(loadConfig({ ORACLY_COFFEE_BUDGET_ADMISSION_CEILING_USD: '0.25' }).coffeeBudgetAdmissionCeilingMicros).toBe(250_000);
    expect(loadConfig({ ORACLY_COFFEE_BUDGET_ADMISSION_CEILING_USD: 'abc' }).coffeeBudgetAdmissionCeilingMicros).toBeNull();
    for (const variant of [{ guard: null }, { ceiling: null }] as const) {
      const h = harness({ ...variant, port: true, binding: true });
      expect(h.admission.configured).toBe(false);
      await expect(h.createCoffee()).rejects.toMatchObject({ code: 'unavailable' });
      expect(h.engine.calls.reserve).toBe(0);
      expect(h.docsWith('spendDecisions/')).toEqual([]);
    }
  });

  it('A4 the worker releases K0 (actual 0) before the provider stage claim; a release failure writes no stage (retry)', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(T0);
    const real = new FirestoreSpendGuard(store, CAP, false, () => clock.now());
    let failSettle = false;
    const guard: SpendGuard = {
      reserve: (input) => real.reserve(input),
      settle: async (input) => {
        if (failSettle) { failSettle = false; throw new Error('settle_failed'); }
        return real.settle(input);
      },
    };
    const seen: Array<{ k0: unknown; stage: unknown }> = [];
    let h: Harness;
    h = harness({
      store, clock, guard, port: true, binding: true,
      ai: async () => {
        const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
        seen.push({ k0: store.docs.get(k0Path(id))?.status, stage: store.docs.get(`readingProviderStages/${id}`)?.state });
        return { overall: 'kahve okuması' };
      },
    });
    const op = await h.createCoffee();
    failSettle = true;
    await expect(h.runWorker(op.operationId)).rejects.toBeDefined();
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'not_started' });
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(store.docs.get(k0Path(op.operationId))?.status).toBe('held');
    expect(await h.runWorker(op.operationId)).toBe('completed');
    expect(seen).toEqual([{ k0: 'settled', stage: 'in_flight' }]);
    expect(store.docs.get(k0Path(op.operationId))).toMatchObject({ status: 'settled', countedMicros: 0 });
    const day = [...store.docs.entries()].find(([k]) => k.startsWith('aiSpendDays/'))![1];
    expect(day).toMatchObject({ totalMicros: 0, heldMicros: 0 });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'committed', source: 'consumed' });
  });

  it('A5 crash between K0 and the decision: the worker refuses (no decision), returns K0, no stage, provider 0', async () => {
    const h = harness({ port: true, binding: true });
    h.engine.controls.reserveThrows = true;
    h.engine.controls.decisionUnreadable = true;
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'unavailable' });
    const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
    expect(h.raw(id)?.status).toBe('waiting');
    expect(h.store.docs.get(k0Path(id))?.status).toBe('held');
    expect(await h.runWorker(id)).toBe('failed');
    expect(h.store.docs.get(k0Path(id))?.status).toBe('settled');
    expect(h.raw(id)?.status).toBe('failed');
    expect(h.docsWith('readingProviderStages/')).toEqual([]);
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  it('A6 crash after the K0 release, before the claim: the redelivery releases nothing twice, one stage, provider 1', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    await h.flow.releaseCoffeeBudgetAdmission(op.operationId); // the earlier delivery's release
    const settled = JSON.stringify(h.store.docs.get(k0Path(op.operationId)));
    expect(await h.runWorker(op.operationId)).toBe('completed');
    expect(JSON.stringify(h.store.docs.get(k0Path(op.operationId)))).toBe(settled);
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.docsWith('readingProviderStages/')).toHaveLength(1);
  });

  it('A7 deleted owner → no K0 hold, no decision (forbidden)', async () => {
    const h = harness({ port: true, binding: true });
    deletionBarrier(h.store);
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'forbidden' });
    expect(h.docsWith('aiSpendHolds/')).toEqual([]);
    expect(h.docsWith('spendDecisions/')).toEqual([]);
  });
});

// ===================================================================== TX-0 P1-A (auditor)

describe('D-222 P1-A — a create that ends before the worker returns its K0 admission hold', () => {
  const day = (h: Harness) => [...h.store.docs.entries()].find(([k]) => k.startsWith('aiSpendDays/'))?.[1];

  it('no_source → failed (credit_required), K0 settled, the day holds nothing', async () => {
    const h = harness({ port: true, binding: true });
    h.engine.controls.noSource = true;
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'credit_required' });
    const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
    expect(h.raw(id)?.status).toBe('failed');
    expect(h.store.docs.get(k0Path(id))).toMatchObject({ status: 'settled', countedMicros: 0 });
    expect(day(h)).toMatchObject({ heldMicros: 0, totalMicros: 0 });
    expect(h.createRelease.calls).toBe(1);
  });

  it('refused reservation (thrown, no decision) → ended failed, K0 settled', async () => {
    const h = harness({ port: true, binding: true });
    h.engine.controls.reserveThrows = true;
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'unavailable' });
    const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
    expect(h.raw(id)?.status).toBe('failed');
    expect(h.store.docs.get(k0Path(id))?.status).toBe('settled');
    expect(day(h)).toMatchObject({ heldMicros: 0 });
  });

  it('ended after a lost response (decision released + failed in one transaction) → K0 settled', async () => {
    const h = harness({ port: true, binding: true });
    h.engine.controls.throwAfterCommit = true;
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'unavailable' });
    const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
    expect(h.raw(id)?.status).toBe('failed');
    expect(await h.engine.state(id)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.store.docs.get(k0Path(id))?.status).toBe('settled');
    expect(day(h)).toMatchObject({ heldMicros: 0 });
  });

  it('a release failure never changes the create outcome; it is logged without any identity; K0 stays held', async () => {
    const h = harness({ port: true, binding: true });
    h.engine.controls.noSource = true;
    h.createRelease.fail = true;
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(h.createCoffee()).rejects.toMatchObject({ code: 'credit_required' });
      const id = h.docsWith('readingOperations/')[0]!.split('/')[1]!;
      expect(h.raw(id)?.status).toBe('failed');
      expect(h.store.docs.get(k0Path(id))?.status).toBe('held');
      const lines = logged.mock.calls.map((c) => String(c[0]));
      expect(lines).toContain(JSON.stringify({ event: 'coffee_budget_admission_release_failed' }));
      for (const line of lines) {
        expect(line).not.toContain(OWNER);
        expect(line).not.toContain(id);
      }
    } finally {
      logged.mockRestore();
    }
  });

  it('5 consecutive no_source creates leave the day budget with nothing held (no capacity drain)', async () => {
    const h = harness({ port: true, binding: true });
    h.engine.controls.noSource = true;
    for (let i = 0; i < 5; i++) {
      await expect(h.createCoffee(`coffee-src-bot-${i}`)).rejects.toMatchObject({ code: 'credit_required' });
    }
    expect(h.docsWith('aiSpendHolds/')).toHaveLength(5);
    for (const key of h.docsWith('aiSpendHolds/')) expect(h.store.docs.get(key)?.status).toBe('settled');
    expect(day(h)).toMatchObject({ heldMicros: 0, totalMicros: 0 });
  });

  it('successful reservation unchanged: K0 stays held after create, the create releases nothing', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    expect(h.store.docs.get(k0Path(op.operationId))?.status).toBe('held');
    expect(h.createRelease.calls).toBe(0);
    expect(day(h)).toMatchObject({ heldMicros: CEILING });
  });
});

// ===================================================================== E1 / KİLİT 1

let seededOperations = 0;
/** A stored coffee operation of OWNER written directly (fixture; no admission slot is taken). */
function seedOperation(h: Harness, patch: Partial<ReadingOperationRecord>): string {
  const operationId = sha(`d222-op-${seededOperations++}`).slice(0, 32);
  const record: ReadingOperationRecord = {
    schemaVersion: 1, operationId, ownerUserId: OWNER, readingType: 'coffee', language: 'tr', status: 'waiting',
    createdAtMs: T0, readyAtMs: T0, updatedAtMs: T0, sourceRequestId: `src-${operationId}`, resultId: null,
    failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null, executionMode: null,
    coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null, ...patch,
  };
  h.store.docs.set(`readingOperations/${operationId}`, toStoredDocument(record));
  if (!parseStoredRecord(h.raw(operationId))) throw new Error('fixture_operation_unparsable');
  return operationId;
}

describe('D-222 E1 — provider evidence classes (persisted records only; TTL is never evidence)', () => {
  async function opIn(h: Harness, patch: Partial<ReadingOperationRecord>) {
    return seedOperation(h, patch);
  }
  const classify = (h: Harness, operationId: string, spendGuardInstalled = true) =>
    readProviderEvidence((ref) => ref.get(), h.store, { identityKey: OWNER, operationId }, { spendGuardInstalled });
  const stage = (h: Harness, id: string, data: Record<string, unknown>) =>
    h.store.docs.set(`readingProviderStages/${id}`, { operationId: id, ownerUserId: OWNER, attemptId: `${id}:provider:1`, ...data });
  const scopeRequests = (h: Harness, id: string, requests: number) =>
    h.store.docs.set(`aiSpendScopes/${spendScopeHash(`reading-operation:${id}`)}`, { requests, totalMicros: 1, settledRequests: requests });

  it('record_missing / not_started (never claimed) / not_started (no stage, 0 requests, guard) / unknown (no guard or requests > 0)', async () => {
    const h = harness();
    expect(await classify(h, 'f'.repeat(32))).toMatchObject({ class: 'record_missing' });
    const never = await opIn(h, { status: 'failed', failureCode: 'unavailable' });
    expect(await classify(h, never)).toMatchObject({ class: 'not_started', basis: 'never_claimed' });
    const claimed = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    expect(await classify(h, claimed)).toMatchObject({ class: 'not_started', basis: 'no_stage_no_request' });
    expect(await classify(h, claimed, false)).toMatchObject({ class: 'unknown' });
    scopeRequests(h, claimed, 1);
    // The stage may simply have expired: a missing stage next to admitted requests is NOT evidence.
    expect(await classify(h, claimed)).toMatchObject({ class: 'unknown', basis: 'no_stage_requests_admitted' });
  });

  it('started / succeeded / failed_definitive / unknown', async () => {
    const h = harness();
    const inFlight = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    stage(h, inFlight, { state: 'in_flight' });
    expect(await classify(h, inFlight)).toMatchObject({ class: 'started' });

    const ready = await opIn(h, { status: 'ready', resultId: `coffee_${'1'.repeat(32)}`, executionStartedAtMs: T0 });
    expect(await classify(h, ready)).toMatchObject({ class: 'unknown', basis: 'ready_without_result' });
    h.store.docs.set(`readingOperationResults/${ready}`, { ownerUserId: OWNER, operationId: ready, readingType: 'coffee', resultId: `coffee_${'1'.repeat(32)}` });
    expect(await classify(h, ready)).toMatchObject({ class: 'succeeded' });

    const budget0 = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    stage(h, budget0, { state: 'rejected_terminal', providerErrorCode: 'spend_guard', spendScopeRequestsAtReject: 0 });
    expect(await classify(h, budget0)).toMatchObject({ class: 'not_started', basis: 'budget_refused_no_request' });
    const budget2 = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    stage(h, budget2, { state: 'rejected_terminal', providerErrorCode: 'spend_guard', spendScopeRequestsAtReject: 2 });
    expect(await classify(h, budget2)).toMatchObject({ class: 'failed_definitive' });
    const exhausted = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    stage(h, exhausted, { state: 'rejected_retryable', attemptCount: 3, maxAttempts: 3 });
    expect(await classify(h, exhausted)).toMatchObject({ class: 'failed_definitive' });

    const unknownStage = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    stage(h, unknownStage, { state: 'provider_outcome_unknown' });
    expect(await classify(h, unknownStage)).toMatchObject({ class: 'unknown' });
    const failedWithResult = await opIn(h, { status: 'failed', failureCode: 'unavailable', executionStartedAtMs: T0 });
    h.store.docs.set(`readingOperationResults/${failedWithResult}`, { ownerUserId: OWNER, operationId: failedWithResult });
    expect(await classify(h, failedWithResult)).toMatchObject({ class: 'unknown', basis: 'result_without_ready' });
  });
});

describe('D-222 KİLİT 1 — reserved decision + ended operation, settled only on evidence', () => {
  let created = 0;
  async function reservedFailed(h: Harness, patch: Partial<ReadingOperationRecord> = {}) {
    const op = await h.createCoffee(`coffee-src-k1-${created++}`);
    setOperation(h, op.operationId, { status: 'failed', failureCode: 'unavailable', ...patch });
    return op.operationId;
  }
  const deps = (h: Harness, settle = h.settle) => ({
    firestore: h.store,
    settle,
    decisionState: ({ operationId }: { operationId: string }) => h.engine.decisionState(operationId),
    spendGuardInstalled: true,
  });

  it('not_started → released once (operation unchanged); a repeat is not_reserved', async () => {
    const h = harness({ port: true });
    const id = await reservedFailed(h);
    const result = await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: id });
    expect(result).toMatchObject({ outcome: 'released', evidence: { class: 'not_started' } });
    expect(await h.engine.state(id)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.raw(id)).toMatchObject({ status: 'failed', failureCode: 'unavailable' });
    expect(await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: id })).toMatchObject({ outcome: 'not_reserved' });
    expect(h.engine.calls.applied).toBe(1);
  });

  it('failed_definitive → released; started / unknown → still_reserved, nothing written', async () => {
    const h = harness({ port: true });
    const definitive = await reservedFailed(h, { executionStartedAtMs: T0 });
    h.store.docs.set(`readingProviderStages/${definitive}`, { ownerUserId: OWNER, state: 'rejected_terminal', providerErrorCode: 'invalid_response' });
    expect(await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: definitive })).toMatchObject({ outcome: 'released' });

    for (const state of ['in_flight', 'provider_outcome_unknown']) {
      const id = await reservedFailed(h, { executionStartedAtMs: T0 });
      h.store.docs.set(`readingProviderStages/${id}`, { ownerUserId: OWNER, state });
      const before = h.snapshot();
      const r = await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: id });
      expect(r.outcome).toBe('still_reserved');
      expect(h.snapshot()).toBe(before);
    }
  });

  it('succeeded (ready + matching result) → consumption completed; held → still_held; missing record → nothing', async () => {
    const h = harness({ port: true });
    const op = await h.createCoffee('coffee-src-ready');
    const resultId = `coffee_${op.operationId}`;
    setOperation(h, op.operationId, { status: 'ready', resultId, executionStartedAtMs: T0 });
    h.store.docs.set(`readingOperationResults/${op.operationId}`, { ownerUserId: OWNER, operationId: op.operationId, readingType: 'coffee', resultId });
    expect(await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: op.operationId })).toMatchObject({ outcome: 'committed' });
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'committed', source: 'consumed' });

    const held = await reservedFailed(h);
    h.store.docs.set(`spendDecisions/${held}`, { identityKey: OWNER, state: 'held_unknown' });
    expect(await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: held })).toMatchObject({ outcome: 'still_held' });

    const gone = await reservedFailed(h);
    h.store.docs.delete(`readingOperations/${gone}`);
    const before = h.snapshot();
    expect(await reconcileOrphanReserved(deps(h), { identityKey: OWNER, operationId: gone })).toMatchObject({ outcome: 'record_missing' });
    expect(h.snapshot()).toBe(before);
  });

  it('evidence that changes before the settlement transaction → nothing written (re-read in the same transaction)', async () => {
    const h = harness({ port: true });
    const id = await reservedFailed(h);
    const racing = async (input: PaidReadingSettleInput) => {
      h.store.docs.set(`readingProviderStages/${id}`, { ownerUserId: OWNER, state: 'in_flight' });
      return h.settle(input);
    };
    const r = await reconcileOrphanReserved(deps(h, racing), { identityKey: OWNER, operationId: id });
    expect(r.outcome).toBe('still_reserved');
    expect(await h.engine.state(id)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.engine.calls.applied).toBe(0);
  });

  it('local bounded worker: limit 1..25, deterministic order, deleted owner skipped, one failure never stops the batch', async () => {
    const h = harness({ port: true });
    const a = await reservedFailed(h);
    const b = await reservedFailed(h);
    const candidates = [
      { candidateId: `c2:${b}`, identityKey: OWNER, operationId: b },
      { candidateId: `c1:${a}`, identityKey: OWNER, operationId: a },
      { candidateId: 'c3:bad', identityKey: OWNER, operationId: 'not-an-operation-id' },
    ];
    const worker = createOrphanReservedReconcileWorker({ ...deps(h), candidates: async () => candidates });
    await expect(worker.runBatch({ limit: 0 })).rejects.toMatchObject({ code: 'invalid_input' });
    await expect(worker.runBatch({ limit: 26 })).rejects.toMatchObject({ code: 'invalid_input' });
    const report = await worker.runBatch({ limit: 3 });
    expect(report.items.map((i) => [i.candidateId.slice(0, 2), i.outcome])).toEqual([
      ['c1', 'released'], ['c2', 'released'], ['c3', 'failed'],
    ]);
    const c = await reservedFailed(h);
    deletionBarrier(h.store);
    const deleted = createOrphanReservedReconcileWorker({
      ...deps(h), candidates: async () => [{ candidateId: `c4:${c}`, identityKey: OWNER, operationId: c }],
    });
    const settledBefore = h.engine.calls.applied;
    expect((await deleted.runBatch({ limit: 1 })).items[0]).toMatchObject({ outcome: 'skipped_deleted' });
    expect(h.engine.calls.applied).toBe(settledBefore);
  });
});

// ===================================================================== Coffee V3 multi-stage

describe('D-222 §8 — Coffee V3: a later stage refused by the budget after an earlier stage ran', () => {
  const STAGE_MICROS = 300_000;
  function v3Harness(failure: 'budget' | 'network') {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(T0);
    // Room for the K0 admission and ONE stage, not two.
    const guard = new FirestoreSpendGuard(store, STAGE_MICROS + 200_000, false, () => clock.now());
    return harness({
      store, clock, guard, port: true, binding: true,
      coffeeV3: async ({ operationId }) => {
        const scope = `reading-operation:${operationId}:coffee-v3`;
        await guard.reserve({ key: `${scope}:observer`, ceilingMicros: STAGE_MICROS, scope });
        await guard.settle({ key: `${scope}:observer`, actualMicros: STAGE_MICROS });
        if (failure === 'network') throw new Error('network_reset');
        await guard.reserve({ key: `${scope}:writer`, ceilingMicros: STAGE_MICROS, scope }); // refused: cap
        return { overall: 'not reached' };
      },
    });
  }

  it('V1 no second charge: one decision, released once; the refused stage never runs; a late worker does nothing', async () => {
    const h = v3Harness('budget');
    const op = await h.createCoffeeV3();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.engine.calls.reserve).toBe(1);
    expect(h.engine.calls.applied).toBe(1);
    expect(await h.runWorker(op.operationId)).toBe('noop');
    expect(h.ai.coffeeV3).toHaveBeenCalledTimes(1);
  });

  it('V2 the unfinished reading is never shown as successful', async () => {
    const h = v3Harness('budget');
    const op = await h.createCoffeeV3();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(h.raw(op.operationId)).toMatchObject({ status: 'failed', resultId: null });
    expect(h.results.persistOnce).not.toHaveBeenCalled();
    expect(h.notifier.notifyCompleted).not.toHaveBeenCalled();
  });

  it('V3 the realised AI cost stays in the spend ledger; the evidence is a definitive failure (not "never started")', async () => {
    const h = v3Harness('budget');
    const op = await h.createCoffeeV3();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    const day = [...h.store.docs.entries()].find(([k]) => k.startsWith('aiSpendDays/'))![1];
    expect(day).toMatchObject({ totalMicros: STAGE_MICROS, heldMicros: 0 });
    const scope = h.store.docs.get(`aiSpendScopes/${spendScopeHash(`reading-operation:${op.operationId}:coffee-v3`)}`);
    expect(scope).toMatchObject({ totalMicros: STAGE_MICROS, requests: 1 });
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'rejected_terminal', spendScopeRequestsAtReject: 1 });
    expect(await readProviderEvidence((ref) => ref.get(), h.store, { identityKey: OWNER, operationId: op.operationId }, { spendGuardInstalled: true }))
      .toMatchObject({ class: 'failed_definitive' });
  });

  it('V4 a non-budget failure after a stage ran is NOT definitive: retried, then held — never refunded', async () => {
    const h = v3Harness('network');
    const op = await h.createCoffeeV3();
    await expect(h.runWorker(op.operationId)).rejects.toBeDefined();
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(await h.engine.state(op.operationId)).toEqual({ decision: 'held_unknown', source: 'reserved' });
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'provider_outcome_unknown' });
    expect(h.ai.coffeeV3).toHaveBeenCalledTimes(1);
    expect(h.engine.calls.applied).toBe(0);
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });
});

// ===================================================================== K5 D / §6 flag off / G2

describe('D-222 K5 D — pilot coffee never reaches the legacy restoreByOperation', () => {
  it('success, budget refusal, definitive output failure and client fail: restoreByOperation 0', async () => {
    const ok = harness({ port: true, binding: true });
    expect(await ok.runWorker((await ok.createCoffee()).operationId)).toBe('completed');
    const refused = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    expect(await refused.runWorker((await refused.createCoffee()).operationId)).toBe('failed');
    const rejected = harness({ port: true, binding: true, ai: async () => { throw new ProxyError(ErrorCode.invalidResponse, 502); } });
    expect(await rejected.runWorker((await rejected.createCoffee()).operationId)).toBe('failed');
    const client = harness({ port: true, binding: true });
    const op = await client.createCoffee();
    await expect(client.flow.failFromClient({ ownerUserId: OWNER, operationId: op.operationId })).rejects.toMatchObject({ code: 'conflict' });
    for (const h of [ok, refused, rejected, client]) {
      expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
      expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    }
  });
});

describe('D-222 §6 — flag off: accepted decisions keep settling, no new reservation, honest refusal', () => {
  it('F1 restart with the flag off: an accepted decision refused by the budget is closed atomically; its K0 is returned', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(T0);
    const engine = fakeEngine(store);
    const before = harness({ store, clock, engine, port: true, binding: true });
    const accepted = await before.createCoffee();
    expect(store.docs.get(k0Path(accepted.operationId))?.status).toBe('held');
    const after = harness({ store, clock, engine, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    expect(await after.runWorker(accepted.operationId)).toBe('failed');
    expect(await engine.state(accepted.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(await after.stages.get(accepted.operationId)).toMatchObject({ state: 'rejected_terminal', providerErrorCode: 'spend_guard' });
    expect(store.docs.get(k0Path(accepted.operationId))?.status).toBe('settled');
    expect(after.legacy.settleOperation).not.toHaveBeenCalled();
    expect(after.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  it('F2 flag off: a new create is the legacy one (no reservation, no K0); a pilot replay is refused (conflict), nothing written', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(T0);
    const engine = fakeEngine(store);
    const on = harness({ store, clock, engine, port: true, binding: true });
    await on.createCoffee('coffee-src-pilot');
    const off = harness({ store, clock, engine, binding: true });
    const reserves = engine.calls.reserve;
    const holds = off.docsWith('aiSpendHolds/').length;
    const fresh = await off.createCoffee('coffee-src-legacy');
    expect(fresh.spendRequired).toBeUndefined();
    expect(engine.calls.reserve).toBe(reserves);
    expect(off.docsWith('aiSpendHolds/')).toHaveLength(holds);
    const snap = off.snapshot();
    await expect(off.createCoffee('coffee-src-pilot')).rejects.toMatchObject({ code: 'conflict' });
    expect(off.snapshot()).toBe(snap);
  });

  it('F3 spendRequired without an installed binding never falls back to the legacy payment path', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(T0);
    const engine = fakeEngine(store);
    const on = harness({ store, clock, engine, port: true, binding: true });
    const op = await on.createCoffee();
    const bare = harness({ store, clock, engine });
    expect(await bare.runWorker(op.operationId)).toBe('failed');
    expect(bare.ai.handle).not.toHaveBeenCalled();
    expect(bare.legacy.settleOperation).not.toHaveBeenCalled();
    expect(bare.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect(await engine.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });

  it('G2 the settlement port is bound only with every prerequisite; today none → no port + one explicit log; not_wired stays first', () => {
    const events: unknown[] = [];
    expect(resolveCoffeeSpendSettlementPort({ costTable: null, adaptersReady: false, createBinding: null }, (e) => events.push(e)))
      .toBeUndefined();
    expect(events).toEqual([{
      event: 'coffee_spend_port_not_bound',
      missing: ['cost_table_unapproved', 'adapters_unavailable', 'binding_builder_unavailable'],
    }]);
    const table = { version: 'test-table', energyCost: () => null };
    const build = (): never => { throw new Error('not_expected'); };
    expect(resolveCoffeeSpendSettlementPort({ costTable: table, adaptersReady: false, createBinding: build }, (e) => events.push(e)))
      .toBeUndefined();
    expect(events[1]).toEqual({ event: 'coffee_spend_port_not_bound', missing: ['adapters_unavailable'] });
    const port = resolveCoffeeSpendSettlementPort({ costTable: table, adaptersReady: true, createBinding: build }, (e) => events.push(e));
    expect(typeof port?.createBinding).toBe('function');
    expect(events).toHaveLength(2);
    const config = loadConfig({});
    const review = {
      createReviewAccess: (): never => { throw new Error('test_port:not_expected'); },
      createPremiumGuard: (): never => { throw new Error('test_port:not_expected'); },
    };
    expect(() => createProductionReadingWiring({ ...config, coffeeSpendOrchestratorEnabled: true }, review, port))
      .toThrow('coffee_spend_orchestrator:not_wired');
    expect(() => createProductionReadingWiring(config, review, port)).toThrow('coffee_spend_binding:no_durable_store');
  });
});
