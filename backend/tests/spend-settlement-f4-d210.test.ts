/**
 * D-210 F4 + G-1 — fortune-pack settlement through the REAL engine read phase
 * (`createSpendReadingFlowSettle`) inside `settlePaidReading`, and the
 * single-payment guard (fortune pack vs Oracle Energy vs older bindings).
 *
 * LOCAL ONLY: in-memory strict store (refuses a read after a write with the
 * SDK message), synthetic owners / credits / energy, the real
 * `FirestoreReadingCreditLedger`, the real `FortunePackAdapter`, plain
 * stand-ins for the other adapters (tolerated only in the test runner
 * context). No Firestore, no emulator, no route, no production data. The
 * Coffee kind evidence is a SYNTHETIC stand-in (D-210 §6).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId, findAccountDeletedError } from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import { FortunePackAdapter } from '../src/energy/orchestrator/adapters/index.js';
import {
  issueAdapterHold,
  issueAdapterSettle,
  type ProtectedRightAdapter,
} from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, SpendError, spendEventIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import {
  bindPaidReadingSettlement,
  fortunePackBindIdFor,
  settlePaidReading,
} from '../src/reading/paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:d210-f4-owner-a';
const T0 = Date.parse('2026-12-09T09:00:00Z');
const clock = { now: () => new Date(T0) };
const op = (n: number) => n.toString(16).padStart(32, 'd');
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const RESULT_ID = 'result-d210-0001';

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readonly commits: Write[][] = [];
  transactions = 0;
  private queue: Promise<unknown> = Promise.resolve();

  ref(path: string) {
    const self = this;
    return {
      path,
      async get() {
        const data = self.docs.get(path);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
    };
  }

  collection(name: string) {
    return { doc: (id: string) => this.ref(`${name}/${id}`) };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const writes: Write[] = [];
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: (ref) => {
        if (writes.length > 0) throw new Error(SDK_READ_AFTER_WRITE);
        const data = this.docs.get(path(ref));
        return Promise.resolve({ exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) });
      },
      set: (ref, data) => { writes.push({ op: 'set', path: path(ref), data: { ...data } }); },
      update: (ref, data) => { writes.push({ op: 'update', path: path(ref), data: { ...data } }); },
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

const snapshot = (store: StrictStore) => JSON.stringify([...store.docs.entries()].sort());
const norm = (writes: Write[]) =>
  writes.map((w) => (w.path.startsWith('readingCreditEvents/') ? { ...w, path: 'readingCreditEvents/*' } : w));
const last = (store: StrictStore) => norm(store.commits[store.commits.length - 1] ?? []);

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (findAccountDeletedError(e)) return 'account_deleted';
    if (e instanceof SpendError) return e.code;
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

function cloneStore(src: StrictStore): StrictStore {
  const out = new StrictStore();
  for (const [k, v] of src.docs) out.docs.set(k, structuredClone(v));
  return out;
}

// ---------------------------------------------------------------- fixtures

/** D-210 §6: SYNTHETIC kind evidence (test runner context only): Coffee V3 three-view only. */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

function seedOperation(store: StrictStore, operationId: string, status: string, extra: Doc = {}) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: A, readingType: 'coffee', language: 'tr', status,
    createdAtMs: T0 - 60_000, readyAtMs: T0 - 59_000, updatedAtMs: T0 - 60_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
    ...extra,
  });
}

const setStatus = (store: StrictStore, operationId: string, status: string, extra: Doc = {}) =>
  store.docs.set(`readingOperations/${operationId}`, { ...store.docs.get(`readingOperations/${operationId}`)!, status, ...extra });

const seedResult = (store: StrictStore, operationId: string) =>
  store.docs.set(`readingOperationResults/${operationId}`, { ownerUserId: A, operationId, readingType: 'coffee', resultId: RESULT_ID });

function seedEnergy(store: StrictStore, units: number) {
  const sourceRef = 'synthetic\0d210-f4-lot';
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

const standIn = (adapterId: 'reading_commerce' | 'deep_tarot_pass' | 'fortune_pack'): ProtectedRightAdapter => Object.freeze({
  adapterId,
  supports: () => false,
  prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); },
  getHolding: async () => 0,
});

const toReady = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'ready', resultId: RESULT_ID, failureCode: null, updatedAtMs: T0 });
const toFailed = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: T0 });

async function world(opts: { order?: Array<'fortune_pack' | 'reading_commerce'>; credits?: number; commerce?: ProtectedRightAdapter } = {}) {
  const store = new StrictStore();
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  if (opts.credits !== 0) await ledger.grant({ ownerUserId: A, units: (opts.credits ?? 3) as 1 | 3, grantKey: 'g1' });
  const fortune = new FortunePackAdapter(ledger);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d210', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [fortune, opts.commerce ?? standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: { coffee: opts.order ?? ['fortune_pack'] },
    operationKindEvidence: coffeeV3Evidence,
  };
  const port = createSpendOrchestrator(store, clock, deps);
  const readingFlowSettle = createSpendReadingFlowSettle(store, clock, deps);
  const settle = bindPaidReadingSettlement(store, clock, ledger, readingFlowSettle);
  return { store, ledger, fortune, port, readingFlowSettle, settle, deps };
}

/** Reserved fortune-pack decision on a processing operation with a stored result. */
async function fortuneReserved(n = 1) {
  const w = await world();
  const operationId = op(n);
  seedOperation(w.store, operationId, 'waiting');
  const r = await w.port.reserve({ identityKey: A }, { operationId });
  expect(r).toMatchObject({ kind: 'protected', state: 'reserved' });
  setStatus(w.store, operationId, 'processing');
  const decisionId = decisionIdFor(A, operationId);
  return { ...w, operationId, decisionId };
}

const decisionOf = (store: StrictStore, decisionId: string) => store.docs.get(`spendDecisions/${decisionId}`)!;
const creditOf = (store: StrictStore, operationId: string) => {
  const link = store.docs.get(`readingCreditByOperation/${operationId}`);
  return link ? store.docs.get(`readingCredits/${link.creditId as string}`) : undefined;
};

// ---------------------------------------------------------------- F4: atomic settlement

describe('D-210 F4 — fortune pack settle and ready transition in ONE transaction (real engine read phase)', () => {
  it('consume: credit consumed + operation ready + decision committed + event, one commit; ledger writes unchanged and first', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    // D-214 P2-c: the legacy settleOperation refuses a spend-decision credit (nothing written).
    const legacy = cloneStore(s.store);
    const legacyBefore = snapshot(legacy);
    expect(await code(new FirestoreReadingCreditLedger(legacy, clock).settleOperation(
      { ownerUserId: A, operationId: s.operationId }, toReady, 'consume',
    ))).toContain('reading_credit_unavailable');
    expect(snapshot(legacy)).toBe(legacyBefore);
    // Reference: the ledger's settlement read phase + apply alone (= the former settleOperation writes).
    const reference = cloneStore(s.store);
    const referenceLedger = new FirestoreReadingCreditLedger(reference, clock);
    await reference.runTransaction(async (tx) => {
      (await referenceLedger.prepareSettleOperationWithin(tx, { ownerUserId: A, operationId: s.operationId }, toReady, 'consume', T0)).apply();
    });
    const before = s.store.transactions;
    const next = await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    expect(next?.status).toBe('ready');
    expect(s.store.transactions - before).toBe(1);
    const commit = last(s.store);
    expect(commit.slice(0, -2)).toEqual(last(reference));
    expect(commit[commit.length - 2]).toMatchObject({
      op: 'set', path: `spendDecisions/${s.decisionId}`, data: { state: 'committed', settledAtMs: T0, kind: 'protected', adapterId: 'fortune_pack' },
    });
    expect(commit[commit.length - 1]).toMatchObject({
      op: 'set', path: `spendEvents/${spendEventIdFor(s.decisionId, 'commit')}`, data: { action: 'commit', kind: 'protected' },
    });
    expect(creditOf(s.store, s.operationId)).toMatchObject({ state: 'consumed', deliveredAtMs: T0 });
    expect(s.store.docs.get(`readingOperations/${s.operationId}`)).toMatchObject({ status: 'ready', resultId: RESULT_ID });
    expect(await s.ledger.availableCount(A)).toBe(2);
  });

  it('refund: fence + credit back + operation failed + decision released in one commit', async () => {
    const s = await fortuneReserved();
    const before = s.store.transactions;
    const next = await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toFailed, disposition: 'refund' });
    expect(next?.status).toBe('failed');
    expect(s.store.transactions - before).toBe(1);
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'released', settledAtMs: T0 });
    expect(s.store.docs.has(`readingCreditFences/${s.operationId}`)).toBe(true);
    expect(await s.ledger.availableCount(A)).toBe(3);
  });

  it('idempotent: a repeated consume replays (no second decision write, no second event, still one unit spent)', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    const decision = JSON.stringify(decisionOf(s.store, s.decisionId));
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    const commit = last(s.store);
    expect(commit.some((w) => w.path.startsWith('spendDecisions/') || w.path.startsWith('spendEvents/'))).toBe(false);
    expect(JSON.stringify(decisionOf(s.store, s.decisionId))).toBe(decision);
    expect(await s.ledger.availableCount(A)).toBe(2);
    // a refund after the delivery is refused (stored result), nothing written
    const snap = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toFailed, disposition: 'refund' }))).not.toBe('ok');
    expect(snapshot(s.store)).toBe(snap);
  });

  it('user port: commit of a fortune_pack decision → settled_by_reading_flow (nothing written); release while processing refused', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    setStatus(s.store, s.operationId, 'ready', { resultId: RESULT_ID });
    const before = snapshot(s.store);
    expect(await code(s.port.commit({ identityKey: A, operationId: s.operationId }))).toBe('settled_by_reading_flow');
    expect(snapshot(s.store)).toBe(before);
    expect(creditOf(s.store, s.operationId)?.state).toBe('reserved');
    setStatus(s.store, s.operationId, 'processing', { resultId: null });
    const mid = snapshot(s.store);
    expect(await code(s.port.release({ identityKey: A, operationId: s.operationId }))).toBe('invalid_state');
    expect(snapshot(s.store)).toBe(mid);
  });

  it('operation after the transition must match the step: consume without `ready` → invalid_state, nothing written', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    const stillProcessing = (c: ReadingOperationRecord): ReadingOperationRecord => ({ ...c, resultId: RESULT_ID, updatedAtMs: T0 });
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: stillProcessing, disposition: 'consume' }))).toBe('invalid_state');
    expect(snapshot(s.store)).toBe(before);
  });

  it('read phase: tampered flow (disposition / bind / step) → corrupt or invalid_state; apply runs once; no write before apply', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    const before = snapshot(s.store);
    const run = (mutate: (flow: Record<string, unknown>, input: Record<string, unknown>) => void) =>
      code(s.store.runTransaction(async (tx) => {
        const ledgerPart = await s.ledger.prepareSettleOperationWithin(tx, { ownerUserId: A, operationId: s.operationId }, toReady, 'consume', T0);
        const flow: Record<string, unknown> = { disposition: 'consume', operationAfter: ledgerPart.next, bound: ledgerPart.bound, nowMs: T0 };
        const input: Record<string, unknown> = { identityKey: A, operationId: s.operationId, action: 'commit', nowMs: T0, readingFlow: flow };
        mutate(flow, input);
        const prepared = await s.readingFlowSettle(tx, input as never);
        ledgerPart.apply();
        prepared.apply();
        prepared.apply();
      }));
    expect(await run((flow) => { flow.disposition = 'refund'; })).toBe('corrupt_state');
    expect(await run((flow) => { flow.bound = { ...(flow.bound as object), linkBindId: 'f'.repeat(64) }; })).toBe('corrupt_state');
    expect(await run((flow) => { flow.operationAfter = { ...(flow.operationAfter as object), status: 'failed' }; })).toBe('invalid_state');
    expect(await run((flow) => { flow.operationAfter = { ...(flow.operationAfter as object), ownerUserId: 'sub:other' }; })).toBe('corrupt_state');
    expect(await run((_flow, input) => { input.action = 'release'; })).toBe('corrupt_state');
    expect(await run(() => undefined)).toBe('corrupt_state'); // second apply()
    expect(snapshot(s.store)).toBe(before);
  });

  it('StrictStore: the full settlement performs every read before any write (SDK read-after-write rule)', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    // A wrapper that would throw the SDK message on a read after a write is the store itself.
    await expect(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' })).resolves.toMatchObject({ status: 'ready' });
    // Negative control: a read after a write is refused with the SDK message.
    await expect(s.store.runTransaction(async (tx) => {
      tx.set(s.store.ref('x/w'), { a: 1 });
      await tx.get(s.store.ref('x/r'));
    })).rejects.toThrow(SDK_READ_AFTER_WRITE);
  });

  it('held decision is never settled by the reading flow (reservation_held, nothing consumed)', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    s.store.docs.set(`spendDecisions/${s.decisionId}`, { ...decisionOf(s.store, s.decisionId), state: 'held_unknown', heldAtMs: T0 });
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('reservation_held');
    expect(snapshot(s.store)).toBe(before);
  });

  it('deletion barrier: settlement and user port write nothing', async () => {
    const s = await fortuneReserved();
    seedResult(s.store, s.operationId);
    s.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('account_deleted');
    expect(await code(s.port.release({ identityKey: A, operationId: s.operationId }))).toBe('account_deleted');
    expect(snapshot(s.store)).toBe(before);
  });

  it('bound settlement export: dependencies checked once (no route); a missing orchestrator phase is refused', () => {
    const store = new StrictStore();
    const ledger = new FirestoreReadingCreditLedger(store, clock);
    expect(() => bindPaidReadingSettlement(store, clock, ledger, undefined as never)).toThrow();
    expect(() => bindPaidReadingSettlement(store, clock, {} as never, async () => ({ apply() {} }))).toThrow();
    expect(typeof bindPaidReadingSettlement(store, clock, ledger, async () => ({ apply() {} }))).toBe('function');
  });
});

// ---------------------------------------------------------------- PO §4: never both fortune pack and energy

describe('D-210 PO §4 / G-1 — one reading is never paid twice', () => {
  it('energy-decided reading: a fortune credit bound later is never consumed with it, and the energy commit is refused', async () => {
    const w = await world({ order: [] });
    seedEnergy(w.store, 13);
    const operationId = op(20);
    seedOperation(w.store, operationId, 'waiting');
    expect(await w.port.reserve({ identityKey: A }, { operationId })).toMatchObject({ kind: 'energy' });
    // Legacy create path binds a fortune credit to the same operation (F1 not applied).
    await w.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'legacy-20', proposedOperationId: operationId });
    setStatus(w.store, operationId, 'processing');
    seedResult(w.store, operationId);
    const before = snapshot(w.store);
    expect(await code(w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' }))).toBe('corrupt_state');
    expect(snapshot(w.store)).toBe(before);
    expect(creditOf(w.store, operationId)?.state).toBe('reserved');
    // The reverse: the energy commit refuses while a fortune credit is bound to the reading.
    setStatus(w.store, operationId, 'ready', { resultId: RESULT_ID });
    const mid = snapshot(w.store);
    expect(await code(w.port.commit({ identityKey: A, operationId }))).toBe('corrupt_state');
    expect(snapshot(w.store)).toBe(mid);
    expect(w.store.docs.get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 10, reserved: 3 });
  });

  it('fortune-decided reading: no energy reservation exists, energy cannot be committed, the decision kind never changes', async () => {
    const s = await fortuneReserved(21);
    seedEnergy(s.store, 13);
    seedResult(s.store, s.operationId);
    expect(s.store.docs.get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 13, reserved: 0 });
    expect(await s.port.reserve({ identityKey: A }, { operationId: s.operationId })).toMatchObject({ kind: 'protected', replayed: true });
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    expect(await s.port.commit({ identityKey: A, operationId: s.operationId })).toMatchObject({ kind: 'protected', state: 'committed', replayed: true });
    expect(s.store.docs.get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 13, reserved: 0 });
    expect([...s.store.docs.keys()].some((k) => k.startsWith('energyReservations/'))).toBe(false);
  });

  it('reserve refuses an operation with an older payment binding (fortune link / gem debit / entitlement link), nothing written', async () => {
    // fortune credit link while fortune_pack is not in the order
    const w = await world({ order: [] });
    seedEnergy(w.store, 13);
    const linked = op(30);
    seedOperation(w.store, linked, 'waiting');
    await w.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'legacy-30', proposedOperationId: linked });
    // gem debit on the operation
    const gem = op(31);
    seedOperation(w.store, gem, 'waiting', { gemDebitId: 'synthetic-gem-debit-31' });
    // reading-entitlement link
    const entitled = op(32);
    seedOperation(w.store, entitled, 'waiting');
    w.store.docs.set(`readingEntitlementByOperation/${entitled}`, { holdId: 'synthetic-hold', ownerUserId: A });
    const before = snapshot(w.store);
    for (const operationId of [linked, gem, entitled]) {
      expect(await code(w.port.reserve({ identityKey: A }, { operationId })), operationId).toBe('corrupt_state');
    }
    expect(snapshot(w.store)).toBe(before);
    // control: a clean operation gets energy
    const clean = op(33);
    seedOperation(w.store, clean, 'waiting');
    expect(await w.port.reserve({ identityKey: A }, { operationId: clean })).toMatchObject({ kind: 'energy' });
  });

  it("an adapter's OWN binding is normal: reading_commerce link written by its hold → commit allowed", async () => {
    let self: ProtectedRightAdapter;
    const store0 = { current: null as StrictStore | null };
    const commerce: ProtectedRightAdapter = {
      adapterId: 'reading_commerce',
      supports: (k) => k === 'coffee',
      async prepareReserve(tx, input) {
        return issueAdapterHold(sha(`d210-commerce\0${input.decisionId}`), () => {
          tx.set(store0.current!.collection('readingEntitlementByOperation').doc(input.operationId), { holdId: 'own', ownerUserId: input.identityKey });
        }, self);
      },
      async prepareSettle() { return issueAdapterSettle(() => undefined, self); },
      getHolding: async () => 1,
    };
    self = commerce;
    const w = await world({ order: ['reading_commerce'], commerce, credits: 0 });
    store0.current = w.store;
    const operationId = op(40);
    seedOperation(w.store, operationId, 'waiting');
    expect(await w.port.reserve({ identityKey: A }, { operationId })).toMatchObject({ kind: 'protected' });
    expect(w.store.docs.has(`readingEntitlementByOperation/${operationId}`)).toBe(true);
    setStatus(w.store, operationId, 'ready', { resultId: RESULT_ID });
    expect(await w.port.commit({ identityKey: A, operationId })).toMatchObject({ state: 'committed' });
  });

  it('a fortune_pack decision whose operation also holds a reading-entitlement link is not settled (corrupt_state)', async () => {
    const s = await fortuneReserved(50);
    seedResult(s.store, s.operationId);
    s.store.docs.set(`readingEntitlementByOperation/${s.operationId}`, { holdId: 'foreign', ownerUserId: A });
    const before = snapshot(s.store);
    expect(await code(settlePaidReading(s.store, clock, s.ledger, s.readingFlowSettle, {
      ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume',
    }))).toBe('corrupt_state');
    expect(snapshot(s.store)).toBe(before);
    expect(fortunePackBindIdFor(s.decisionId)).toBe(decisionOf(s.store, s.decisionId).ref);
  });
});
