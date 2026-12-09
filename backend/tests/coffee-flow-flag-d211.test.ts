/**
 * D-211 — coffee spend orchestrator integration behind a default-off flag.
 * Local only: in-memory store, FAKE provider (no AI call), fake spend ports.
 * The settlement goes through the real `bindPaidReadingSettlement` with a
 * fake ledger read phase and a fake orchestrator read phase.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { AccountDeletedError } from '../src/account/deletion-barrier.js';
import type { FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import {
  COFFEE_SPEND_PRODUCTION_ENABLED,
  coffeeSpendOrchestratorEnabled,
  loadConfig,
} from '../src/config.js';
import type { ServerClock } from '../src/reading/clock.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { parseStoredRecord, toStoredDocument, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { bindPaidReadingSettlement } from '../src/reading/paid-reading-settlement.js';
import { createProductionReadingWiring } from '../src/reading/production-wiring.js';
import {
  coffeeSpendReserveFromUserPort,
  ReadingFlow,
  type CoffeeSpendBinding,
  type CoffeeSpendReservePort,
} from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import { FortunePackAdapter, ReadingCommerceAdapter } from '../src/energy/orchestrator/adapters/index.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, firstFreeIdFor, SpendError } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { readSpendDecisionForProcessing } from '../src/energy/orchestrator/spend-processor-gate.js';
import { COFFEE_V3_CAPTURE_CONTRACT } from '../src/reading/operation-model.js';
import { createOperationTransitionPort } from '../src/reading/operation-repository.js';
import { readingAdmissionRefs, releaseActiveReadingInTx } from '../src/reading/reading-admission.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import { createCoffeeSpendBinding } from '../src/reading/reading-flow.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';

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

type SpendState = { decision: string; source: string };

/** Fake orchestrator: decision + its source live in the same store. */
function fakeSpend(store: MemoryDocumentStore, clock: ServerClock, options: { noSource?: boolean } = {}) {
  const calls = { reserve: 0, gate: 0, settle: 0, prepare: 0 };
  const controls = { failPrepare: false };
  const decisionRef = (operationId: string) => store.collection('spendDecisions').doc(operationId);
  const sourceRef = (operationId: string) => store.collection('spendSources').doc(operationId);

  const port: CoffeeSpendReservePort = {
    async reserve({ identityKey, operationId }) {
      calls.reserve += 1;
      if (options.noSource) return 'no_source';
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
  };

  // Ledger read phase (fortune-style): reads + validates the operation, writes in apply().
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

  const prepare = async (
    tx: FirestoreTransactionLike,
    input: { operationId: string; action: 'commit' | 'release' },
  ) => {
    calls.prepare += 1;
    const snap = await tx.get(decisionRef(input.operationId));
    // D-221: a not-reserved decision is a DEFINITIVE refusal in the real engine
    // (SpendError reservation_* / not_found), as opposed to a transient error.
    if (snap.data()?.state !== 'reserved') {
      const state = snap.data()?.state;
      throw new SpendError(
        state === undefined ? 'not_found'
          : state === 'released' ? 'reservation_released'
            : state === 'committed' ? 'reservation_committed' : 'corrupt_state',
      );
    }
    if (controls.failPrepare) throw new Error('orchestrator_read_phase_failed');
    const commit = input.action === 'commit';
    return {
      apply: () => {
        tx.set(decisionRef(input.operationId), { ...snap.data(), state: commit ? 'committed' : 'released' });
        tx.set(sourceRef(input.operationId), { state: commit ? 'consumed' : 'returned' });
      },
    };
  };

  const settle = bindPaidReadingSettlement(store, clock, ledger, prepare as never);
  const binding: CoffeeSpendBinding = {
    async decisionForProcessing({ operationId }) {
      calls.gate += 1;
      const state = (await decisionRef(operationId).get()).data()?.state;
      if (state === undefined) return 'not_required';
      return state === 'reserved' ? 'reserved' : 'refuse';
    },
    async settle(input) {
      calls.settle += 1;
      return settle(input);
    },
  };

  const state = async (operationId: string): Promise<SpendState> => ({
    decision: (await decisionRef(operationId).get()).data()?.state as string,
    source: (await sourceRef(operationId).get()).data()?.state as string,
  });

  return { port, binding, calls, controls, state };
}

function harness(options: {
  install?: boolean;
  noSource?: boolean;
  ai?: () => Promise<Record<string, unknown>>;
  providerStages?: unknown;
  credits?: unknown;
} = {}) {
  const store = new MemoryDocumentStore();
  const writes: string[] = [];
  const originalSet = store.docs.set.bind(store.docs);
  store.docs.set = (key: string, value: Record<string, unknown>) => {
    writes.push(key);
    return originalSet(key, value);
  };
  const clock = new FixedClock(Date.parse('2026-12-06T10:00:00.000Z'));
  const repository = new FirestoreReadingOperationRepository(store);
  const policy = provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });
  const spend = fakeSpend(store, clock, { noSource: options.noSource });
  const operations = new ReadingOperationService(
    repository, clock, policy, undefined,
    (options.credits as never) ?? undefined,
    options.install ? spend.port : null,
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
  if (options.install) flow.setCoffeeSpendBinding(spend.binding);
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
  const processor = new ReadingProcessor(
    repository, flow, stagedRepository as never, stagedImages as never, results as never,
    ai, clock, undefined, false, options.providerStages as never,
  );
  const createCoffee = (sourceRequestId = 'coffee-src-0001') =>
    operations.create({ ownerUserId: OWNER, readingType: 'coffee', sourceRequestId });
  const runWorker = async (operationId: string) => {
    clock.advance(60_000);
    return processor.process(operationId);
  };
  return { store, writes, clock, operations, flow, ai, spend, legacy, processor, createCoffee, runWorker };
}

describe('D-211 flag and production lock', () => {
  it('is off by default and opens only on exactly "true" outside a locked environment', () => {
    expect(loadConfig({}).coffeeSpendOrchestratorEnabled).toBe(false);
    expect(loadConfig({ APP_ENV: 'development', ORACLY_COFFEE_SPEND_ORCHESTRATOR: '1' }).coffeeSpendOrchestratorEnabled).toBe(false);
    expect(loadConfig({ APP_ENV: 'development', ORACLY_COFFEE_SPEND_ORCHESTRATOR: 'yes' }).coffeeSpendOrchestratorEnabled).toBe(false);
    expect(loadConfig({ APP_ENV: 'development', ORACLY_COFFEE_SPEND_ORCHESTRATOR: 'true' }).coffeeSpendOrchestratorEnabled).toBe(true);
  });

  it('stays off in production / staging / Cloud Run even when the environment says true', () => {
    expect(COFFEE_SPEND_PRODUCTION_ENABLED).toBe(false);
    expect(coffeeSpendOrchestratorEnabled({ raw: 'true', locked: true, cloudRun: false })).toBe(false);
    expect(coffeeSpendOrchestratorEnabled({ raw: 'true', locked: false, cloudRun: true })).toBe(false);
    expect(coffeeSpendOrchestratorEnabled({ raw: 'true', locked: true, cloudRun: true })).toBe(false);
    expect(coffeeSpendOrchestratorEnabled({ raw: 'true', locked: false, cloudRun: false })).toBe(true);
  });

  it('production wiring refuses an enabled flag instead of silently running the legacy flow', () => {
    const config = loadConfig({});
    // D-220 Z3 — the review port is now required; this test-only port throws if anything is built,
    // so the assertion below still proves the flag refusal happens before any wiring.
    const testOnlyReviewPort = {
      createReviewAccess: (): never => { throw new Error('test_review_port:not_expected'); },
      createPremiumGuard: (): never => { throw new Error('test_review_port:not_expected'); },
    };
    expect(() => createProductionReadingWiring({ ...config, coffeeSpendOrchestratorEnabled: true }, testOnlyReviewPort)).toThrow(
      'coffee_spend_orchestrator:not_wired',
    );
  });
});

describe('D-211 flag off — legacy coffee flow unchanged', () => {
  it('no binding: no gate, no reserve, no settlement port; legacy ledger path used', async () => {
    const h = harness();
    expect(h.flow.coffeeSpendGate()).toBeNull();
    const created = await h.createCoffee();
    expect(await h.runWorker(created.operationId)).toBe('completed');
    expect(h.spend.calls).toEqual({ reserve: 0, gate: 0, settle: 0, prepare: 0 });
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.legacy.settleOperation).toHaveBeenCalledTimes(1);
    expect(h.legacy.noteCompleted).toHaveBeenCalledTimes(1);
    expect((await h.operations.get(OWNER, created.operationId)).status).toBe('ready');
  });

  it('a legacy operation (no decision) writes the same documents with or without the binding — ready', async () => {
    const off = harness();
    const on = harness({ install: true });
    const a = await off.createCoffee();
    // Same legacy operation on the flag-on side: created WITHOUT the port.
    const legacyService = new ReadingOperationService(
      new FirestoreReadingOperationRepository(on.store), on.clock,
      provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 }),
      () => a.operationId,
    );
    const b = await legacyService.create({ ownerUserId: OWNER, readingType: 'coffee', sourceRequestId: 'coffee-src-0001' });
    expect(b.operationId).toBe(a.operationId);
    off.writes.length = 0;
    on.writes.length = 0;
    expect(await off.runWorker(a.operationId)).toBe('completed');
    expect(await on.runWorker(b.operationId)).toBe('completed');
    expect(on.writes).toEqual(off.writes);
    expect(on.spend.calls.settle).toBe(0);
    expect(on.legacy.settleOperation).toHaveBeenCalledTimes(1);
    expect(off.legacy.settleOperation).toHaveBeenCalledTimes(1);
    expect(on.ai.handle).toHaveBeenCalledTimes(1);
    expect(off.ai.handle).toHaveBeenCalledTimes(1);
  });

  it('flag off — failed: legacy refund / restore path, call counts unchanged', async () => {
    const h = harness({ ai: async () => ({}) });
    const created = await h.createCoffee();
    expect(await h.runWorker(created.operationId)).toBe('failed');
    expect(h.legacy.settleOperation).toHaveBeenCalledTimes(1);
    expect(h.legacy.restoreByOperation).toHaveBeenCalledTimes(1);
    expect(h.spend.calls).toEqual({ reserve: 0, gate: 0, settle: 0, prepare: 0 });
    expect((await h.operations.get(OWNER, created.operationId)).status).toBe('failed');
  });
});

describe('D-211 flag on — create', () => {
  it('coffee create reserves through the orchestrator once; the legacy credit gate is not called', async () => {
    const credits = {
      enabled: true,
      mode: 'enforced',
      reserveForCreate: vi.fn(async () => {
        throw new Error('must_not_be_called');
      }),
      releaseReservation: vi.fn(async () => undefined),
    };
    const h = harness({ install: true, credits });
    const created = await h.createCoffee();
    expect(created.status).toBe('waiting');
    expect(h.spend.calls.reserve).toBe(1);
    expect(credits.reserveForCreate).not.toHaveBeenCalled();
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    // Idempotent replay of the same create: same operation, same decision.
    const replay = await h.createCoffee();
    expect(replay.operationId).toBe(created.operationId);
    expect(h.spend.calls.reserve).toBe(2);
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });

  it('no spend source → credit_required; the operation is never left runnable', async () => {
    const h = harness({ install: true, noSource: true });
    await expect(h.createCoffee()).rejects.toMatchObject({ code: 'credit_required' });
    expect(h.spend.calls.reserve).toBe(1);
    const stored = [...h.store.docs.entries()]
      .filter(([path]) => path.startsWith('readingOperations/'))
      .map(([, data]) => parseStoredRecord(data))
      .filter((record) => record !== null);
    expect(stored).toHaveLength(1);
    expect(stored[0]!.status).toBe('failed');
    expect(h.ai.handle).not.toHaveBeenCalled();
  });

  it('palm and soulmate creates are not affected by the coffee port', async () => {
    const h = harness({ install: true });
    const palm = await h.operations.create({ ownerUserId: OWNER, readingType: 'palm', sourceRequestId: 'palm-src-0001' });
    const soulmate = await h.operations.create({ ownerUserId: OWNER, readingType: 'soulmate', sourceRequestId: 'soul-src-0001' });
    expect(palm.status).toBe('waiting');
    expect(soulmate.status).toBe('waiting');
    expect(h.spend.calls.reserve).toBe(0);
  });

  it('tarot gates do not reference the coffee spend flag or ports', () => {
    for (const file of ['tarot-billing-gate.ts', 'tarot-premium-gate.ts']) {
      const source = readFileSync(new URL(`../src/reading/${file}`, import.meta.url), 'utf8');
      expect(source.includes('coffeeSpend')).toBe(false);
    }
  });

  it('maps the orchestrator user port: reserved / no_source / other errors', async () => {
    const ok = coffeeSpendReserveFromUserPort({ reserve: async () => ({ state: 'reserved' }) });
    expect(await ok.reserve({ identityKey: OWNER, operationId: 'a'.repeat(32) })).toBe('reserved');
    const empty = coffeeSpendReserveFromUserPort({
      reserve: async () => {
        throw Object.assign(new Error('insufficient_energy'), { code: 'insufficient_energy' });
      },
    });
    expect(await empty.reserve({ identityKey: OWNER, operationId: 'a'.repeat(32) })).toBe('no_source');
    const broken = coffeeSpendReserveFromUserPort({
      reserve: async () => {
        throw Object.assign(new Error('unsupported_kind'), { code: 'unsupported_kind' });
      },
    });
    await expect(broken.reserve({ identityKey: OWNER, operationId: 'a'.repeat(32) })).rejects.toThrow('unsupported_kind');
    const released = coffeeSpendReserveFromUserPort({ reserve: async () => ({ state: 'released' }) });
    await expect(released.reserve({ identityKey: OWNER, operationId: 'a'.repeat(32) })).rejects.toMatchObject({ code: 'unavailable' });
  });
});

describe('D-211 flag on — processor gate and settlement', () => {
  it('reserved → exactly one provider call; ready and decision commit in ONE transaction', async () => {
    const h = harness({ install: true });
    const created = await h.createCoffee();
    let transactions = 0;
    const originalRun = h.store.runTransaction.bind(h.store);
    h.store.runTransaction = ((fn: never) => {
      transactions += 1;
      return originalRun(fn);
    }) as typeof h.store.runTransaction;
    expect(await h.runWorker(created.operationId)).toBe('completed');
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect(h.spend.calls.settle).toBe(1);
    expect(h.spend.calls.prepare).toBe(1);
    const operation = await h.operations.get(OWNER, created.operationId);
    expect(operation.status).toBe('ready');
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'committed', source: 'consumed' });
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect(h.legacy.noteCompleted).not.toHaveBeenCalled();
    // claim (1) + settlement (1) — the ready transition is not a separate write.
    expect(transactions).toBe(2);
  });

  it('settlement is atomic: a failing orchestrator phase writes neither the operation nor the decision', async () => {
    const h = harness({ install: true });
    const created = await h.createCoffee();
    h.clock.advance(60_000);
    await h.flow.claim(OWNER, created.operationId);
    // The orchestrator read phase fails AFTER the ledger read phase prepared the ready transition.
    h.spend.controls.failPrepare = true;
    await expect(h.flow.complete({
      ownerUserId: OWNER, operationId: created.operationId, resultId: `coffee_${created.operationId}`,
    })).rejects.toThrow('orchestrator_read_phase_failed');
    expect((await h.operations.get(OWNER, created.operationId)).status).toBe('processing');
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
  });

  it('refuse → no provider call, operation failed, no release / refund / commit', async () => {
    const h = harness({ install: true });
    const created = await h.createCoffee();
    await h.store.runTransaction(async (tx) => {
      tx.set(h.store.collection('spendDecisions').doc(created.operationId), { identityKey: OWNER, state: 'held_unknown' });
    });
    expect(await h.runWorker(created.operationId)).toBe('failed');
    expect(h.ai.handle).not.toHaveBeenCalled();
    // Security bulgu 6: a release is attempted; the held decision refuses it → nothing settled.
    expect(h.spend.calls.settle).toBe(1);
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'held_unknown', source: 'reserved' });
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect((await h.operations.get(OWNER, created.operationId)).status).toBe('failed');
  });

  it('failed → release in the same transaction as the failed transition, once; legacy restore 0', async () => {
    const h = harness({ install: true, ai: async () => ({}) });
    const created = await h.createCoffee();
    expect(await h.runWorker(created.operationId)).toBe('failed');
    expect(h.ai.handle).toHaveBeenCalledTimes(1);
    expect((await h.operations.get(OWNER, created.operationId)).status).toBe('failed');
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'released', source: 'returned' });
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    // A repeated failure does not release twice (decision no longer reserved).
    await h.flow.failFinal({ ownerUserId: OWNER, operationId: created.operationId, failureCode: 'unavailable' });
    // Security bulgu 6: the refused repeat attempts a release; the released decision refuses it.
    expect(h.spend.calls.prepare).toBe(2);
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'released', source: 'returned' });
  });

  it('unknown provider outcome → no provider call, no commit, no release, no legacy restore', async () => {
    const providerStages = {
      claimAttempt: vi.fn(async () => ({ state: 'provider_outcome_unknown', attemptId: 'attempt-1' })),
      markCompleted: vi.fn(),
      markPersisted: vi.fn(),
      markRejected: vi.fn(),
    };
    const h = harness({ install: true, providerStages });
    const created = await h.createCoffee();
    expect(await h.runWorker(created.operationId)).toBe('failed'); // paid_held → terminal delivery
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(h.spend.calls.settle).toBe(0);
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
    expect(h.legacy.restoreByOperation).not.toHaveBeenCalled();
    expect(h.legacy.settleOperation).not.toHaveBeenCalled();
    expect((await h.operations.get(OWNER, created.operationId)).status).toBe('processing');
  });

  it('deletion barrier at the gate → owner_deleted, no provider call, nothing settled', async () => {
    const h = harness({ install: true });
    const created = await h.createCoffee();
    // The owner's deletion barrier rejects the gate read (orchestrator transaction).
    const failing: CoffeeSpendBinding = {
      decisionForProcessing: async () => {
        throw new AccountDeletedError();
      },
      settle: async () => null,
    };
    h.flow.setCoffeeSpendBinding(failing);
    expect(await h.runWorker(created.operationId)).toBe('owner_deleted');
    expect(h.ai.handle).not.toHaveBeenCalled();
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });

  it('client /fail and /claim are refused for an operation paid by a reserved decision', async () => {
    const h = harness({ install: true });
    const created = await h.createCoffee();
    await expect(h.flow.failFromClient({ ownerUserId: OWNER, operationId: created.operationId }))
      .rejects.toMatchObject({ code: 'conflict' });
    await expect(h.flow.claimFromClient(OWNER, created.operationId)).rejects.toMatchObject({ code: 'conflict' });
    expect(await h.spend.state(created.operationId)).toEqual({ decision: 'reserved', source: 'reserved' });
  });
});

// ================================================================ D-211 ek: gerçek parçalar
//
// Real orchestrator (createSpendOrchestrator, readingFlowSettlement: true),
// real processor gate (readSpendDecisionForProcessing), real
// bindPaidReadingSettlement with the REAL operation transition port
// (operation-repository prepare / apply). Strict in-memory store: a read after
// a write in one transaction throws like the SDK. Fake provider only.

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';

type StrictWrite = { op: 'set' | 'update' | 'delete'; path: string; data?: Record<string, unknown> };

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Record<string, unknown>>();
  readonly commits: StrictWrite[][] = [];
  readonly txReads: string[][] = [];
  transactions = 0;
  readAfterWrite = 0;
  failPlainReadsOf: string | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          path,
          get: async () => {
            if (this.failPlainReadsOf && path.startsWith(this.failPlainReadsOf)) throw new Error('store_down');
            const data = this.docs.get(path);
            return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
          },
        };
      },
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const writes: StrictWrite[] = [];
    const reads: string[] = [];
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: (ref) => {
        if (writes.length > 0) {
          this.readAfterWrite += 1;
          throw new Error(SDK_READ_AFTER_WRITE);
        }
        reads.push(path(ref));
        const data = this.docs.get(path(ref));
        return Promise.resolve({ exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) });
      },
      set: (ref, data) => { writes.push({ op: 'set', path: path(ref), data: structuredClone({ ...data }) }); },
      update: (ref, data) => { writes.push({ op: 'update', path: path(ref), data: structuredClone({ ...data }) }); },
      delete: (ref) => { writes.push({ op: 'delete', path: path(ref) }); },
    };
    const result = await fn(tx);
    for (const w of writes) {
      if (w.op === 'delete') this.docs.delete(w.path);
      else if (w.op === 'set') this.docs.set(w.path, w.data!);
      else this.docs.set(w.path, { ...(this.docs.get(w.path) ?? {}), ...w.data });
    }
    this.commits.push(writes);
    this.txReads.push(reads);
    return result;
  }
}

const B_OWNER = 'sub:d211-flow-owner-a';
const V3_INTENTION = 'iş hayatım nasıl gidecek';
const V3_IMAGES = [
  { slot: 'cup_inside', bytes: Buffer.from('a'), mimeType: 'image/jpeg' },
  { slot: 'cup_side', bytes: Buffer.from('b'), mimeType: 'image/jpeg' },
  { slot: 'saucer', bytes: Buffer.from('c'), mimeType: 'image/jpeg' },
];

const deepStandIn: ProtectedRightAdapter = Object.freeze({
  adapterId: 'deep_tarot_pass' as const,
  supports: () => false,
  prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); },
  getHolding: async () => 0,
});

function seedEnergy(store: StrictStore, units: number) {
  const sourceRef = 'synthetic\0d211-flow-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  store.docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey: B_OWNER, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
  });
  store.docs.set(`energyBalances/${balanceId(B_OWNER)}`, {
    schemaVersion: 1, identityKey: B_OWNER, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

function seedCommerce(store: StrictStore, units: number) {
  const rid = readingDocId(B_OWNER);
  store.docs.set(`readingEntitlementBalances/${rid}`, { coffee: units, palm: 0, coffeePurchases: 1, palmPurchases: 0 });
  store.docs.set(`readingEntitlementLots/${rid}`, {
    items: [{ purchaseId: 'synthetic-d211-flow-purchase', feature: 'coffee', remaining: units, units, refunded: false }],
  });
}

type RealOptions = {
  energy?: number;
  commerce?: number;
  firstFree?: boolean;
  weekly?: boolean;
  /** P1-2: the reserve call commits, then the response is lost (throws). */
  loseReserveResponse?: { remaining: number };
};

function realWorld(opts: RealOptions = {}) {
  const store = new StrictStore();
  const clock = new FixedClock(Date.parse('2026-12-09T09:00:00.000Z'));
  if (opts.energy) seedEnergy(store, opts.energy);
  if (opts.commerce) seedCommerce(store, opts.commerce);
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d211-flow', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: opts.weekly ? new Set(['coffee']) : new Set(),
    adapters: [new FortunePackAdapter(ledger), new ReadingCommerceAdapter(store), deepStandIn],
    ...(opts.firstFree ? { firstFreePolicy: 'oncePerAccountPilot' as const } : {}),
    readingFlowSettlement: true,
  };
  const userPort = createSpendOrchestrator(store, clock, deps);
  const repository = new FirestoreReadingOperationRepository(store);
  const settle = bindPaidReadingSettlement(
    store, clock, ledger, createSpendReadingFlowSettle(store, clock, deps), createOperationTransitionPort(repository),
  );
  const binding = createCoffeeSpendBinding({ store, readDecision: readSpendDecisionForProcessing, settle });
  const policy = provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });
  const lossy = opts.loseReserveResponse;
  const reservePort = lossy
    ? {
        reserve: async (auth: { identityKey: string }, body: unknown) => {
          const result = await userPort.reserve(auth, body);
          if (lossy.remaining > 0) {
            lossy.remaining -= 1;
            throw new Error('response_lost_after_commit');
          }
          return result;
        },
      }
    : userPort;
  const operations = new ReadingOperationService(
    repository, clock, policy, undefined, undefined, coffeeSpendReserveFromUserPort(reservePort, binding),
  );
  const gems = new GemLedger(store, clock, provisionalGemCostPolicy({ coffee: 10 }));
  const flow = new ReadingFlow(store, clock, operations, gems, null, ledger);
  flow.setCoffeeSpendBinding(binding);
  const results = new ReadingResultRepository(store);
  const ai = {
    handle: vi.fn(async () => ({ overall: 'legacy' })),
    coffeeV3: vi.fn(async () => ({ overall: 'kahve falı' })),
  };
  const stagedImages = {
    hasAnyCoffeeV2Slot: async () => false,
    retrieveCoffeeV3ForProcessing: async () => V3_IMAGES,
    deleteCoffeeV3Slots: vi.fn(async () => undefined),
  };
  const processor = new ReadingProcessor(
    repository, flow, {} as never, stagedImages as never, results, ai, clock,
  );
  const createV3 = (n: number) => operations.create({
    ownerUserId: B_OWNER, readingType: 'coffee', sourceRequestId: `v3-src-${n.toString().padStart(4, '0')}`,
    coffeeIntention: V3_INTENTION, coffeeInputContract: 'trusted_intention_v1',
    coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
  const admissionPath = () =>
    (readingAdmissionRefs(store, B_OWNER, 60_000, 0).admission as unknown as { path: string }).path;
  const decision = (operationId: string) => store.docs.get(`spendDecisions/${decisionIdFor(B_OWNER, operationId)}`);
  const op = (operationId: string) => store.docs.get(`readingOperations/${operationId}`);
  const runWorker = async (operationId: string) => {
    clock.advance(60_000);
    return processor.process(operationId);
  };
  return {
    store, clock, userPort, binding, operations, flow, results, ai, processor, createV3, admissionPath, decision, op, runWorker,
    gems,
  };
}

describe('D-211 ek — operation-repository prepare / apply split (old mutate equivalence)', () => {
  /** Test-local copy of the PRE-D-211 `mutate` body (reference behaviour). */
  async function legacyMutate(
    store: StrictStore,
    operationId: string,
    ownerUserId: string,
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
  ) {
    const ref = store.collection('readingOperations').doc(operationId);
    return store.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = parseStoredRecord(snap.data());
      if (!current || current.ownerUserId !== ownerUserId) throw new Error('reading_storage_unavailable');
      const next = apply(current);
      const active = (r: ReadingOperationRecord) => r.status === 'waiting' || r.status === 'processing';
      if (active(current) && !active(next)) {
        const refs = readingAdmissionRefs(store, ownerUserId, 60_000, next.updatedAtMs);
        const admissionSnap = await tx.get(refs.admission);
        releaseActiveReadingInTx(tx, next.updatedAtMs, admissionSnap, refs.admission);
      }
      tx.set(ref, toStoredDocument(next));
      return next;
    });
  }

  it('same reads, same writes (paths, data, order) as the old mutate — ending and non-ending transitions', async () => {
    const transitions: Array<(c: ReadingOperationRecord) => ReadingOperationRecord> = [
      (c) => ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: c.updatedAtMs + 5 }),
      (c) => ({ ...c, status: 'processing', executionStartedAtMs: c.updatedAtMs + 1, updatedAtMs: c.updatedAtMs + 1 }),
      (c) => ({ ...c, status: 'ready', resultId: `coffee_${c.operationId}`, updatedAtMs: c.updatedAtMs + 9 }),
    ];
    for (const transition of transitions) {
      const oldWorld = realWorld({ energy: 13 });
      const newWorld = realWorld({ energy: 13 });
      const a = await oldWorld.createV3(1);
      const b = await newWorld.createV3(1);
      // Same operation document on both sides (ids differ: random) → compare by normalised paths.
      const norm = (paths: string[], id: string) => paths.map((p) => p.replace(id, '<op>'));
      const beforeOld = oldWorld.store.commits.length;
      const beforeNew = newWorld.store.commits.length;
      await legacyMutate(oldWorld.store, a.operationId, B_OWNER, transition);
      await new FirestoreReadingOperationRepository(newWorld.store).mutate(b.operationId, B_OWNER, transition);
      const oldCommits = oldWorld.store.commits.slice(beforeOld);
      const newCommits = newWorld.store.commits.slice(beforeNew);
      expect(newCommits).toHaveLength(1);
      expect(norm(newCommits[0]!.map((w) => w.path), b.operationId)).toEqual(norm(oldCommits[0]!.map((w) => w.path), a.operationId));
      expect(newCommits[0]!.map((w) => w.op)).toEqual(oldCommits[0]!.map((w) => w.op));
      const strip = (w: StrictWrite, id: string) => JSON.parse(JSON.stringify(w.data).split(id).join('<op>'));
      expect(newCommits[0]!.map((w) => strip(w, b.operationId))).toEqual(oldCommits[0]!.map((w) => strip(w, a.operationId)));
      expect(norm(newWorld.store.txReads.at(-1)!, b.operationId)).toEqual(norm(oldWorld.store.txReads.at(-1)!, a.operationId));
      expect(newWorld.store.readAfterWrite).toBe(0);
    }
  });

  it('a foreign owner is refused before any write (unchanged)', async () => {
    const w = realWorld({ energy: 13 });
    const a = await w.createV3(2);
    const before = w.store.commits.length;
    await expect(new FirestoreReadingOperationRepository(w.store).mutate(a.operationId, 'sub:someone-else', (c) => c))
      .rejects.toThrow('reading_storage_unavailable');
    expect(w.store.commits.slice(before).flat()).toEqual([]);
  });
});

describe('D-211 ek — real transition port: ready / failed + decision settle in ONE transaction', () => {
  const cases: Array<[string, RealOptions, string]> = [
    ['energy', { energy: 13 }, 'energy'],
    ['first_free', { firstFree: true, energy: 13 }, 'first_free'],
    ['weekly_free', { weekly: true, energy: 13 }, 'weekly_free'],
    ['reading_commerce', { commerce: 2, energy: 13 }, 'protected'],
  ];

  for (const [label, opts, kind] of cases) {
    it(`${label}: worker ready → op ready + admission released + decision committed, one settlement commit`, async () => {
      const w = realWorld(opts);
      const created = await w.createV3(10);
      expect(w.decision(created.operationId)).toMatchObject({ state: 'reserved', kind, settlement: 'reading_flow' });
      expect(w.store.docs.get(w.admissionPath())).toMatchObject({ activeCount: 1 });
      const before = w.store.transactions;
      expect(await w.runWorker(created.operationId)).toBe('completed');
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.ai.handle).not.toHaveBeenCalled();
      expect(w.op(created.operationId)).toMatchObject({ status: 'ready', resultId: `coffee_${created.operationId}` });
      expect(w.decision(created.operationId)).toMatchObject({ state: 'committed' });
      expect(w.store.docs.get(w.admissionPath())).toMatchObject({ activeCount: 0 });
      // The settlement commit carries admission + operation + source + decision + event together.
      const settlement = w.store.commits.find((c) => c.some((x) => x.path.startsWith('spendDecisions/')) &&
        c.some((x) => x.path === `readingOperations/${created.operationId}`));
      expect(settlement).toBeDefined();
      const paths = settlement!.map((x) => x.path);
      expect(paths[0]).toBe(w.admissionPath());
      expect(paths[1]).toBe(`readingOperations/${created.operationId}`);
      expect(paths.some((p) => p.startsWith('spendEvents/'))).toBe(true);
      // claim, result persist, settlement, notification claim + mark: settlement is a single one of them.
      expect(w.store.commits.filter((c) => c.some((x) => x.path.startsWith('spendDecisions/'))).length).toBe(2); // reserve + settle
      expect(w.store.transactions - before).toBeGreaterThan(0);
      expect(w.store.readAfterWrite).toBe(0);
      if (label === 'first_free') {
        expect(w.store.docs.get(`freeFirstReading/${firstFreeIdFor(B_OWNER)}`)).toMatchObject({ state: 'consumed' });
      }
      if (label === 'energy') {
        expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 10, reserved: 0 });
      }
    });

    it(`${label}: worker failed → op failed + admission released + decision released, one commit; no legacy restore`, async () => {
      const w = realWorld(opts);
      const created = await w.createV3(11);
      w.ai.coffeeV3.mockImplementationOnce(async () => {
        const { CoffeeV3TerminalFailure } = await import('../src/ai/reading/coffee-v3-live-pipeline.js');
        throw new CoffeeV3TerminalFailure('unavailable' as never, 'synthetic' as never);
      });
      expect(await w.runWorker(created.operationId)).toBe('failed');
      expect(w.op(created.operationId)).toMatchObject({ status: 'failed', failureCode: 'unavailable' });
      expect(w.decision(created.operationId)).toMatchObject({ state: 'released' });
      expect(w.store.docs.get(w.admissionPath())).toMatchObject({ activeCount: 0 });
      const settlement = w.store.commits.find((c) => c.some((x) => x.path.startsWith('spendDecisions/')) &&
        c.some((x) => x.path === `readingOperations/${created.operationId}`));
      expect(settlement!.map((x) => x.path).slice(0, 2)).toEqual([w.admissionPath(), `readingOperations/${created.operationId}`]);
      expect(w.store.readAfterWrite).toBe(0);
      if (label === 'energy') {
        expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 13, reserved: 0 });
      }
      if (label === 'reading_commerce') {
        expect(w.store.docs.get(`readingEntitlementBalances/${readingDocId(B_OWNER)}`)).toMatchObject({ coffee: 2 });
      }
    });
  }
});

describe('D-211 ek — processor gate with the real readSpendDecisionForProcessing', () => {
  it('reserved → one provider call', async () => {
    const w = realWorld({ energy: 13 });
    const created = await w.createV3(20);
    expect(await w.binding.decisionForProcessing({ identityKey: B_OWNER, operationId: created.operationId })).toBe('reserved');
    expect(await w.runWorker(created.operationId)).toBe('completed');
    expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
  });

  it('refuse (decision released before processing) → no provider call, op failed, nothing refunded twice', async () => {
    const w = realWorld({ energy: 13 });
    const created = await w.createV3(21);
    await w.userPort.release({ identityKey: B_OWNER, operationId: created.operationId });
    const energyAfterRelease = w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`);
    expect(await w.runWorker(created.operationId)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.op(created.operationId)).toMatchObject({ status: 'failed' });
    expect(w.decision(created.operationId)).toMatchObject({ state: 'released' });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toEqual(energyAfterRelease);
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('unavailable (store read failure) → no provider call, retryable failure, nothing settled', async () => {
    const w = realWorld({ energy: 13 });
    const created = await w.createV3(22);
    w.store.failPlainReadsOf = 'spendDecisions/';
    await expect(w.runWorker(created.operationId)).rejects.toBeTruthy();
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.decision(created.operationId)).toMatchObject({ state: 'reserved' });
    expect(w.op(created.operationId)).toMatchObject({ status: 'processing' });
    // After the store recovers the retry runs exactly once.
    w.store.failPlainReadsOf = null;
    expect(await w.runWorker(created.operationId)).toBe('completed');
    expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
  });

  it('Security bulgu 6: gem debit added after the reservation → refuse → no provider call, op failed + decision released + energy back in ONE commit', async () => {
    const w = realWorld({ energy: 13 });
    const created = await w.createV3(23);
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 10, reserved: 3 });
    w.store.docs.set(`readingOperations/${created.operationId}`, {
      ...w.op(created.operationId)!, gemDebitId: 'synthetic-gem-debit-23',
    });
    expect(await w.binding.decisionForProcessing({ identityKey: B_OWNER, operationId: created.operationId })).toBe('refuse');
    expect(await w.runWorker(created.operationId)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.op(created.operationId)).toMatchObject({ status: 'failed', failureCode: 'unavailable' });
    expect(w.decision(created.operationId)).toMatchObject({ state: 'released' });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 13, reserved: 0 });
    const settlement = w.store.commits.find((c) => c.some((x) => x.path.startsWith('spendDecisions/') && x.data?.state === 'released'));
    expect(settlement!.map((x) => x.path)).toContain(`readingOperations/${created.operationId}`);
    expect(w.store.readAfterWrite).toBe(0);
    // A second refused failure: the decision is already released → no second refund.
    const energyBefore = structuredClone(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`));
    const releasedCommits = () => w.store.commits.filter((c) => c.some((x) => x.path.startsWith('spendEvents/'))).length;
    const eventsBefore = releasedCommits();
    await w.flow.failFinal({ ownerUserId: B_OWNER, operationId: created.operationId, failureCode: 'unavailable', spendRefused: true });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toEqual(energyBefore);
    expect(releasedCommits()).toBe(eventsBefore);
    expect(w.decision(created.operationId)).toMatchObject({ state: 'released' });
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('refuse on an already released decision (worker) → op failed, no second refund', async () => {
    const w = realWorld({ energy: 13 });
    const created = await w.createV3(24);
    await w.userPort.release({ identityKey: B_OWNER, operationId: created.operationId });
    const energyAfterRelease = structuredClone(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`));
    const events = w.store.commits.filter((c) => c.some((x) => x.path.startsWith('spendEvents/'))).length;
    expect(await w.runWorker(created.operationId)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.op(created.operationId)).toMatchObject({ status: 'failed' });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toEqual(energyAfterRelease);
    expect(w.store.commits.filter((c) => c.some((x) => x.path.startsWith('spendEvents/'))).length).toBe(events);
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('a legacy (non-V3) coffee operation without decision → not_required → legacy path', async () => {
    const w = realWorld({ energy: 13 });
    const legacyService = new ReadingOperationService(
      new FirestoreReadingOperationRepository(w.store), w.clock,
      provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 }),
    );
    const created = await legacyService.create({ ownerUserId: B_OWNER, readingType: 'coffee', sourceRequestId: 'legacy-src-01' });
    expect(await w.binding.decisionForProcessing({ identityKey: B_OWNER, operationId: created.operationId })).toBe('not_required');
  });
});

describe('D-211 P1-1 — gem acceleration refused for an operation with a spend decision (real GemLedger)', () => {
  it('reserve → accelerate refused (conflict), gem balance and operation unchanged, nothing written → normal flow completes', async () => {
    const w = realWorld({ energy: 13 });
    await w.gems.credit({ ownerUserId: B_OWNER, amount: 50, idempotencyKey: 'seed-gems-p11' });
    const created = await w.createV3(30);
    const before = JSON.stringify([...w.store.docs.entries()].sort());
    const commits = w.store.commits.length;
    await expect(w.gems.accelerate({
      ownerUserId: B_OWNER, operationId: created.operationId, idempotencyKey: 'accel-key-p11-0001',
    })).rejects.toMatchObject({ code: 'conflict' });
    expect(JSON.stringify([...w.store.docs.entries()].sort())).toBe(before);
    expect(w.store.commits.slice(commits).flat()).toEqual([]);
    expect(await w.gems.balanceOf(B_OWNER)).toBe(50);
    expect(w.op(created.operationId)).toMatchObject({ status: 'waiting', gemDebitId: null });
    expect(w.store.readAfterWrite).toBe(0);
    expect(await w.runWorker(created.operationId)).toBe('completed');
    expect(w.decision(created.operationId)).toMatchObject({ state: 'committed' });
    expect(await w.gems.balanceOf(B_OWNER)).toBe(50);
  });

  it('legacy operation (no decision): accelerate writes exactly the old documents; the only addition is one decision read', async () => {
    const w = realWorld({ energy: 13 });
    await w.gems.credit({ ownerUserId: B_OWNER, amount: 50, idempotencyKey: 'seed-gems-p11b' });
    const legacyService = new ReadingOperationService(
      new FirestoreReadingOperationRepository(w.store), w.clock,
      provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 }),
    );
    const created = await legacyService.create({ ownerUserId: B_OWNER, readingType: 'coffee', sourceRequestId: 'legacy-src-p11' });
    const result = await w.gems.accelerate({
      ownerUserId: B_OWNER, operationId: created.operationId, idempotencyKey: 'accel-key-p11-0002',
    });
    expect(result.outcome).toBe('accelerated');
    const paths = w.store.commits.at(-1)!.map((x) => x.path.split('/')[0]);
    expect(paths).toEqual(['gemTransactions', 'gemTransactionKeys', 'gemBalances', 'readingOperations']);
    const reads = w.store.txReads.at(-1)!.map((p) => p.split('/')[0]);
    expect(reads).toEqual(['readingOperations', 'gemTransactionKeys', 'gemBalances', 'spendDecisions']);
    expect(await w.gems.balanceOf(B_OWNER)).toBe(40);
    expect(w.store.readAfterWrite).toBe(0);
  });
});

describe('D-211 P1-2 — reserve throws after its transaction committed (lost response)', () => {
  it('decision reserved → op failed + release in ONE commit, energy back once; replay returns the failed record, no second spend', async () => {
    const w = realWorld({ energy: 13, loseReserveResponse: { remaining: 1 } });
    await expect(w.createV3(40)).rejects.toMatchObject({ code: 'unavailable' });
    const opPath = [...w.store.docs.keys()].find((p) => p.startsWith('readingOperations/'))!;
    const operationId = opPath.split('/')[1]!;
    expect(w.op(operationId)).toMatchObject({ status: 'failed', failureCode: 'unavailable' });
    expect(w.decision(operationId)).toMatchObject({ state: 'released' });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 13, reserved: 0 });
    expect(w.store.docs.get(w.admissionPath())).toMatchObject({ activeCount: 0 });
    const releaseCommit = w.store.commits.find((c) => c.some((x) => x.path.startsWith('spendDecisions/') && x.data?.state === 'released'));
    expect(releaseCommit!.map((x) => x.path)).toContain(opPath);
    expect(w.store.readAfterWrite).toBe(0);
    // Replay of the same create: the failed record comes back, nothing is spent or refunded again.
    const energyBefore = structuredClone(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`));
    const commits = w.store.commits.length;
    const replay = await w.createV3(40);
    expect(replay.operationId).toBe(operationId);
    expect(replay.status).toBe('failed');
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toEqual(energyBefore);
    expect(w.store.commits.slice(commits).flat().filter((x) => !x.path.startsWith('readingOperationKeys/'))).toEqual([]);
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
  });

  it('decision cannot be read → operation left waiting (not failed); a replay reconciles to the reserved decision and the reading runs once', async () => {
    const w = realWorld({ energy: 13, loseReserveResponse: { remaining: 1 } });
    w.store.failPlainReadsOf = 'spendDecisions/';
    await expect(w.createV3(41)).rejects.toMatchObject({ code: 'unavailable' });
    w.store.failPlainReadsOf = null;
    const operationId = [...w.store.docs.keys()].find((p) => p.startsWith('readingOperations/'))!.split('/')[1]!;
    expect(w.op(operationId)).toMatchObject({ status: 'waiting' });
    expect(w.decision(operationId)).toMatchObject({ state: 'reserved' });
    const replay = await w.createV3(41);
    expect(replay).toMatchObject({ operationId, status: 'waiting' });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 10, reserved: 3 });
    expect(await w.runWorker(operationId)).toBe('completed');
    expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
    expect(w.decision(operationId)).toMatchObject({ state: 'committed' });
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 10, reserved: 0 });
  });

  it('no decision was written (reserve threw before commit) → failed only, as before', async () => {
    const w = realWorld({ energy: 13 });
    const throwing = coffeeSpendReserveFromUserPort({
      reserve: async () => { throw new Error('store_down_before_commit'); },
    }, w.binding);
    const service = new ReadingOperationService(
      new FirestoreReadingOperationRepository(w.store), w.clock,
      provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 }), undefined, undefined, throwing,
    );
    await expect(service.create({
      ownerUserId: B_OWNER, readingType: 'coffee', sourceRequestId: 'v3-src-0042',
      coffeeIntention: V3_INTENTION, coffeeInputContract: 'trusted_intention_v1', coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
    })).rejects.toMatchObject({ code: 'unavailable' });
    const operationId = [...w.store.docs.keys()].find((p) => p.startsWith('readingOperations/'))!.split('/')[1]!;
    expect(w.op(operationId)).toMatchObject({ status: 'failed' });
    expect(w.decision(operationId)).toBeUndefined();
    expect(w.store.docs.get(`energyBalances/${balanceId(B_OWNER)}`)).toMatchObject({ available: 13, reserved: 0 });
  });
});
