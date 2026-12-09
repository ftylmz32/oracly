/**
 * D-211 Görev 4 — processor gate `readSpendDecisionForProcessing`
 * (reserved / not_required / refuse), read only.
 *
 * LOCAL ONLY: in-memory store that counts every write / transaction,
 * synthetic owners / energy. No Firestore, no emulator, no route.
 */
import { describe, expect, it } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, reservationIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, firstFreeIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import { createSpendOrchestrator, type SpendOrchestratorDeps } from '../src/energy/orchestrator/spend-orchestrator.js';
import { readSpendDecisionForProcessing } from '../src/energy/orchestrator/spend-processor-gate.js';
import { COFFEE_V3_CAPTURE_CONTRACT } from '../src/reading/operation-model.js';

const A = 'sub:d211-gate-owner-a';
const B = 'sub:d211-gate-owner-b';
const clock = { now: () => new Date(Date.parse('2026-12-09T09:00:00Z')) };
const op = (n: number) => n.toString(16).padStart(32, 'c');

type Doc = Record<string, unknown>;

class CountingStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  writes = 0;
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
    const run = this.queue.then(async () => {
      const pending: Array<() => void> = [];
      const path = (ref: unknown) => (ref as { path: string }).path;
      const result = await fn({
        get: (ref) => this.ref(path(ref)).get(),
        set: (ref, data) => { pending.push(() => { this.writes += 1; this.docs.set(path(ref), { ...data }); }); },
        update: (ref, data) => { pending.push(() => { this.writes += 1; this.docs.set(path(ref), { ...(this.docs.get(path(ref)) ?? {}), ...data }); }); },
        delete: (ref) => { pending.push(() => { this.writes += 1; this.docs.delete(path(ref)); }); },
      });
      pending.forEach((w) => w());
      return result;
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}

function seedOperation(store: CountingStore, operationId: string, status: string, extra: Doc = {}, owner = A) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr', status,
    createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
    ...extra,
  });
}

const setOp = (store: CountingStore, operationId: string, patch: Doc) =>
  store.docs.set(`readingOperations/${operationId}`, { ...store.docs.get(`readingOperations/${operationId}`)!, ...patch });

function seedEnergy(store: CountingStore, units: number) {
  const sourceRef = 'synthetic\0d211-gate-lot';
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

function setup() {
  const store = new CountingStore();
  seedEnergy(store, 13);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d211-gate', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [standIn('fortune_pack'), standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: {},
  };
  return { store, port: createSpendOrchestrator(store, clock, deps) };
}

async function reservedOp(n: number) {
  const s = setup();
  seedOperation(s.store, op(n), 'waiting');
  await s.port.reserve({ identityKey: A }, { operationId: op(n) });
  return s;
}

/** The gate must not write and must not open a transaction. */
async function gate(store: CountingStore, identityKey: string, operationId: string) {
  const writes = store.writes;
  const transactions = store.transactions;
  const verdict = await readSpendDecisionForProcessing(store, { identityKey, operationId });
  expect(store.writes).toBe(writes);
  expect(store.transactions).toBe(transactions);
  return verdict;
}

describe('D-211 Görev 4 — processor gate (read only)', () => {
  it('reserved: a reserved decision whose operation is waiting / processing', async () => {
    const s = await reservedOp(1);
    expect(await gate(s.store, A, op(1))).toBe('reserved');
    setOp(s.store, op(1), { status: 'processing' });
    expect(await gate(s.store, A, op(1))).toBe('reserved');
  });

  it('not_required: no decision, own operation, no orchestrator trace (existing flow decides)', async () => {
    const s = setup();
    seedOperation(s.store, op(2), 'waiting');
    seedOperation(s.store, op(3), 'waiting', { readingType: 'palm', coffeeCaptureContract: null });
    expect(await gate(s.store, A, op(2))).toBe('not_required');
    expect(await gate(s.store, A, op(3))).toBe('not_required');
  });

  it('refuse: released / committed / held_unknown decisions', async () => {
    const r = await reservedOp(4);
    await r.port.release({ identityKey: A, operationId: op(4) });
    expect(await gate(r.store, A, op(4))).toBe('refuse');
    const c = await reservedOp(5);
    setOp(c.store, op(5), { status: 'ready', resultId: 'result-d211-gate' });
    await c.port.commit({ identityKey: A, operationId: op(5) });
    expect(await gate(c.store, A, op(5))).toBe('refuse');
    const h = await reservedOp(6);
    const path = `spendDecisions/${decisionIdFor(A, op(6))}`;
    h.store.docs.set(path, { ...h.store.docs.get(path)!, state: 'held_unknown', heldAtMs: 2_000 });
    expect(await gate(h.store, A, op(6))).toBe('refuse');
  });

  it('refuse: corrupt decision, operation gone / ready / changed contract, gem debit, foreign link', async () => {
    const corrupt = await reservedOp(7);
    const path = `spendDecisions/${decisionIdFor(A, op(7))}`;
    corrupt.store.docs.set(path, { ...corrupt.store.docs.get(path)!, kind: 'bogus' });
    expect(await gate(corrupt.store, A, op(7))).toBe('refuse');
    const gone = await reservedOp(8);
    gone.store.docs.delete(`readingOperations/${op(8)}`);
    expect(await gate(gone.store, A, op(8))).toBe('refuse');
    const ready = await reservedOp(9);
    setOp(ready.store, op(9), { status: 'ready', resultId: 'result-d211-gate' });
    expect(await gate(ready.store, A, op(9))).toBe('refuse');
    const changed = await reservedOp(10);
    setOp(changed.store, op(10), { coffeeCaptureContract: 'four_view_v3' });
    expect(await gate(changed.store, A, op(10))).toBe('refuse');
    const gem = await reservedOp(11);
    setOp(gem.store, op(11), { gemDebitId: 'synthetic-gem-11' });
    expect(await gate(gem.store, A, op(11))).toBe('refuse');
    const linked = await reservedOp(12);
    linked.store.docs.set(`readingCreditByOperation/${op(12)}`, { creditId: 'x', ownerUserId: A });
    expect(await gate(linked.store, A, op(12))).toBe('refuse');
  });

  it('refuse: another uid\'s operation (with or without a decision), a missing operation, malformed input', async () => {
    const s = await reservedOp(13);
    expect(await gate(s.store, B, op(13))).toBe('refuse');
    seedOperation(s.store, op(14), 'waiting', {}, B);
    expect(await gate(s.store, A, op(14))).toBe('refuse');
    expect(await gate(s.store, A, op(15))).toBe('refuse');
    expect(await gate(s.store, A, 'not-an-operation-id')).toBe('refuse');
    expect(await gate(s.store, ' padded', op(13))).toBe('refuse');
  });

  it('refuse: an orchestrator trace without a decision (energy reservation / first-free right naming the operation)', async () => {
    const s = setup();
    seedOperation(s.store, op(16), 'waiting');
    s.store.docs.set(`energyReservations/${reservationIdFor(A, op(16))}`, { state: 'reserved' });
    expect(await gate(s.store, A, op(16))).toBe('refuse');
    seedOperation(s.store, op(17), 'waiting');
    s.store.docs.set(`freeFirstReading/${firstFreeIdFor(A)}`, { operationId: op(17), state: 'reserved' });
    expect(await gate(s.store, A, op(17))).toBe('refuse');
  });

  it('refuse: account-deletion barrier (with and without a decision)', async () => {
    const s = await reservedOp(18);
    seedOperation(s.store, op(19), 'waiting');
    s.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    expect(await gate(s.store, A, op(18))).toBe('refuse');
    expect(await gate(s.store, A, op(19))).toBe('refuse');
  });

  it('a store failure is not a verdict: SpendError unavailable (the processor retries, no provider call)', async () => {
    const s = await reservedOp(20);
    const broken: FirestoreLike = {
      collection: (name: string) => ({
        doc: (id: string) => ({ path: `${name}/${id}`, get: async () => { throw new Error('store_down'); } }),
      }),
      runTransaction: () => { throw new Error('no_tx'); },
    } as unknown as FirestoreLike;
    await expect(readSpendDecisionForProcessing(broken, { identityKey: A, operationId: op(20) })).rejects.toMatchObject({ code: 'unavailable' });
    expect(s.store.writes).toBeGreaterThan(0);
  });
});
