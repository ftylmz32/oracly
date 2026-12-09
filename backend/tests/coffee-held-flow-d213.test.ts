/**
 * D-213 — KOL B (reading-flow side): unknown provider outcome → HOLD, late
 * success / E-07 fence closure, ledger hold barrier, controlled refund writer.
 *
 * LOCAL ONLY: strict in-memory store (a read after a write in one transaction
 * throws like the SDK), FAKE provider (no AI call), no route / scheduler /
 * worker enabled. Real parts: spend orchestrator (reserve + reading-flow
 * settle), processor gate, fortune credit ledger, operation transition port,
 * result repository, processor.
 *
 * Sections 1–5 (pre-contract round, `standIn: true`): the hold is a TEST
 * stand-in with the S1 semantics (one transaction; reading commerce → null;
 * fault injection) and the controlled refund is a stand-in transaction.
 * Section 6 (REAL): the binding uses example 1's real
 * `holdUnknownPaidReading` + `readDecisionState`, the real provider-stage
 * repository and the real operator port (`controlledRefundHeld`).
 * `consume` / `refund` always go through the real `bindPaidReadingSettlement`.
 */
import { describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId, findAccountDeletedError } from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import { FortunePackAdapter, ReadingCommerceAdapter } from '../src/energy/orchestrator/adapters/index.js';
import { issueHeldOperatorAuthority } from '../src/energy/orchestrator/held-reconcile-worker.js';
import { readDecisionState, SPEND_HELD_REVIEWS } from '../src/energy/orchestrator/held-support.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createHeldOperatorPort,
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { readSpendDecisionForProcessing } from '../src/energy/orchestrator/spend-processor-gate.js';
import type { ServerClock } from '../src/reading/clock.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { createOperationTransitionPort, FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { bindPaidReadingSettlement, holdUnknownPaidReading } from '../src/reading/paid-reading-settlement.js';
import { FirestoreProviderStageRepository } from '../src/reading/provider-stage-repository.js';
import { ReadingFencedError, writeReadingFenceInTx } from '../src/reading/reading-credit-fence.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';
import {
  CoffeeSpendHeldError,
  coffeeSpendReserveFromUserPort,
  createCoffeeSpendBinding,
  ReadingFlow,
} from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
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

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
type StrictWrite = { op: 'set' | 'update' | 'delete'; path: string; data?: Record<string, unknown> };

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Record<string, unknown>>();
  readonly commits: StrictWrite[][] = [];
  readAfterWrite = 0;
  private queue: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return {
          path,
          get: async () => {
            const data = this.docs.get(path);
            return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
          },
        };
      },
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const writes: StrictWrite[] = [];
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: (ref) => {
        if (writes.length > 0) {
          this.readAfterWrite += 1;
          throw new Error(SDK_READ_AFTER_WRITE);
        }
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
    return result;
  }
}

const OWNER = 'sub:d213-held-flow-owner';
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
  const sourceRef = 'synthetic\0d213-flow-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  store.docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey: OWNER, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
  });
  store.docs.set(`energyBalances/${balanceId(OWNER)}`, {
    schemaVersion: 1, identityKey: OWNER, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

function seedCommerce(store: StrictStore, units: number) {
  const rid = readingDocId(OWNER);
  store.docs.set(`readingEntitlementBalances/${rid}`, { coffee: units, palm: 0, coffeePurchases: 1, palmPurchases: 0 });
  store.docs.set(`readingEntitlementLots/${rid}`, {
    items: [{ purchaseId: 'synthetic-d213-flow-purchase', feature: 'coffee', remaining: units, units, refunded: false }],
  });
}

type WorldOptions = {
  energy?: number;
  commerce?: number;
  credits?: 1 | 3;
  heldPort?: boolean;
  binding?: boolean;
  /** Pre-contract S1 stand-in hold instead of the real `holdUnknownPaidReading`. */
  standIn?: boolean;
};

async function world(opts: WorldOptions = {}) {
  const store = new StrictStore();
  const clock = new FixedClock(Date.parse('2026-12-10T09:00:00.000Z'));
  if (opts.energy) seedEnergy(store, opts.energy);
  if (opts.commerce) seedCommerce(store, opts.commerce);
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  if (opts.credits) await ledger.grant({ ownerUserId: OWNER, units: opts.credits, grantKey: 'd213-g1' });
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d213-flow', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [new FortunePackAdapter(ledger), new ReadingCommerceAdapter(store), deepStandIn],
    readingFlowSettlement: true,
  };
  const userPort = createSpendOrchestrator(store, clock, deps);
  const repository = new FirestoreReadingOperationRepository(store);
  const transition = createOperationTransitionPort(repository);
  const realSettle = bindPaidReadingSettlement(store, clock, ledger, createSpendReadingFlowSettle(store, clock, deps), transition);
  const controls = { faultAfterReads: false, faultAfterWrites: false };
  const calls = { hold: 0, realSettle: 0 };
  const flowSettle = createSpendReadingFlowSettle(store, clock, deps);
  const settle = async (input: Parameters<typeof realSettle>[0]) => {
    calls.realSettle += 1;
    return realSettle(input);
  };

  // ---- S1 STAND-IN hold (kept from the pre-contract round): one transaction,
  // all reads before any write; reading commerce → null; fault injection.
  const standInHold = async (input: { ownerUserId: string; operationId: string }) => {
    calls.hold += 1;
    return store.runTransaction(async (tx) => {
      const nowMs = clock.now().getTime();
      const decisionId = decisionIdFor(input.ownerUserId, input.operationId);
      const decisionRef = store.collection('spendDecisions').doc(decisionId);
      const subject = { ownerUserId: input.ownerUserId, operationId: input.operationId };
      const unchanged = (r: ReadingOperationRecord) => r;
      const ledgerPart = await ledger.prepareSettleOperationWithin(tx, subject, unchanged, 'hold', nowMs);
      const opPart = ledgerPart.next ? null : await transition.prepareTransitionWithin(tx, subject, unchanged, nowMs);
      const decision = (await tx.get(decisionRef)).data();
      if (!decision || decision.state !== 'reserved') throw new Error('decision_not_reserved');
      if (decision.adapterId === 'reading_commerce') return null; // S1: no hold for reading commerce
      if (controls.faultAfterReads) throw new Error('fault_after_reads');
      if (ledgerPart.next) ledgerPart.apply();
      else opPart!.apply();
      tx.set(decisionRef, { ...decision, state: 'held_unknown', heldAtMs: nowMs });
      tx.set(store.collection('spendHeldReviews').doc(decisionId), { schemaVersion: 1, decisionId, heldAtMs: nowMs, status: 'open' });
      if (controls.faultAfterWrites) throw new Error('fault_after_writes');
      return 'held' as const;
    });
  };
  const standInDecisionState = async (s: FirestoreLike, subject: { identityKey: string; operationId: string }) => {
    const snap = await s.collection('spendDecisions').doc(decisionIdFor(subject.identityKey, subject.operationId)).get();
    return snap.exists ? (snap.data()?.state as string | undefined) ?? null : null;
  };
  // ---- REAL contract (example 1): holdUnknownPaidReading + readDecisionState.
  const realHold = async (input: { ownerUserId: string; operationId: string }) => {
    calls.hold += 1;
    return holdUnknownPaidReading(store, clock, ledger, flowSettle, input);
  };
  const binding = createCoffeeSpendBinding({
    store, readDecision: readSpendDecisionForProcessing, settle,
    ...(opts.heldPort === false
      ? {}
      : opts.standIn
        ? { readDecisionState: standInDecisionState, holdUnknown: standInHold }
        : { readDecisionState, holdUnknown: realHold }),
  });
  const stages = new FirestoreProviderStageRepository(store, clock);
  const operator = createHeldOperatorPort(store, clock, { ...deps, operationTransition: transition });
  const policy = provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });
  const operations = new ReadingOperationService(
    repository, clock, policy, undefined, undefined, coffeeSpendReserveFromUserPort(userPort, binding),
  );
  const legacyOperations = new ReadingOperationService(repository, clock, policy);
  const gems = new GemLedger(store, clock, provisionalGemCostPolicy({ coffee: 10 }));
  const flow = new ReadingFlow(store, clock, opts.binding === false ? legacyOperations : operations, gems, null, ledger);
  if (opts.binding !== false) flow.setCoffeeSpendBinding(binding);
  const results = new ReadingResultRepository(store);
  const ai = {
    handle: vi.fn(async () => ({ overall: 'legacy' })),
    coffeeV3: vi.fn(async (): Promise<Record<string, unknown>> => ({ overall: 'kahve falı' })),
  };
  const stagedImages = {
    hasAnyCoffeeV2Slot: async () => false,
    retrieveCoffeeV3ForProcessing: async () => V3_IMAGES,
    deleteCoffeeV3Slots: vi.fn(async () => undefined),
  };
  const unknownStages = {
    claimAttempt: vi.fn(async () => ({ state: 'provider_outcome_unknown', attemptId: 'attempt-1' })),
    markCompleted: vi.fn(), markPersisted: vi.fn(), markRejected: vi.fn(),
  };
  const processorWith = (providerStages?: unknown) => new ReadingProcessor(
    repository, flow, {} as never, stagedImages as never, results, ai, clock, undefined, false, providerStages as never,
  );
  const createV3 = (n: number, service = operations) => service.create({
    ownerUserId: OWNER, readingType: 'coffee', sourceRequestId: `d213-src-${n.toString().padStart(4, '0')}`,
    coffeeIntention: V3_INTENTION, coffeeInputContract: 'trusted_intention_v1',
    coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
  const decision = (operationId: string) => store.docs.get(`spendDecisions/${decisionIdFor(OWNER, operationId)}`);
  const op = (operationId: string) => store.docs.get(`readingOperations/${operationId}`);
  const creditOf = (operationId: string) => {
    for (const [path, data] of store.docs) {
      if (path.startsWith('readingCredits/') && data.operationId === operationId) return data;
    }
    return undefined;
  };
  const snapshot = () => JSON.stringify([...store.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const run = async (operationId: string, providerStages?: unknown) => {
    clock.advance(60_000);
    return processorWith(providerStages).process(operationId);
  };
  const resultRecord = (operationId: string) => ({
    schemaVersion: 1 as const, operationId, ownerUserId: OWNER, readingType: 'coffee' as const,
    resultId: `coffee_${operationId}`, data: { overall: 'geç sonuç' }, persistedAtMs: clock.now().getTime(),
    notificationSentAtMs: null,
  });
  return {
    store, clock, ledger, userPort, binding, operations, legacyOperations, flow, results, ai, unknownStages,
    controls, calls, createV3, decision, op, creditOf, snapshot, run, resultRecord, realSettle, stages, operator,
    processorWith,
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** Puts a reserved V3 operation into the held state through the processor (unknown outcome). */
async function held(w: World, n: number) {
  const created = await w.createV3(n);
  expect(await w.run(created.operationId, w.unknownStages)).toBe('failed'); // paid_held → terminal delivery
  return created.operationId;
}

/** Bind id stored on the operation link of the fortune credit ('' when none). */
const bindOf = (w: World, operationId: string) =>
  (w.store.docs.get(`readingCreditByOperation/${operationId}`)?.bindId as string | undefined) ?? '';

/** Controlled refund STAND-IN (example 1): fence (+ fortune credit return) + decision released, ONE transaction. */
async function controlledRefund(w: World, operationId: string, fortune: boolean) {
  return w.store.runTransaction(async (tx) => {
    const now = w.clock.now().getTime();
    const refund = fortune
      ? await w.ledger.prepareControlledRefundWithin(tx, { ownerUserId: OWNER, operationId, bindId: bindOf(w, operationId), now })
      : null;
    const ref = w.store.collection('spendDecisions').doc(decisionIdFor(OWNER, operationId));
    const d = (await tx.get(ref)).data();
    if (!d || d.state !== 'held_unknown') throw new Error('decision_not_held');
    if (refund) refund.apply();
    else writeReadingFenceInTx(tx, w.store, { ownerUserId: OWNER, operationId, reason: 'controlled_refund', atMs: now });
    tx.set(ref, { ...d, state: 'released' });
    return refund?.disposition ?? 'refunded';
  });
}

// ================================================================ 1. unknown outcome → hold

describe('D-213 — unknown provider outcome → HOLD in ONE transaction', () => {
  it('energy: op stays processing + decision held_unknown + review record in ONE commit; no provider call; energy stays reserved', async () => {
    const w = await world({ energy: 13, standIn: true });
    const created = await w.createV3(1);
    const before = w.store.commits.length;
    expect(await w.run(created.operationId, w.unknownStages)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.calls.hold).toBe(1);
    expect(w.op(created.operationId)).toMatchObject({ status: 'processing' });
    expect(w.decision(created.operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: w.clock.ms });
    expect(w.store.docs.get(`energyBalances/${balanceId(OWNER)}`)).toMatchObject({ available: 10, reserved: 3 });
    const holdCommits = w.store.commits.slice(before).filter((c) => c.some((x) => x.path.startsWith('spendDecisions/')));
    expect(holdCommits).toHaveLength(1);
    const paths = holdCommits[0]!.map((x) => x.path.split('/')[0]);
    expect(paths).toEqual(['readingOperations', 'spendDecisions', 'spendHeldReviews']);
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('fortune pack: credit held_unknown (+heldAtMs) + op + decision + review in ONE commit; the legacy credit-only hold is NOT used', async () => {
    const w = await world({ credits: 3, energy: 13, standIn: true });
    const created = await w.createV3(2);
    expect(w.decision(created.operationId)).toMatchObject({ adapterId: 'fortune_pack', state: 'reserved' });
    const before = w.store.commits.length;
    expect(await w.run(created.operationId, w.unknownStages)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.creditOf(created.operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: w.clock.ms });
    expect(w.decision(created.operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.op(created.operationId)).toMatchObject({ status: 'processing' });
    const creditCommits = w.store.commits.slice(before).filter((c) => c.some((x) => x.path.startsWith('readingCredits/')));
    expect(creditCommits).toHaveLength(1); // only the settlement commit touches the credit
    expect(creditCommits[0]!.some((x) => x.path.startsWith('spendDecisions/'))).toBe(true);
    expect(creditCommits[0]!.some((x) => x.path.startsWith('spendHeldReviews/'))).toBe(true);
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('fault injection (after reads / after writes) → nothing written, retryable; the retry holds once', async () => {
    for (const fault of ['faultAfterReads', 'faultAfterWrites'] as const) {
      const w = await world({ credits: 3, standIn: true });
      const created = await w.createV3(3);
      w.clock.advance(60_000);
      await w.flow.claim(OWNER, created.operationId);
      const before = w.snapshot();
      w.controls[fault] = true;
      await expect(w.flow.failFinal({
        ownerUserId: OWNER, operationId: created.operationId, failureCode: 'unavailable', creditOutcome: 'unknown',
      })).rejects.toThrow(fault === 'faultAfterReads' ? 'fault_after_reads' : 'fault_after_writes');
      expect(w.snapshot()).toBe(before);
      w.controls[fault] = false;
      await w.flow.failFinal({ ownerUserId: OWNER, operationId: created.operationId, failureCode: 'unavailable', creditOutcome: 'unknown' });
      expect(w.decision(created.operationId)).toMatchObject({ state: 'held_unknown' });
      expect(w.creditOf(created.operationId)).toMatchObject({ state: 'held_unknown' });
    }
  });

  it('reading commerce decision: NO hold — nothing written, op processing, decision reserved, commerce balance unchanged', async () => {
    const w = await world({ commerce: 2, energy: 13, standIn: true });
    const created = await w.createV3(4);
    expect(w.decision(created.operationId)).toMatchObject({ adapterId: 'reading_commerce', state: 'reserved' });
    w.clock.advance(60_000);
    await w.flow.claim(OWNER, created.operationId);
    const before = w.snapshot();
    const out = await w.flow.failFinal({
      ownerUserId: OWNER, operationId: created.operationId, failureCode: 'unavailable', creditOutcome: 'unknown',
    });
    expect(out.status).toBe('processing');
    expect(w.calls.hold).toBe(1);
    expect(w.snapshot()).toBe(before);
    expect(w.store.docs.get(`readingEntitlementBalances/${readingDocId(OWNER)}`)).toMatchObject({ coffee: 1 });
  });

  it('with the CURRENT real settlement (no S1 hold yet) the hold fails closed: nothing written, retryable', async () => {
    const w = await world({ energy: 13, standIn: true });
    const created = await w.createV3(5);
    w.clock.advance(60_000);
    await w.flow.claim(OWNER, created.operationId);
    const before = w.snapshot();
    await expect(w.realSettle({
      ownerUserId: OWNER, operationId: created.operationId, apply: (r) => r, disposition: 'hold' as never,
    })).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(before);
  });
});

// ================================================================ 2. processor gate / redelivery

describe('D-213 — held decision: processor gate refuses, redelivery is a no-op, client cannot fail it', () => {
  it('gate answers refuse; redelivery → noop, no claim, no provider call, no write; client /fail and /claim → conflict', async () => {
    const w = await world({ energy: 13, standIn: true });
    const operationId = await held(w, 10);
    expect(await w.binding.decisionForProcessing({ identityKey: OWNER, operationId })).toBe('refuse');
    expect(await w.flow.coffeeSpendHoldState(OWNER, operationId)).toBe('held');
    const commits = w.store.commits.length;
    expect(await w.run(operationId)).toBe('noop');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.store.commits.length).toBe(commits);
    await expect(w.flow.failFromClient({ ownerUserId: OWNER, operationId })).rejects.toMatchObject({ code: 'conflict' });
    await expect(w.flow.claimFromClient(OWNER, operationId)).rejects.toMatchObject({ code: 'conflict' });
    // A refused-spend failure (defence in depth) writes nothing for a held decision.
    const out = await w.flow.failFinal({ ownerUserId: OWNER, operationId, failureCode: 'unavailable', spendRefused: true });
    expect(out.status).toBe('processing');
    expect(w.store.commits.length).toBe(commits);
    expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown' });
  });
});

// ================================================================ 3. late success

describe('D-213 — late provider success', () => {
  for (const [label, opts] of [['energy', { energy: 13 }], ['fortune', { credits: 3 as const }]] as const) {
    it(`${label}: held (no fence) → result persisted, op NOT ready, decision NOT committed, provider called once, redelivery no-op`, async () => {
      const w = await world({ ...opts, standIn: true });
      const created = await w.createV3(20);
      // A parallel delivery holds the operation while this one is in the provider call.
      w.ai.coffeeV3.mockImplementationOnce(async () => {
        await w.flow.failFinal({ ownerUserId: OWNER, operationId: created.operationId, failureCode: 'unavailable', creditOutcome: 'unknown' });
        return { overall: 'geç gelen kahve falı' };
      });
      expect(await w.run(created.operationId)).toBe('failed'); // paid_held
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.store.docs.get(`readingOperationResults/${created.operationId}`)).toMatchObject({ resultId: `coffee_${created.operationId}` });
      expect(w.op(created.operationId)).toMatchObject({ status: 'processing', resultId: null });
      expect(w.decision(created.operationId)).toMatchObject({ state: 'held_unknown' });
      if (label === 'fortune') expect(w.creditOf(created.operationId)).toMatchObject({ state: 'held_unknown' });
      await expect(w.flow.complete({ ownerUserId: OWNER, operationId: created.operationId, resultId: `coffee_${created.operationId}` }))
        .rejects.toBeInstanceOf(CoffeeSpendHeldError);
      expect(await w.run(created.operationId)).toBe('noop');
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.store.readAfterWrite).toBe(0);
    });

    it(`${label}: after the controlled refund (fence) a late success is never published, made ready or consumed`, async () => {
      const w = await world({ ...opts, standIn: true });
      const operationId = await held(w, 21);
      expect(await controlledRefund(w, operationId, label === 'fortune')).toBe('refunded');
      expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({
        schemaVersion: 1, ownerUserId: OWNER, operationId, reason: 'controlled_refund',
      });
      const before = w.snapshot();
      await expect(w.results.persistOnce(w.resultRecord(operationId))).rejects.toBeInstanceOf(ReadingFencedError);
      await expect(w.flow.complete({ ownerUserId: OWNER, operationId, resultId: `coffee_${operationId}` }))
        .rejects.toBeInstanceOf(ReadingFencedError);
      expect(await w.flow.coffeeSpendHoldState(OWNER, operationId)).toBe('closed');
      expect(await w.run(operationId)).toBe('noop');
      expect(w.snapshot()).toBe(before);
      expect(w.store.docs.get(`readingOperationResults/${operationId}`)).toBeUndefined();
      expect(w.ai.coffeeV3).not.toHaveBeenCalled();
      if (label === 'fortune') {
        expect(await w.ledger.resultVisibility(operationId)).toBe('hidden');
        expect(w.creditOf(operationId)).toBeUndefined(); // returned to the pool (operation binding removed)
      }
    });
  }

  it('controlled refund ↔ persistOnce concurrently: exactly one wins (fortune)', async () => {
    for (const order of ['refund_first', 'persist_first'] as const) {
      const w = await world({ credits: 3, standIn: true });
      const operationId = await held(w, 22);
      const refund = () => controlledRefund(w, operationId, true);
      const persist = () => w.results.persistOnce(w.resultRecord(operationId));
      const [a, b] = await Promise.allSettled(order === 'refund_first' ? [refund(), persist()] : [persist(), refund()]);
      const outcomes = [a.status, b.status];
      expect(outcomes.filter((s) => s === 'fulfilled')).toHaveLength(1);
      const fenced = w.store.docs.has(`readingCreditFences/${operationId}`);
      const stored = w.store.docs.has(`readingOperationResults/${operationId}`);
      expect(fenced !== stored).toBe(true);
      expect(fenced).toBe(order === 'refund_first');
      if (stored) expect(w.creditOf(operationId)).toMatchObject({ state: 'held_unknown' });
    }
  });

  it('controlled refund ↔ complete concurrently: the operation is never ready and the credit never consumed', async () => {
    for (const order of ['refund_first', 'complete_first'] as const) {
      const w = await world({ credits: 3, standIn: true });
      const operationId = await held(w, 23);
      const complete = () => w.flow.complete({ ownerUserId: OWNER, operationId, resultId: `coffee_${operationId}` });
      const refund = () => controlledRefund(w, operationId, true);
      const settled = await Promise.allSettled(order === 'refund_first' ? [refund(), complete()] : [complete(), refund()]);
      const completeResult = order === 'refund_first' ? settled[1] : settled[0];
      expect(completeResult.status).toBe('rejected');
      expect(w.op(operationId)).toMatchObject({ status: 'processing' });
      expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(true);
      expect(w.decision(operationId)).toMatchObject({ state: 'released' });
    }
  });
});

// ================================================================ 4. flag off / D-211 binding unchanged

describe('D-213 — flag off and D-211 binding unchanged', () => {
  it('D-211 binding (no held port): unknown outcome writes nothing, decision stays reserved, hold never sent', async () => {
    const w = await world({ energy: 13, heldPort: false });
    const created = await w.createV3(30);
    w.clock.advance(60_000);
    await w.flow.claim(OWNER, created.operationId);
    const before = w.snapshot();
    expect(await w.flow.coffeeSpendHoldState(OWNER, created.operationId)).toBeNull();
    const out = await w.flow.failFinal({ ownerUserId: OWNER, operationId: created.operationId, failureCode: 'unavailable', creditOutcome: 'unknown' });
    expect(out.status).toBe('processing');
    expect(w.calls.hold).toBe(0);
    expect(w.snapshot()).toBe(before);
  });

  it('a legacy operation (no decision) writes the same documents with the held port as with no binding (flag off)', async () => {
    const on = await world({ energy: 13 });
    const off = await world({ energy: 13, binding: false });
    expect(off.flow.coffeeSpendGate()).toBeNull();
    const a = await on.createV3(31, on.legacyOperations);
    const b = await off.createV3(31, off.legacyOperations);
    const onBefore = on.store.commits.length;
    const offBefore = off.store.commits.length;
    expect(await on.run(a.operationId)).toBe('completed');
    expect(await off.run(b.operationId)).toBe('completed');
    const norm = (commits: StrictWrite[][], id: string) =>
      commits.map((c) => c.map((x) => `${x.op}:${x.path.split(id).join('<op>')}`));
    expect(norm(on.store.commits.slice(onBefore), a.operationId)).toEqual(norm(off.store.commits.slice(offBefore), b.operationId));
    expect(on.calls.hold + on.calls.realSettle).toBe(0);
  });
});

// ================================================================ 5. ledger hold barrier + controlled refund writer

describe('D-213 — ledger: holdUnknown barrier (K11) and controlled refund writer', () => {
  it('holdUnknown: deletion barrier refuses (nothing written); writes heldAtMs; refused for a spend-decision credit', async () => {
    const w = await world({ credits: 3, standIn: true });
    const created = await w.createV3(40);
    // Credit bound through a spend decision → holdUnknown refused, nothing written.
    const before = w.snapshot();
    await expect(w.ledger.holdUnknown({ ownerUserId: OWNER, operationId: created.operationId })).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(before);
    // D-214: the decision document deleted but the bind still the spend bind → still refused.
    w.store.docs.delete(`spendDecisions/${decisionIdFor(OWNER, created.operationId)}`);
    const deleted = w.snapshot();
    await expect(w.ledger.holdUnknown({ ownerUserId: OWNER, operationId: created.operationId })).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(deleted);
    // Legacy-shaped binding (independent bind on link and credit): barrier first, then heldAtMs.
    const legacyBind = 'a'.repeat(64);
    const linkPath = `readingCreditByOperation/${created.operationId}`;
    w.store.docs.set(linkPath, { ...w.store.docs.get(linkPath)!, bindId: legacyBind });
    const creditPath = [...w.store.docs.keys()].find((p) => p.startsWith('readingCredits/') &&
      w.store.docs.get(p)!.operationId === created.operationId)!;
    w.store.docs.set(creditPath, { ...w.store.docs.get(creditPath)!, bindId: legacyBind });
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });
    const barred = w.snapshot();
    await expect(w.ledger.holdUnknown({ ownerUserId: OWNER, operationId: created.operationId })).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(barred);
    w.store.docs.delete(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`);
    await w.ledger.holdUnknown({ ownerUserId: OWNER, operationId: created.operationId });
    expect(w.creditOf(created.operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: w.clock.ms });
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('prepareControlledRefundWithin: only held_unknown; fence + recovery + audit; second call refused; account deletion refused', async () => {
    const w = await world({ credits: 3, standIn: true });
    const reservedOp = (await w.createV3(41)).operationId;
    const now = w.clock.ms;
    const reservedBefore = w.snapshot();
    await expect(w.store.runTransaction((tx) =>
      w.ledger.prepareControlledRefundWithin(tx, {
        ownerUserId: OWNER, operationId: reservedOp, bindId: bindOf(w, reservedOp), now,
      }))).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(reservedBefore);

    const operationId = await held(w, 42);
    const bindId = bindOf(w, operationId);
    expect(bindId).toMatch(/^[a-f0-9]{64}$/);
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });
    const barred = w.snapshot();
    await expect(controlledRefund(w, operationId, true)).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(barred);
    w.store.docs.delete(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`);

    const commit = w.store.commits.length;
    expect(await controlledRefund(w, operationId, true)).toBe('refunded');
    const paths = w.store.commits[commit]!.map((x) => x.path.split('/')[0]);
    expect(paths.slice(0, 4)).toEqual(['readingCreditFences', 'readingCredits', 'readingCreditPools', 'readingCreditBinds']);
    expect(paths).toContain('readingCreditEvents');
    expect(paths).toContain('readingCreditRecoveries');
    expect(w.store.commits[commit]!.find((x) => x.path.startsWith('readingCreditEvents/'))!.data).toMatchObject({ action: 'controlled_refund' });
    expect(w.store.docs.get(`readingCreditRecoveries/${operationId}`)).toMatchObject({ disposition: 'refunded' });
    const after = w.snapshot();
    await expect(w.store.runTransaction((tx) =>
      w.ledger.prepareControlledRefundWithin(tx, { ownerUserId: OWNER, operationId, bindId, now }))).rejects.toBeTruthy();
    expect(w.snapshot()).toBe(after);
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('Security B-5: bindId is mandatory — missing / empty / malformed / foreign bind → refused, nothing written', async () => {
    const w = await world({ credits: 3, standIn: true });
    const operationId = await held(w, 46);
    const bindId = bindOf(w, operationId);
    const now = w.clock.ms;
    const before = w.snapshot();
    const commits = w.store.commits.length;
    const attempts: Array<Record<string, unknown>> = [
      { ownerUserId: OWNER, operationId, now },
      { ownerUserId: OWNER, operationId, bindId: undefined, now },
      { ownerUserId: OWNER, operationId, bindId: '', now },
      { ownerUserId: OWNER, operationId, bindId: 'not-a-bind', now },
      { ownerUserId: OWNER, operationId, bindId: 'f'.repeat(64), now },
      { ownerUserId: OWNER, operationId, bindId: bindId.toUpperCase(), now },
    ];
    for (const input of attempts) {
      let applied = false;
      await expect(w.store.runTransaction(async (tx) => {
        const prepared = await w.ledger.prepareControlledRefundWithin(tx, input as never);
        prepared.apply();
        applied = true;
      })).rejects.toThrow('reading_credit_unavailable');
      expect(applied).toBe(false);
    }
    expect(w.snapshot()).toBe(before);
    // Refused transactions commit nothing (empty write lists only).
    expect(w.store.commits.slice(commits).flat()).toEqual([]);
    expect(w.creditOf(operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
    // The decision's own bind still works.
    expect(await controlledRefund(w, operationId, true)).toBe('refunded');
  });

  it('pendingRevocation: the controlled refund revokes the credit (never back in the pool)', async () => {
    const w = await world({ credits: 3, standIn: true });
    const operationId = await held(w, 43);
    const [path, credit] = [...w.store.docs.entries()].find(([p, d]) => p.startsWith('readingCredits/') && d.operationId === operationId)!;
    w.store.docs.set(path, { ...credit, pendingRevocation: true });
    expect(await controlledRefund(w, operationId, true)).toBe('revoked');
    expect(w.store.docs.get(path)).toMatchObject({ state: 'revoked', pendingRevocation: false });
    expect(w.store.docs.get(`readingCreditRecoveries/${operationId}`)).toMatchObject({ disposition: 'revoked' });
  });

  it('E-07 reconcile ↔ controlled refund order: whichever runs second changes nothing', async () => {
    // Controlled refund first → reconcile reports refunded, no write.
    const w1 = await world({ credits: 3, standIn: true });
    const op1 = await held(w1, 44);
    await controlledRefund(w1, op1, true);
    const s1 = w1.snapshot();
    expect(await w1.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: op1 })).toMatchObject({ disposition: 'refunded', changed: false });
    expect(w1.snapshot()).toBe(s1);
    // D-213 P1-1 (PO §2): E-07 reconcile first, even long after the due time →
    // a spend-decision credit is NOT refunded (nothing written); the controlled
    // refund remains the only refund and then applies once.
    const w2 = await world({ credits: 3, standIn: true });
    const op2 = await held(w2, 45);
    w2.clock.advance(24 * 3_600_000);
    const s2 = w2.snapshot();
    expect(await w2.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: op2 })).toMatchObject({
      disposition: 'still_unknown', changed: false,
    });
    expect(w2.snapshot()).toBe(s2);
    expect(await controlledRefund(w2, op2, true)).toBe('refunded');
    const s3 = w2.snapshot();
    expect(await w2.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: op2 })).toMatchObject({ disposition: 'refunded', changed: false });
    expect(w2.snapshot()).toBe(s3);
  });
});

// ================================================================ 6. REAL contract end to end (example 1)
//
// Binding = real `holdUnknownPaidReading` + real `readDecisionState`; real
// provider-stage repository; real operator port (controlled refund). No stand-in.

const STAGE = (operationId: string) => `readingProviderStages/${operationId}`;
const REASON = 'synthetic: provider log has no outcome after the evidence window';
const REASON_CODE = 'provider_outcome_unresolved';
const EVIDENCE_WINDOW_MS = 120 * 3_600_000;

/** A reserved V3 operation whose earlier delivery crashed during the provider call (stage in_flight). */
async function crashedInFlight(w: World, n: number) {
  const created = await w.createV3(n);
  w.store.docs.set(STAGE(created.operationId), {
    operationId: created.operationId, ownerUserId: OWNER, state: 'in_flight',
    attemptId: `${created.operationId}:provider:1`, attemptCount: 1, startedAtMs: w.clock.ms, updatedAtMs: w.clock.ms,
  });
  return created.operationId;
}

/** Real hold through the worker: the redelivery turns in_flight into provider_outcome_unknown and holds. */
async function realHeld(w: World, n: number) {
  const operationId = await crashedInFlight(w, n);
  expect(await w.run(operationId, w.stages)).toBe('failed'); // paid_held → terminal delivery
  expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown' });
  return operationId;
}

const commitsWith = (w: World, from: number, prefix: string) =>
  w.store.commits.slice(from).filter((c) => c.some((x) => x.path.startsWith(prefix)));

describe('D-213 REAL — unknown outcome → holdUnknownPaidReading (one commit), op unchanged', () => {
  it('energy: decision held_unknown + hold event + review in ONE commit; operation NOT written; energy stays reserved; no provider call', async () => {
    const w = await world({ energy: 13 });
    const operationId = await crashedInFlight(w, 100);
    const before = w.store.commits.length;
    expect(await w.run(operationId, w.stages)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(w.calls.hold).toBe(1);
    const holds = commitsWith(w, before, 'spendDecisions/');
    expect(holds).toHaveLength(1);
    const prefixes = holds[0]!.map((x) => x.path.split('/')[0]);
    expect(prefixes).toContain('spendDecisions');
    expect(prefixes).toContain('spendEvents');
    expect(prefixes).toContain(SPEND_HELD_REVIEWS);
    expect(prefixes).not.toContain('readingOperations');
    expect(w.op(operationId)).toMatchObject({ status: 'processing', resultId: null });
    expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: w.clock.ms });
    expect(w.store.docs.get(`energyBalances/${balanceId(OWNER)}`)).toMatchObject({ available: 10, reserved: 3 });
    expect(w.store.docs.get(STAGE(operationId))).toMatchObject({ state: 'provider_outcome_unknown' });
    expect(await readDecisionState(w.store, { identityKey: OWNER, operationId })).toBe('held_unknown');
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('fortune: credit held_unknown (+heldAtMs) + decision + review in ONE commit; operation status unchanged; legacy credit-only hold not used', async () => {
    const w = await world({ credits: 3, energy: 13 });
    const operationId = await crashedInFlight(w, 101);
    expect(w.decision(operationId)).toMatchObject({ adapterId: 'fortune_pack', state: 'reserved' });
    const before = w.store.commits.length;
    expect(await w.run(operationId, w.stages)).toBe('failed');
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    const creditCommits = commitsWith(w, before, 'readingCredits/');
    expect(creditCommits).toHaveLength(1);
    const prefixes = creditCommits[0]!.map((x) => x.path.split('/')[0]);
    expect(prefixes).toContain('spendDecisions');
    expect(prefixes).toContain(SPEND_HELD_REVIEWS);
    expect(w.creditOf(operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: w.clock.ms });
    expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.op(operationId)).toMatchObject({ status: 'processing', resultId: null });
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('reading commerce: hold → null, nothing written (decision reserved, entitlement unchanged), no provider call', async () => {
    const w = await world({ commerce: 2, energy: 13 });
    const operationId = await crashedInFlight(w, 102);
    expect(w.decision(operationId)).toMatchObject({ adapterId: 'reading_commerce', state: 'reserved' });
    const before = w.store.commits.length;
    expect(await w.run(operationId, w.stages)).toBe('failed');
    expect(w.calls.hold).toBe(1);
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    expect(commitsWith(w, before, 'spendDecisions/')).toHaveLength(0);
    expect(commitsWith(w, before, 'readingEntitlement')).toHaveLength(0);
    expect(commitsWith(w, before, SPEND_HELD_REVIEWS)).toHaveLength(0);
    expect(w.decision(operationId)).toMatchObject({ state: 'reserved' });
    expect(w.store.docs.get(`readingEntitlementBalances/${readingDocId(OWNER)}`)).toMatchObject({ coffee: 1 });
    expect(w.op(operationId)).toMatchObject({ status: 'processing' });
  });

  it('invalid_state (a result was already persisted) → nothing written, decision reserved; account deletion → thrown, nothing written', async () => {
    const w = await world({ energy: 13 });
    const operationId = await crashedInFlight(w, 103);
    w.clock.advance(60_000);
    await w.flow.claim(OWNER, operationId);
    w.store.docs.set(STAGE(operationId), { ...w.store.docs.get(STAGE(operationId))!, state: 'provider_outcome_unknown' });
    await w.results.persistOnce(w.resultRecord(operationId));
    const before = w.snapshot();
    const out = await w.flow.failFinal({ ownerUserId: OWNER, operationId, failureCode: 'unavailable', creditOutcome: 'unknown' });
    expect(out.status).toBe('processing');
    expect(w.snapshot()).toBe(before);
    expect(w.decision(operationId)).toMatchObject({ state: 'reserved' });

    const w2 = await world({ credits: 3 });
    const op2 = await crashedInFlight(w2, 104);
    w2.clock.advance(60_000);
    await w2.flow.claim(OWNER, op2);
    w2.store.docs.set(STAGE(op2), { ...w2.store.docs.get(STAGE(op2))!, state: 'provider_outcome_unknown' });
    w2.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(OWNER)}`, { status: 'deleting' });
    const before2 = w2.snapshot();
    let thrown: unknown = null;
    try {
      await w2.flow.failFinal({ ownerUserId: OWNER, operationId: op2, failureCode: 'unavailable', creditOutcome: 'unknown' });
    } catch (error) {
      thrown = error;
    }
    expect(findAccountDeletedError(thrown)).not.toBeNull();
    expect(w2.snapshot()).toBe(before2);
  });

  it('processor: held decision → redelivery noop (no claim, no provider call, no write); gate answers refuse', async () => {
    const w = await world({ energy: 13 });
    const operationId = await realHeld(w, 105);
    expect(await w.binding.decisionForProcessing({ identityKey: OWNER, operationId })).toBe('refuse');
    const commits = w.store.commits.length;
    expect(await w.run(operationId, w.stages)).toBe('noop');
    expect(w.store.commits.length).toBe(commits);
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    // A repeated hold is a replay: nothing written.
    w.clock.advance(60_000);
    expect(await holdUnknownPaidReading(w.store, w.clock, w.ledger, createSpendReadingFlowSettle(w.store, w.clock, {
      energyLedger: new FirestoreEnergyLedger(w.store, w.clock),
      costTable: { version: 'synthetic-d213-flow', energyCost: (k) => (k === 'coffee' ? 3 : null) },
      weeklyFreeKinds: new Set(),
      adapters: [new FortunePackAdapter(w.ledger), new ReadingCommerceAdapter(w.store), deepStandIn],
      readingFlowSettlement: true,
    }), { ownerUserId: OWNER, operationId })).toBe('replayed');
    expect(w.store.commits.length).toBe(commits + 1); // the replay transaction commits no write
    expect(w.store.commits.at(-1)).toEqual([]);
  });
});

describe('D-213 REAL — late provider success', () => {
  for (const [label, opts] of [['energy', { energy: 13 }], ['fortune', { credits: 3 as const }]] as const) {
    it(`${label}: held while the provider call is in flight (no fence) → late success completes: op ready + decision committed + source consumed in ONE commit; ONE provider call`, async () => {
      const w = await world(opts);
      const created = await w.createV3(110);
      const operationId = created.operationId;
      let secondDelivery: unknown = null;
      w.ai.coffeeV3.mockImplementationOnce(async () => {
        // The lease expires; a redelivery finds the stage in_flight → unknown → HOLD.
        w.clock.advance(13 * 60_000);
        secondDelivery = await w.processorWith(w.stages).process(operationId);
        expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown' });
        return { overall: 'geç gelen kahve falı' };
      });
      const before = w.store.commits.length;
      expect(await w.run(operationId, w.stages)).toBe('completed'); // the late success completes
      expect(secondDelivery).toBe('failed'); // paid_held (the hold)
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.store.docs.get(`readingOperationResults/${operationId}`)).toMatchObject({ resultId: `coffee_${operationId}` });
      expect(w.op(operationId)).toMatchObject({ status: 'ready', resultId: `coffee_${operationId}` });
      expect(w.decision(operationId)).toMatchObject({ state: 'committed' });
      expect(w.store.docs.get(`spendRecoveries/${decisionIdFor(OWNER, operationId)}`)).toMatchObject({
        resolution: 'consume', previousState: 'held_unknown',
      });
      // ready + decision commit in the SAME commit
      const commit = w.store.commits.slice(before).find((c) =>
        c.some((x) => x.path.startsWith('spendDecisions/') && x.data?.state === 'committed'));
      expect(commit!.some((x) => x.path === `readingOperations/${operationId}` && x.data?.status === 'ready')).toBe(true);
      if (label === 'fortune') expect(w.creditOf(operationId)).toMatchObject({ state: 'consumed' });
      if (label === 'energy') {
        expect(w.store.docs.get(`energyBalances/${balanceId(OWNER)}`)).toMatchObject({ available: 10, reserved: 0 });
      }
      // Redelivery: the operation is ready → no-op; never a second provider call.
      expect(await w.run(operationId, w.stages)).toBe('noop');
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.store.readAfterWrite).toBe(0);
    });

    it(`${label}: held + result persisted, completion lost → the redelivery completes WITHOUT the provider`, async () => {
      const w = await world(opts);
      const operationId = await realHeld(w, 112);
      // The late delivery persisted its result, then crashed before complete.
      await w.results.persistOnce(w.resultRecord(operationId));
      expect(await w.run(operationId, w.stages)).toBe('completed');
      expect(w.ai.coffeeV3).not.toHaveBeenCalled();
      expect(w.op(operationId)).toMatchObject({ status: 'ready', resultId: `coffee_${operationId}` });
      expect(w.decision(operationId)).toMatchObject({ state: 'committed' });
      if (label === 'fortune') expect(w.creditOf(operationId)).toMatchObject({ state: 'consumed' });
      if (label === 'energy') {
        expect(w.store.docs.get(`energyBalances/${balanceId(OWNER)}`)).toMatchObject({ available: 10, reserved: 0 });
      }
      expect(await w.run(operationId, w.stages)).toBe('noop');
      expect(w.ai.coffeeV3).not.toHaveBeenCalled();
      expect(w.store.readAfterWrite).toBe(0);
    });

    it(`${label}: operator controlled refund after the 5-day window → fence; a late success is never recorded, published, made ready or consumed`, async () => {
      const w = await world(opts);
      const operationId = await realHeld(w, 111);
      const authority = issueHeldOperatorAuthority('operator:d213-flow');
      const input = { identityKey: OWNER, operationId, reasonCode: REASON_CODE, reason: REASON };
      await expect(w.operator.controlledRefundHeld(authority, input)).rejects.toMatchObject({ code: 'evidence_window_open' });
      w.clock.advance(EVIDENCE_WINDOW_MS + 60_000);
      expect(await w.operator.controlledRefundHeld(authority, input)).toMatchObject({ state: 'released' });
      expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({
        schemaVersion: 1, ownerUserId: OWNER, operationId, reason: 'controlled_refund',
      });
      expect(w.op(operationId)).toMatchObject({ status: 'failed' });
      const before = w.snapshot();
      await expect(w.stages.markCompleted(operationId, OWNER, { overall: 'geç' })).rejects.toBeInstanceOf(ReadingFencedError);
      await expect(w.results.persistOnce(w.resultRecord(operationId))).rejects.toBeInstanceOf(ReadingFencedError);
      await expect(w.flow.complete({ ownerUserId: OWNER, operationId, resultId: `coffee_${operationId}` }))
        .rejects.toBeInstanceOf(ReadingFencedError);
      expect(await w.flow.coffeeSpendHoldState(OWNER, operationId)).toBe('closed');
      expect(await w.run(operationId, w.stages)).toBe('noop');
      expect(w.snapshot()).toBe(before);
      expect(w.store.docs.get(`readingOperationResults/${operationId}`)).toBeUndefined();
      expect(await w.ledger.resultVisibility(operationId)).toBe('hidden');
      expect(w.ai.coffeeV3).not.toHaveBeenCalled();
      if (label === 'energy') {
        expect(w.store.docs.get(`energyBalances/${balanceId(OWNER)}`)).toMatchObject({ available: 13, reserved: 0 });
      } else {
        expect(w.creditOf(operationId)).toBeUndefined(); // returned to the pool, operation link removed
      }
      expect(w.store.readAfterWrite).toBe(0);
    });
  }
});

describe('D-213 P1-1 — E-07 reconcile never refunds a spend-decision credit on elapsed time', () => {
  it('spend-bound fortune held + 31 min (and 30 days) + no result → still_unknown, nothing written; credit stays held_unknown', async () => {
    const w = await world({ credits: 3 });
    const operationId = await realHeld(w, 120);
    for (const advance of [31 * 60_000, 30 * 24 * 3_600_000]) {
      w.clock.advance(advance);
      const before = w.snapshot();
      expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId })).toMatchObject({
        disposition: 'still_unknown', changed: false,
      });
      expect(w.snapshot()).toBe(before);
    }
    expect(w.creditOf(operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
    expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.op(operationId)).toMatchObject({ status: 'processing' });
  });

  it('spend-bound fortune held + matching stored result → reconcile writes NOTHING (D-214); only the completion consumes', async () => {
    const w = await world({ credits: 3 });
    const operationId = await realHeld(w, 121);
    await w.results.persistOnce(w.resultRecord(operationId));
    const before = w.snapshot();
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId })).toMatchObject({
      disposition: 'still_unknown', changed: false,
    });
    expect(w.snapshot()).toBe(before);
    expect(w.creditOf(operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
    // The completion (redelivery from the stored result, no provider) commits decision + consume + ready together.
    expect(await w.run(operationId, w.stages)).toBe('completed');
    expect(w.creditOf(operationId)).toMatchObject({ state: 'consumed' });
    expect(w.decision(operationId)).toMatchObject({ state: 'committed' });
    expect(w.ai.coffeeV3).not.toHaveBeenCalled();
  });

  it('legacy (non-spend) bind: the E-07 reconcile still fences + refunds once due (unchanged)', async () => {
    const w = await world({ credits: 3 });
    const operationId = await realHeld(w, 122);
    // Re-shape the binding as a legacy one (bind not derived from a spend decision).
    const legacyBind = 'a'.repeat(64);
    const linkPath = `readingCreditByOperation/${operationId}`;
    w.store.docs.set(linkPath, { ...w.store.docs.get(linkPath)!, bindId: legacyBind });
    const [creditPath, credit] = [...w.store.docs.entries()].find(([p, d]) => p.startsWith('readingCredits/') && d.operationId === operationId)!;
    w.store.docs.set(creditPath, { ...credit, bindId: legacyBind });
    w.store.docs.delete(`spendDecisions/${decisionIdFor(OWNER, operationId)}`);
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId })).toMatchObject({ disposition: 'not_due' });
    w.clock.advance(31 * 60_000);
    const before = w.store.commits.length;
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId })).toMatchObject({
      disposition: 'refunded', changed: true,
    });
    const paths = w.store.commits[before]!.map((x) => x.path.split('/')[0]);
    // Same E-07 writes and order as before (fence + return, operation failed, recovery).
    expect(paths.slice(0, 6)).toEqual([
      'readingCreditFences', 'readingCredits', 'readingCreditPools', 'readingCreditBinds', 'readingCreditByOperation',
      'readingCreditEvents',
    ]);
    expect(paths.slice(-2)).toEqual(['readingOperations', 'readingCreditRecoveries']);
    expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ reason: 'reconcile_refund' });
    expect(w.op(operationId)).toMatchObject({ status: 'failed' });
  });
});

// ================================================================ D-214 P2-d — reconcile intent takes the held route

describe('D-214 P2-d — the reconcile task completes a held spend operation from its stored result (no permanent lock)', () => {
  const reconcileTask = (w: World, operationId: string) => w.processorWith(w.stages).process(operationId, undefined, 'reconcile');

  for (const [label, opts] of [['energy', { energy: 13 }], ['fortune', { credits: 3 as const }]] as const) {
    it(`${label}: hold → late worker persists, crashes before complete → ONLY the reconcile task → completed (ready + committed + consumed), provider called once`, async () => {
      const w = await world(opts);
      const created = await w.createV3(130);
      const operationId = created.operationId;
      w.ai.coffeeV3.mockImplementationOnce(async () => {
        // The lease expires; a redelivery finds the stage in_flight → unknown → HOLD (2xx).
        w.clock.advance(13 * 60_000);
        expect(await w.processorWith(w.stages).process(operationId)).toBe('failed');
        return { overall: 'geç gelen kahve falı' };
      });
      // The late worker persists the result, then crashes BEFORE complete (injected once).
      const complete = vi.spyOn(w.flow, 'complete').mockRejectedValueOnce(new Error('injected_crash_before_complete'));
      await expect(w.run(operationId, w.stages)).rejects.toBeTruthy();
      complete.mockRestore();
      expect(w.store.docs.get(`readingOperationResults/${operationId}`)).toMatchObject({ resultId: `coffee_${operationId}` });
      expect(w.op(operationId)).toMatchObject({ status: 'processing', resultId: null });
      expect(w.decision(operationId)).toMatchObject({ state: 'held_unknown' });
      // E-07 reconcile alone writes nothing for a spend credit (D-214) …
      if (label === 'fortune') {
        expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId })).toEqual({ disposition: 'still_unknown', changed: false });
      }
      // … the reconcile TASK takes the held route and completes without the provider.
      expect(await reconcileTask(w, operationId)).toBe('completed');
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.op(operationId)).toMatchObject({ status: 'ready', resultId: `coffee_${operationId}` });
      expect(w.decision(operationId)).toMatchObject({ state: 'committed' });
      if (label === 'fortune') expect(w.creditOf(operationId)).toMatchObject({ state: 'consumed' });
      if (label === 'energy') {
        expect(w.store.docs.get(`energyBalances/${balanceId(OWNER)}`)).toMatchObject({ available: 10, reserved: 0 });
      }
      // A repeated reconcile task: the decision is committed → no held route → E-07 read-only answer, no write.
      const before = w.snapshot();
      await reconcileTask(w, operationId);
      expect(w.snapshot()).toBe(before);
      expect(w.ai.coffeeV3).toHaveBeenCalledTimes(1);
      expect(w.store.readAfterWrite).toBe(0);
    });

    it(`${label}: held WITHOUT a stored result → reconcile task is a no-op (nothing written, no provider call)`, async () => {
      const w = await world(opts);
      const operationId = await realHeld(w, 131);
      w.clock.advance(30 * 24 * 3_600_000);
      const before = w.snapshot();
      const commits = w.store.commits.length;
      expect(await reconcileTask(w, operationId)).toBe('noop');
      expect(w.snapshot()).toBe(before);
      expect(w.store.commits.length).toBe(commits);
      expect(w.ai.coffeeV3).not.toHaveBeenCalled();
    });

    it(`${label}: closed (controlled refund fence) → reconcile task is a no-op`, async () => {
      const w = await world(opts);
      const operationId = await realHeld(w, 132);
      w.clock.advance(EVIDENCE_WINDOW_MS + 60_000);
      await w.operator.controlledRefundHeld(issueHeldOperatorAuthority('operator:d214-p2d'), {
        identityKey: OWNER, operationId, reasonCode: REASON_CODE, reason: REASON,
      });
      const before = w.snapshot();
      expect(await reconcileTask(w, operationId)).toBe('noop');
      expect(w.snapshot()).toBe(before);
    });
  }

  it('legacy fortune credit (no spend decision): the reconcile task writes the same E-07 documents with the held port as with no binding (flag off)', async () => {
    const run = async (binding: boolean) => {
      const w = await world({ credits: 3, binding });
      const created = await w.createV3(133, w.legacyOperations);
      const operationId = created.operationId;
      await w.ledger.reserveForCreate({
        ownerUserId: OWNER, readingType: 'coffee', idempotencyKey: 'd214-p2d-legacy', proposedOperationId: operationId,
      });
      w.store.docs.set(`readingOperations/${operationId}`, { ...w.op(operationId)!, status: 'processing' });
      await w.ledger.holdUnknown({ ownerUserId: OWNER, operationId });
      w.clock.advance(31 * 60_000);
      const before = w.store.commits.length;
      const outcome = await reconcileTask(w, operationId);
      const writes = w.store.commits.slice(before).map((c) => c.map((x) => `${x.op}:${x.path.split('/')[0]}`));
      return { w, operationId, outcome, writes };
    };
    const on = await run(true);
    const off = await run(false);
    expect(on.outcome).toBe(off.outcome);
    expect(on.writes).toEqual(off.writes);
    expect(on.writes.flat()).toContain('set:readingCreditFences');
    expect(on.w.store.docs.get(`readingCreditFences/${on.operationId}`)).toMatchObject({ reason: 'reconcile_refund' });
    expect(on.w.op(on.operationId)).toMatchObject({ status: 'failed' });
  });
});
