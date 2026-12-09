/**
 * D-221 — budget (ii) (permanent provider block on a binding budget refusal),
 * G2 (settlement binding independent of the flag), G3 / K9 (`spendRequired`).
 * Local only: in-memory store, FAKE provider entry (no AI / network call), a
 * fake orchestrator decision (same shape as coffee-flow-flag-d211) whose
 * missing-decision answer is the REAL processor gate. Not emulator, not
 * production evidence.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  ACCOUNT_DELETION_RECEIPTS,
  accountDeletionReceiptId,
  assertNoDeletionBarrier,
} from '../src/account/deletion-barrier.js';
import { SpendError } from '../src/energy/orchestrator/spend-decision-model.js';
import type { FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreSpendGuard } from '../src/ai/spend-guard.js';
import { spendOwnerScope } from '../src/ai/spend-context.js';
import { loadConfig } from '../src/config.js';
import { readSpendDecisionForProcessing } from '../src/energy/orchestrator/spend-processor-gate.js';
import { ErrorCode, ProxyError } from '../src/errors.js';
import type { ServerClock } from '../src/reading/clock.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  coffeeReadingKindProof,
  parseStoredRecord,
  toPublicStatus,
  toStoredDocument,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { bindPaidReadingSettlement } from '../src/reading/paid-reading-settlement.js';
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

const OWNER = 'u'.repeat(32);
const IMAGE = Buffer.from('coffee-cup-image');
const POLICY = () => provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });

/** Fake orchestrator decision + source; a missing decision is answered by the REAL gate. */
function fakeSpend(store: MemoryDocumentStore, clock: ServerClock) {
  const calls = { reserve: 0, gate: 0, settle: 0, prepare: 0, applied: 0 };
  const controls = { failPrepare: false, reserveThrows: false, decisionUnreadable: false };
  const decisionRef = (operationId: string) => store.collection('spendDecisions').doc(operationId);
  const sourceRef = (operationId: string) => store.collection('spendSources').doc(operationId);

  const port: CoffeeSpendReservePort = {
    async reserve({ identityKey, operationId }) {
      calls.reserve += 1;
      if (controls.reserveThrows) throw new Error('lost_response');
      return store.runTransaction(async (tx) => {
        const existing = await tx.get(decisionRef(operationId));
        if (existing.exists) return 'reserved' as const;
        const op = parseStoredRecord((await tx.get(store.collection('readingOperations').doc(operationId))).data());
        if (!op || op.ownerUserId !== identityKey || op.status !== 'waiting') throw new Error('not_reservable');
        tx.set(decisionRef(operationId), { identityKey, state: 'reserved' });
        tx.set(sourceRef(operationId), { state: 'reserved' });
        return 'reserved' as const;
      });
    },
    async decisionForProcessing() {
      if (controls.decisionUnreadable) throw new Error('decision_unreadable');
      return 'not_required';
    },
    async settle() {
      throw new Error('not_expected');
    },
  };

  const ledger = {
    async prepareSettleOperationWithin(
      tx: FirestoreTransactionLike,
      input: { ownerUserId: string; operationId: string },
      apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    ) {
      const ref = store.collection('readingOperations').doc(input.operationId);
      const current = parseStoredRecord((await tx.get(ref)).data());
      if (!current || current.ownerUserId !== input.ownerUserId) throw new Error('not_found');
      const next = apply(current);
      return {
        next,
        bound: {
          creditId: 'c1', operationId: input.operationId, linkBindId: 'b1', creditBindId: 'b1',
          state: 'reserved' as const, readingType: 'coffee' as const,
        },
        apply: () => tx.set(ref, toStoredDocument(next)),
      };
    },
  };

  const prepare = async (tx: FirestoreTransactionLike, input: { operationId: string; action: 'commit' | 'release' }) => {
    calls.prepare += 1;
    // Same barrier-first rule and DEFINITIVE refusal codes as the real engine
    // (spend-orchestrator.ts prepareSettleWithin: barrier, readDecision, state).
    await assertNoDeletionBarrier(tx, store, OWNER);
    const snap = await tx.get(decisionRef(input.operationId));
    const current = snap.data()?.state;
    if (current === undefined) throw new SpendError('not_found');
    if (current === 'released') throw new SpendError('reservation_released');
    if (current === 'committed') throw new SpendError('reservation_committed');
    if (current !== 'reserved') throw new SpendError('corrupt_state');
    // A transient (storage-like) failure: not a SpendError refusal.
    if (controls.failPrepare) throw new Error('orchestrator_read_phase_failed');
    const commit = input.action === 'commit';
    return {
      apply: () => {
        calls.applied += 1;
        tx.set(decisionRef(input.operationId), { ...snap.data(), state: commit ? 'committed' : 'released' });
        tx.set(sourceRef(input.operationId), { state: commit ? 'consumed' : 'returned' });
      },
    };
  };

  const settle = bindPaidReadingSettlement(store, clock, ledger, prepare as never);
  const binding: CoffeeSpendBinding = {
    async decisionForProcessing({ identityKey, operationId }) {
      calls.gate += 1;
      const state = (await decisionRef(operationId).get()).data()?.state;
      // No fake decision: the REAL D-221 processor gate decides (spendRequired → refuse).
      if (state === undefined) return readSpendDecisionForProcessing(store, { identityKey, operationId });
      return state === 'reserved' ? 'reserved' : 'refuse';
    },
    async settle(input) {
      calls.settle += 1;
      return settle(input);
    },
  };

  const state = async (operationId: string) => ({
    decision: (await decisionRef(operationId).get()).data()?.state as string | undefined,
    source: (await sourceRef(operationId).get()).data()?.state as string | undefined,
  });
  return { port, binding, calls, controls, state };
}

function harness(options: {
  store?: MemoryDocumentStore;
  clock?: FixedClock;
  port?: boolean;
  binding?: boolean;
  spend?: ReturnType<typeof fakeSpend>;
  ai?: () => Promise<Record<string, unknown>>;
} = {}) {
  const store = options.store ?? new MemoryDocumentStore();
  const clock = options.clock ?? new FixedClock(Date.parse('2026-12-07T10:00:00.000Z'));
  const repository = new FirestoreReadingOperationRepository(store);
  const spend = options.spend ?? fakeSpend(store, clock);
  const operations = new ReadingOperationService(
    repository, clock, POLICY(), undefined, undefined, options.port ? spend.port : null,
  );
  const legacy = {
    settleOperation: vi.fn(async () => null),
    restoreByOperation: vi.fn(async () => false),
    noteCompleted: vi.fn(async () => undefined),
  };
  const fortuneCredits = {
    inspectByOperation: async () => null,
    settleOperation: legacy.settleOperation,
    reconcileAfterMs: null,
  };
  const entitlements = { restoreByOperation: legacy.restoreByOperation, noteCompleted: legacy.noteCompleted };
  const flow = new ReadingFlow(store, clock, operations, null, entitlements as never, fortuneCredits as never);
  if (options.binding) flow.setCoffeeSpendBinding(spend.binding);
  const ai = { handle: vi.fn(options.ai ?? (async () => ({ overall: 'kahve okuması' }))) };
  const results = {
    persistOnce: vi.fn(async (record: { resultId: string }) => ({ resultId: record.resultId })),
    claimNotificationDispatch: vi.fn(async () => 'claimed'),
    markNotificationSent: vi.fn(async () => undefined),
  };
  const stagedRepository = {
    get: async () => ({
      uploadState: 'complete',
      checksumSha256: createHash('sha256').update(IMAGE).digest('hex'),
      contentType: 'image/jpeg',
      handSide: null,
    }),
  };
  const stagedImages = {
    hasAnyCoffeeV2Slot: async () => false,
    retrieveForProcessing: async () => ({ bytes: IMAGE }),
    delete: vi.fn(async () => undefined),
  };
  const stages = new FirestoreProviderStageRepository(store, clock);
  const processor = new ReadingProcessor(
    repository, flow, stagedRepository as never, stagedImages as never, results as never,
    ai, clock, undefined, false, stages,
  );
  const createCoffee = (sourceRequestId = 'coffee-src-0001') =>
    operations.create({ ownerUserId: OWNER, readingType: 'coffee', sourceRequestId });
  const runWorker = async (operationId: string) => {
    clock.advance(60_000);
    return processor.process(operationId);
  };
  const raw = (operationId: string) => store.docs.get(`readingOperations/${operationId}`);
  return { store, clock, operations, flow, ai, spend, legacy, processor, stages, createCoffee, runWorker, raw };
}

const spendGuardRefusal = () => new ProxyError(ErrorCode.spendGuard, 503, { spendGuardReason: 'cap_reached' });

function baseRecord(overrides: Partial<ReadingOperationRecord> = {}): ReadingOperationRecord {
  return {
    schemaVersion: 1,
    operationId: 'a'.repeat(32),
    ownerUserId: OWNER,
    readingType: 'coffee',
    language: 'tr',
    status: 'waiting',
    createdAtMs: 1,
    readyAtMs: 2,
    updatedAtMs: 1,
    sourceRequestId: 'coffee-src-0001',
    resultId: null,
    failureCode: null,
    acceleratedAtMs: null,
    gemDebitId: null,
    executionStartedAtMs: null,
    executionMode: null,
    coffeeIntention: 'aşk',
    coffeeInputContract: 'trusted_intention_v1',
    coffeeCaptureContract: 'three_view_v3',
    ...overrides,
  };
}

describe('D-221 K9 — spendRequired in the operation model (LIS file)', () => {
  it('is written only when set: a legacy document carries no key', () => {
    const legacy = toStoredDocument(baseRecord());
    expect(Object.prototype.hasOwnProperty.call(legacy, 'spendRequired')).toBe(false);
    expect(toStoredDocument(baseRecord({ spendRequired: true })).spendRequired).toBe(true);
  });

  it('parses only the exact value true on a Coffee record; any other present value fails closed', () => {
    const doc = toStoredDocument(baseRecord());
    expect(parseStoredRecord(doc)?.spendRequired).toBeUndefined();
    expect(parseStoredRecord({ ...doc, spendRequired: true })?.spendRequired).toBe(true);
    for (const bad of ['true', false, 1, null, 0, {}]) {
      expect(parseStoredRecord({ ...doc, spendRequired: bad })).toBeNull();
    }
    const palm = toStoredDocument(baseRecord({
      readingType: 'palm', coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null,
    }));
    expect(parseStoredRecord(palm)).not.toBeNull();
    expect(parseStoredRecord({ ...palm, spendRequired: true })).toBeNull();
  });

  it('is never shown to the client and does not change the kind proof', () => {
    const marked = baseRecord({ spendRequired: true });
    expect(Object.prototype.hasOwnProperty.call(toPublicStatus(marked, 1), 'spendRequired')).toBe(false);
    expect(toPublicStatus(marked, 1)).toEqual(toPublicStatus(baseRecord(), 1));
    expect(coffeeReadingKindProof(marked, OWNER, marked.operationId)).toEqual(
      coffeeReadingKindProof(baseRecord(), OWNER, marked.operationId),
    );
    expect(coffeeReadingKindProof(baseRecord({ spendRequired: true, coffeeCaptureContract: null }), OWNER, 'a'.repeat(32)))
      .toBeNull();
  });
});

describe('D-221 K9 — server-side create', () => {
  it('the reserve-port create writes spendRequired; a portless (flag off) create does not', async () => {
    const on = harness({ port: true });
    const a = await on.createCoffee();
    expect(a.spendRequired).toBe(true);
    expect(on.raw(a.operationId)?.spendRequired).toBe(true);
    const off = harness();
    const b = await off.createCoffee();
    expect(b.spendRequired).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(off.raw(b.operationId) ?? {}, 'spendRequired')).toBe(false);
    expect(off.spend.calls.reserve).toBe(0);
  });

  it('a replayed create never makes a second reservation', async () => {
    const h = harness({ port: true });
    const first = await h.createCoffee();
    const second = await h.createCoffee();
    expect(second.operationId).toBe(first.operationId);
    expect(await h.spend.state(first.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    const decisions = [...h.store.docs.keys()].filter((k) => k.startsWith('spendDecisions/'));
    expect(decisions).toHaveLength(1);
  });

  it('a replay with a different payment requirement is a conflict in both directions (nothing written)', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(Date.parse('2026-12-07T10:00:00.000Z'));
    const legacy = harness({ store, clock });
    const op = await legacy.createCoffee('coffee-src-legacy');
    const spending = harness({ store, clock, port: true });
    await expect(spending.createCoffee('coffee-src-legacy')).rejects.toMatchObject({ code: 'conflict' });
    expect(spending.spend.calls.reserve).toBe(0);
    expect(await spending.spend.state(op.operationId)).toEqual({ decision: undefined, source: undefined });

    const paid = await spending.createCoffee('coffee-src-paid');
    await expect(legacy.createCoffee('coffee-src-paid')).rejects.toMatchObject({ code: 'conflict' });
    expect(spending.raw(paid.operationId)?.spendRequired).toBe(true);
  });
});

describe('D-221 G3 — real processor gate', () => {
  it('spendRequired without a decision is refused; a legacy operation stays not_required', async () => {
    const h = harness({ port: true });
    h.spend.controls.reserveThrows = true;
    h.spend.controls.decisionUnreadable = true;
    await expect(h.createCoffee('coffee-src-orphan')).rejects.toMatchObject({ code: 'unavailable' });
    const orphanId = [...h.store.docs.keys()].find((k) => k.startsWith('readingOperations/'))!.split('/')[1]!;
    expect(h.raw(orphanId)?.status).toBe('waiting');
    expect(await readSpendDecisionForProcessing(h.store, { identityKey: OWNER, operationId: orphanId })).toBe('refuse');

    const legacy = harness({ store: h.store, clock: h.clock });
    const op = await legacy.createCoffee('coffee-src-legacy');
    expect(await readSpendDecisionForProcessing(h.store, { identityKey: OWNER, operationId: op.operationId }))
      .toBe('not_required');
  });

  it('a corrupt spendRequired value (raw document) is refused', async () => {
    const h = harness();
    const op = await h.createCoffee();
    h.store.docs.set(`readingOperations/${op.operationId}`, { ...h.raw(op.operationId)!, spendRequired: 'yes' });
    expect(await readSpendDecisionForProcessing(h.store, { identityKey: OWNER, operationId: op.operationId }))
      .toBe('refuse');
  });
});

describe('D-221 G3 — an orphaned waiting operation never reaches the legacy flow', () => {
  async function orphan(binding: boolean) {
    const h = harness({ port: true, binding });
    h.spend.controls.reserveThrows = true;
    h.spend.controls.decisionUnreadable = true;
    await expect(h.createCoffee('coffee-src-orphan')).rejects.toMatchObject({ code: 'unavailable' });
    const id = [...h.store.docs.keys()].find((k) => k.startsWith('readingOperations/'))!.split('/')[1]!;
    return { h, id };
  }

  it('create ↔ reserve crash: with the binding, the worker ends it failed — provider 0, legacy 0, no refund', async () => {
    const { h, id } = await orphan(true);
    expect(await h.runWorker(id)).toBe('failed');
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect(h.raw(id)?.status).toBe('failed');
    expect(h.spend.calls.applied).toBe(0);
    expect(await h.stages.get(id)).toMatchObject({ state: 'not_started' });
  });

  it('without an installed binding (pre-G2 start): failed before any claim of a provider stage', async () => {
    const { h, id } = await orphan(false);
    expect(await h.runWorker(id)).toBe('failed');
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect(h.raw(id)?.status).toBe('failed');
    expect(await h.stages.get(id)).toMatchObject({ state: 'not_started' });
  });

  it('legacy complete / fail / client claim never serve a spend-required operation', async () => {
    const h = harness({ port: true });
    const op = await h.createCoffee();
    const legacySide = harness({ store: h.store, clock: h.clock }); // no binding, no port
    const flow = legacySide.flow;
    h.clock.advance(60_000);
    await expect(flow.claimFromClient(OWNER, op.operationId)).rejects.toMatchObject({ code: 'conflict' });
    await expect(flow.failFromClient({ ownerUserId: OWNER, operationId: op.operationId }))
      .rejects.toMatchObject({ code: 'conflict' });
    const claimed = await flow.claim(OWNER, op.operationId);
    expect(claimed.execute).toBe(true);
    await expect(flow.complete({ ownerUserId: OWNER, operationId: op.operationId, resultId: 'r'.repeat(32) }))
      .rejects.toMatchObject({ code: 'conflict' });
    const failed = await flow.failFinal({ ownerUserId: OWNER, operationId: op.operationId });
    expect(failed.status).toBe('failed');
    expect(legacySide.legacy.settleOperation).not.toHaveBeenCalled();
    expect(legacySide.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect(legacySide.legacy.noteCompleted).not.toHaveBeenCalled();
    // The decision is untouched by the legacy path (no refund, no consumption).
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });

  it('gem acceleration of a spend-required operation is a conflict (no second payment, no gem write)', async () => {
    const h = harness({ port: true });
    h.spend.controls.reserveThrows = true;
    h.spend.controls.decisionUnreadable = true;
    await expect(h.createCoffee('coffee-src-orphan')).rejects.toMatchObject({ code: 'unavailable' });
    const id = [...h.store.docs.keys()].find((k) => k.startsWith('readingOperations/'))!.split('/')[1]!;
    const gems = new GemLedger(h.store, h.clock, provisionalGemCostPolicy());
    const before = h.store.docs.size;
    await expect(gems.accelerate({ ownerUserId: OWNER, operationId: id, idempotencyKey: 'accel-key-0001' }))
      .rejects.toMatchObject({ code: 'conflict' });
    expect(h.store.docs.size).toBe(before);
  });
});

describe('D-221 budget (ii) — binding budget refusal closes the provider stage permanently', () => {
  it('refusal → rejected_terminal + release; a late worker never calls the provider again', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'rejected_terminal', providerErrorCode: 'spend_guard' });
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.raw(op.operationId)?.status).toBe('failed');
    // Late redelivery / retry.
    expect(await h.runWorker(op.operationId)).toBe('noop');
    const claim = await h.stages.claimAttempt(op.operationId, OWNER);
    expect(claim).toMatchObject({ state: 'rejected_terminal', initiate: false });
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.spend.calls.applied).toBe(1);
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  // D-222 TX-C (PO D-222 §4: the D-221 Ç2 two-transaction replay is NOT accepted). The former
  // Ç2 test asserted a terminal mark committed WITHOUT the release; that partial state can no
  // longer exist. Same scenario (transient failure of the release read phase), new contract:
  it('D-222 TX-C (replaces Ç2): a transient failure writes NOTHING (no terminal mark, no release); the retry holds, never refunds; provider stays at 1', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    h.spend.controls.failPrepare = true;
    await expect(h.runWorker(op.operationId)).rejects.toBeDefined();
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'in_flight' });
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.raw(op.operationId)?.status).toBe('processing');
    h.spend.controls.failPrepare = false;
    // The redelivery's claim finds THIS attempt still in flight → outcome unknown → held path.
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'provider_outcome_unknown' });
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.spend.calls.applied).toBe(0);
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  it('a second release is a no-op (one refund)', async () => {
    const h = harness({ port: true, binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    const again = await h.flow.failFinal({ ownerUserId: OWNER, operationId: op.operationId });
    expect(again.status).toBe('failed');
    expect(h.spend.calls.applied).toBe(1);
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });

  it('a legacy (non-decision) reading keeps its previous behaviour: no terminal mark, legacy settle', async () => {
    const h = harness({ binding: true, ai: async () => { throw spendGuardRefusal(); } });
    const op = await h.createCoffee();
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'in_flight' });
    expect(h.legacy.settleOperation).toHaveBeenCalledTimes(1);
    expect(h.spend.calls.applied).toBe(0);
  });

  it('crash after the claim (Ç1, in_flight left): outcome unknown → no provider call, no refund (held / reserved kept)', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    // A previous delivery claimed the stage and died before any outcome was written.
    await h.stages.claimAttempt(op.operationId, OWNER);
    expect(await h.runWorker(op.operationId)).toBe('failed');
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(await h.stages.get(op.operationId)).toMatchObject({ state: 'provider_outcome_unknown' });
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.spend.calls.applied).toBe(0);
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
  });
});

describe('D-221 TX-C — account-deletion barrier inside the binding budget reservation', () => {
  const now = () => new Date('2026-12-07T10:00:00.000Z');
  const barrier = (store: MemoryDocumentStore) =>
    store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });

  it('a deleted owner gets no reservation: nothing is written', async () => {
    const store = new MemoryDocumentStore();
    barrier(store);
    const guard = new FirestoreSpendGuard(store, 5_000_000, false, now);
    const before = [...store.docs.keys()];
    await expect(spendOwnerScope.run(OWNER, () =>
      guard.reserve({ key: 'k-1', ceilingMicros: 1000, scope: 'reading-operation:x:coffee-v3' }),
    )).rejects.toMatchObject({ name: 'AccountDeletedError' });
    expect([...store.docs.keys()]).toEqual(before);
  });

  it('a live owner reserves; no identity is written to any spend record', async () => {
    const store = new MemoryDocumentStore();
    const guard = new FirestoreSpendGuard(store, 5_000_000, false, now);
    await spendOwnerScope.run(OWNER, () =>
      guard.reserve({ key: 'k-1', ceilingMicros: 1000, scope: 'reading-operation:x:coffee-v3' }));
    const written = [...store.docs.entries()];
    expect(written.length).toBe(3);
    expect(JSON.stringify(written)).not.toContain(OWNER);
  });

  it('outside a decision-paid reading (no owner scope) the reservation is unchanged', async () => {
    const store = new MemoryDocumentStore();
    barrier(store);
    const guard = new FirestoreSpendGuard(store, 5_000_000, false, now);
    await guard.reserve({ key: 'k-1', ceilingMicros: 1000 });
    expect([...store.docs.keys()].some((k) => k.startsWith('aiSpendHolds/'))).toBe(true);
  });

  it('a barrier committed after an earlier reservation stops the next one (race order)', async () => {
    const store = new MemoryDocumentStore();
    const guard = new FirestoreSpendGuard(store, 5_000_000, false, now);
    await spendOwnerScope.run(OWNER, () => guard.reserve({ key: 'k-1', ceilingMicros: 1000 }));
    barrier(store);
    const before = [...store.docs.entries()].map(([k, v]) => [k, JSON.stringify(v)]);
    await expect(spendOwnerScope.run(OWNER, () => guard.reserve({ key: 'k-2', ceilingMicros: 1000 })))
      .rejects.toMatchObject({ name: 'AccountDeletedError' });
    expect([...store.docs.entries()].map(([k, v]) => [k, JSON.stringify(v)])).toEqual(before);
  });
});

describe('D-221 TX-C (auditor P1) — V2 / legacy decision-paid coffee (ai.handle path) is covered too', () => {
  const now = () => new Date('2026-12-07T10:00:00.000Z');
  const spendDocs = (store: MemoryDocumentStore) =>
    [...store.docs.entries()].filter(([k]) => /^aiSpend(Days|Holds|Scopes)\//.test(k));

  it('deleted owner (barrier lands between the claim and TX-C): no spend-guard write, owner_deleted', async () => {
    const store = new MemoryDocumentStore();
    const guard = new FirestoreSpendGuard(store, 5_000_000, false, now);
    const seen: Array<string | undefined> = [];
    const h = harness({
      store, port: true, binding: true,
      ai: async () => {
        seen.push(spendOwnerScope.getStore());
        store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });
        await guard.reserve({ key: 'legacy-call-1', ceilingMicros: 1000, scope: 'reading-operation:legacy' });
        return { overall: 'not reached' };
      },
    });
    const op = await h.createCoffee();
    expect(h.raw(op.operationId)?.coffeeCaptureContract).toBeUndefined();
    expect(await h.runWorker(op.operationId)).toBe('owner_deleted');
    expect(seen).toEqual([OWNER]);
    expect(spendDocs(store)).toEqual([]);
  });

  it('live owner: the reservation is written without any identity; a legacy free reading gets no owner scope', async () => {
    const store = new MemoryDocumentStore();
    const guard = new FirestoreSpendGuard(store, 5_000_000, false, now);
    const seen: Array<string | undefined> = [];
    const ai = async () => {
      seen.push(spendOwnerScope.getStore());
      await guard.reserve({ key: `call-${seen.length}`, ceilingMicros: 1000, scope: `reading-operation:${seen.length}` });
      return { overall: 'kahve okuması' };
    };
    const paid = harness({ store, port: true, binding: true, ai });
    const op = await paid.createCoffee();
    expect(await paid.runWorker(op.operationId)).toBe('completed');
    expect(seen).toEqual([OWNER]);
    expect(spendDocs(store).length).toBeGreaterThan(0);
    expect(JSON.stringify(spendDocs(store))).not.toContain(OWNER);

    const free = harness({ store, clock: paid.clock, binding: true, ai });
    const legacy = await free.createCoffee('coffee-src-free');
    expect(await free.runWorker(legacy.operationId)).toBe('completed');
    expect(seen).toEqual([OWNER, undefined]);
  });
});

describe('D-221 Economy KİLİT 2 — failRefusedSpend separates transient errors from refusals', () => {
  it('transient release error: nothing written, the error is rethrown (decision stays reserved, retryable)', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    h.spend.controls.failPrepare = true;
    await expect(h.flow.failFinal({ ownerUserId: OWNER, operationId: op.operationId, spendRefused: true }))
      .rejects.toThrow('orchestrator_read_phase_failed');
    expect(h.raw(op.operationId)?.status).toBe('waiting');
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    // Retried after the storage recovers: released + failed once.
    h.spend.controls.failPrepare = false;
    const done = await h.flow.failFinal({ ownerUserId: OWNER, operationId: op.operationId, spendRefused: true });
    expect(done.status).toBe('failed');
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.spend.calls.applied).toBe(1);
  });

  it('definitive refusal (decision already committed): failed only, decision unchanged (previous behaviour)', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    h.store.docs.set(`spendDecisions/${op.operationId}`, { identityKey: OWNER, state: 'committed' });
    const failed = await h.flow.failFinal({ ownerUserId: OWNER, operationId: op.operationId, spendRefused: true });
    expect(failed.status).toBe('failed');
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'committed', source: 'reserved' });
    expect(h.spend.calls.applied).toBe(0);
  });

  it('account deletion: rethrown, the operation is not written (previous behaviour)', async () => {
    const h = harness({ port: true, binding: true });
    const op = await h.createCoffee();
    h.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });
    await expect(h.flow.failFinal({ ownerUserId: OWNER, operationId: op.operationId, spendRefused: true }))
      .rejects.toMatchObject({ name: 'AccountDeletedError' });
    expect(h.raw(op.operationId)?.status).toBe('waiting');
    expect(await h.spend.state(op.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });
});

describe('D-221 G2 / K7 — the flag gates new reservations only', () => {
  it('restart with the flag off: an accepted decision still completes; no new reservation; no legacy path', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(Date.parse('2026-12-07T10:00:00.000Z'));
    const before = harness({ store, clock, port: true, binding: true });
    const accepted = await before.createCoffee();
    // Restart: flag off → no reserve port; the settlement binding is installed (G2).
    const after = harness({ store, clock, binding: true, spend: before.spend });
    expect(await after.runWorker(accepted.operationId)).toBe('completed');
    expect(await after.spend.state(accepted.operationId)).toEqual({ decision: 'committed', source: 'consumed' });
    expect(after.legacy.settleOperation).not.toHaveBeenCalled();
    const reserveCalls = after.spend.calls.reserve;
    const fresh = await after.createCoffee('coffee-src-new');
    expect(after.spend.calls.reserve).toBe(reserveCalls);
    expect(fresh.spendRequired).toBeUndefined();
  });

  it('restart with the flag off: an accepted decision refused by the budget is released, not stranded', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock(Date.parse('2026-12-07T10:00:00.000Z'));
    const before = harness({ store, clock, port: true, binding: true });
    const accepted = await before.createCoffee();
    const after = harness({
      store, clock, binding: true, spend: before.spend, ai: async () => { throw spendGuardRefusal(); },
    });
    expect(await after.runWorker(accepted.operationId)).toBe('failed');
    expect(await after.spend.state(accepted.operationId)).toEqual({ decision: 'released', source: 'returned' });
  });

  it('production wiring: a settlement port without a durable store fails closed; not_wired stays (K6)', () => {
    const config = loadConfig({});
    const review = {
      createReviewAccess: (): never => { throw new Error('test_review_port:not_expected'); },
      createPremiumGuard: (): never => { throw new Error('test_review_port:not_expected'); },
    };
    const port = { createBinding: (): never => { throw new Error('not_expected'); } };
    expect(() => createProductionReadingWiring(config, review, port)).toThrow('coffee_spend_binding:no_durable_store');
    expect(() => createProductionReadingWiring(config, review, {} as never)).toThrow('coffee_spend_binding:port_invalid');
    expect(() => createProductionReadingWiring({ ...config, coffeeSpendOrchestratorEnabled: true }, review, port))
      .toThrow('coffee_spend_orchestrator:not_wired');
  });
});
