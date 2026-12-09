/**
 * D-211 KOL B + D — Coffee spend integration of the orchestrator (PO §8 scope,
 * orchestrator part): server-proven coffee kind (LIS-owned
 * `coffeeReadingKindProof`, no injected evidence), first free → weekly free →
 * fortune pack → reading commerce → Oracle Energy, atomic reading-flow
 * settlement (ready → commit, failed → release, same transaction as the
 * operation transition), commit re-validation of every foreign binding, a
 * second reservation of the same reading, failed / ambiguous readings and the
 * deletion barrier.
 *
 * LOCAL ONLY: in-memory strict store (refuses a read after a write with the
 * SDK message), synthetic owners / credits / energy / commerce lots. The
 * E-07 transition port is a TEST DOUBLE (operation document only, no
 * admission-slot release): the real port is bound by the reading layer
 * (örnek 3). No Firestore, no emulator, no route, no production data; the
 * "production context" is simulated by environment stubs only.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId, findAccountDeletedError } from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import {
  balanceId,
  ENERGY_CONSUMPTION_PRIORITY,
  lotIdFor,
  reservationIdFor,
  sourceRefHashFor,
} from '../src/energy/energy-ledger-model.js';
import { FortunePackAdapter, ReadingCommerceAdapter } from '../src/energy/orchestrator/adapters/index.js';
import { isRegisteredAdapterInstance, type ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, firstFreeIdFor, SpendError, spendEventIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  parseStoredRecord,
  toStoredDocument,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import { bindPaidReadingSettlement, type OperationTransitionPort } from '../src/reading/paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:d211-coffee-owner-a';
const B = 'sub:d211-coffee-owner-b';
const T0 = Date.parse('2026-12-09T09:00:00Z');
const clock = { now: () => new Date(T0) };
const op = (n: number) => n.toString(16).padStart(32, 'e');
const RESULT_ID = 'result-d211-0001';

afterEach(() => {
  vi.unstubAllEnvs();
});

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
const lastCommitPaths = (store: StrictStore) => (store.commits[store.commits.length - 1] ?? []).map((w) => w.path);

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'ok';
  } catch (e) {
    if (findAccountDeletedError(e)) return 'account_deleted';
    if (e instanceof SpendError) return e.code;
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------- fixtures

function seedOperation(store: StrictStore, operationId: string, status: string, extra: Doc = {}, owner = A) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr', status,
    createdAtMs: T0 - 60_000, readyAtMs: T0 - 59_000, updatedAtMs: T0 - 60_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
    ...extra,
  });
}

const setStatus = (store: StrictStore, operationId: string, status: string, extra: Doc = {}) =>
  store.docs.set(`readingOperations/${operationId}`, { ...store.docs.get(`readingOperations/${operationId}`)!, status, ...extra });

const seedResult = (store: StrictStore, operationId: string) =>
  store.docs.set(`readingOperationResults/${operationId}`, { ownerUserId: A, operationId, readingType: 'coffee', resultId: RESULT_ID });

function seedEnergy(store: StrictStore, units: number) {
  const sourceRef = 'synthetic\0d211-coffee-lot';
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

function seedCommerce(store: StrictStore, units: number) {
  const rid = readingDocId(A);
  store.docs.set(`readingEntitlementBalances/${rid}`, { coffee: units, palm: 0, coffeePurchases: 1, palmPurchases: 0 });
  store.docs.set(`readingEntitlementLots/${rid}`, {
    items: [{ purchaseId: 'synthetic-d211-purchase', feature: 'coffee', remaining: units, units, refunded: false }],
  });
}

const commerceBalance = (store: StrictStore) => store.docs.get(`readingEntitlementBalances/${readingDocId(A)}`)?.coffee;
const energyOf = (store: StrictStore) => store.docs.get(`energyBalances/${balanceId(A)}`);

const deepStandIn: ProtectedRightAdapter = Object.freeze({
  adapterId: 'deep_tarot_pass' as const,
  supports: () => false,
  prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); },
  getHolding: async () => 0,
});

/** E-07 transition port TEST DOUBLE (operation document only). */
function transitionDouble(store: StrictStore): OperationTransitionPort {
  return {
    async prepareTransitionWithin(tx, input, apply) {
      const ref = store.collection('readingOperations').doc(input.operationId);
      const current = parseStoredRecord((await tx.get(ref)).data());
      if (!current || current.ownerUserId !== input.ownerUserId) throw new Error('transition_not_found');
      const next = apply(current);
      return Object.freeze({ next, apply: () => tx.set(ref, toStoredDocument(next)) });
    },
  };
}

const toReady = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'ready', resultId: RESULT_ID, failureCode: null, updatedAtMs: T0 });
const toFailed = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: T0 });

type WorldOptions = {
  credits?: 0 | 1 | 3;
  commerce?: number;
  energy?: number;
  firstFree?: boolean;
  weekly?: boolean;
  flag?: boolean;
};

async function world(opts: WorldOptions = {}) {
  const store = new StrictStore();
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  if (opts.credits) await ledger.grant({ ownerUserId: A, units: opts.credits, grantKey: 'g1' });
  if (opts.commerce) seedCommerce(store, opts.commerce);
  if (opts.energy) seedEnergy(store, opts.energy);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d211', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: opts.weekly ? new Set(['coffee']) : new Set(),
    adapters: [new FortunePackAdapter(ledger), new ReadingCommerceAdapter(store), deepStandIn],
    ...(opts.firstFree ? { firstFreePolicy: 'oncePerAccountPilot' as const } : {}),
    ...(opts.flag === false ? {} : { readingFlowSettlement: true }),
    // NO operationKindEvidence: the production proof decides the kind.
  };
  const port = createSpendOrchestrator(store, clock, deps);
  const flowSettle = createSpendReadingFlowSettle(store, clock, deps);
  const settle = bindPaidReadingSettlement(store, clock, ledger, flowSettle, transitionDouble(store));
  return { store, ledger, deps, port, flowSettle, settle };
}

async function reserved(opts: WorldOptions, n: number, expectedKind?: string) {
  const w = await world(opts);
  const operationId = op(n);
  seedOperation(w.store, operationId, 'waiting');
  const r = await w.port.reserve({ identityKey: A }, { operationId });
  if (expectedKind) expect(r.kind).toBe(expectedKind);
  setStatus(w.store, operationId, 'processing');
  return { ...w, operationId, decisionId: decisionIdFor(A, operationId), reserve: r };
}

const decisionOf = (store: StrictStore, decisionId: string) => store.docs.get(`spendDecisions/${decisionId}`);

// ---------------------------------------------------------------- kind proof / ownership

describe('D-211 — server-proven coffee kind (coffeeReadingKindProof) and ownership', () => {
  it('three-view V3 coffee is reserved WITHOUT any injected evidence; retired / legacy / missing contract → unsupported_kind; palm / soulmate → unsupported_reading; nothing written', async () => {
    const w = await world({ energy: 13 });
    seedOperation(w.store, op(1), 'waiting');
    seedOperation(w.store, op(2), 'waiting', { coffeeCaptureContract: 'four_view_v3' });
    seedOperation(w.store, op(3), 'waiting', { coffeeCaptureContract: null });
    seedOperation(w.store, op(4), 'waiting', { readingType: 'palm', coffeeCaptureContract: null });
    seedOperation(w.store, op(5), 'waiting', { readingType: 'soulmate', coffeeCaptureContract: null });
    const before = snapshot(w.store);
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(2) }))).toBe('unsupported_kind');
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(3) }))).toBe('unsupported_kind');
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(4) }))).toBe('unsupported_reading');
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(5) }))).toBe('unsupported_reading');
    expect(snapshot(w.store)).toBe(before);
    expect(await w.port.reserve({ identityKey: A }, { operationId: op(1) })).toMatchObject({ kind: 'energy', state: 'reserved' });
  });

  it('a client-declared kind (or any extra field) is refused; another uid\'s operation is not_found; nothing written', async () => {
    const w = await world({ energy: 13 });
    seedOperation(w.store, op(6), 'waiting', {}, B);
    seedOperation(w.store, op(7), 'waiting');
    const before = snapshot(w.store);
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(6) }))).toBe('not_found');
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(7), readingKind: 'coffee' }))).toBe('invalid_input');
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(7), kind: 'first_free' }))).toBe('invalid_input');
    expect(snapshot(w.store)).toBe(before);
  });

  it('a decision whose operation changed owner / contract after the reservation → corrupt_state on settle, nothing written', async () => {
    const s = await reserved({ energy: 13 }, 8, 'energy');
    seedResult(s.store, s.operationId);
    setStatus(s.store, s.operationId, 'processing', { coffeeCaptureContract: 'four_view_v3' });
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('corrupt_state');
    expect(snapshot(s.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- source order

describe('D-211 — PO §3 source order: first free → weekly free → fortune pack → reading commerce → energy', () => {
  it('first free coffee (ad-free) wins over everything', async () => {
    const s = await reserved({ firstFree: true, weekly: true, credits: 3, commerce: 2, energy: 13 }, 10, 'first_free');
    expect(s.reserve.adFree).toBe(true);
  });

  it('weekly free coffee (ad-free) when the first free right is used', async () => {
    const s = await reserved({ weekly: true, credits: 3, commerce: 2, energy: 13 }, 11, 'weekly_free');
    expect(s.reserve.adFree).toBe(true);
  });

  it('fortune pack has priority over reading commerce and energy (PROPOSED_PROTECTED_ORDER unchanged)', async () => {
    const s = await reserved({ credits: 3, commerce: 2, energy: 13 }, 12, 'protected');
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ adapterId: 'fortune_pack' });
    expect(commerceBalance(s.store)).toBe(2);
    expect(energyOf(s.store)).toMatchObject({ available: 13, reserved: 0 });
  });

  it('reading commerce has priority over energy (real registered adapter)', async () => {
    const s = await reserved({ commerce: 2, energy: 13 }, 13, 'protected');
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ adapterId: 'reading_commerce' });
    expect(commerceBalance(s.store)).toBe(1);
    expect(energyOf(s.store)).toMatchObject({ available: 13, reserved: 0 });
  });

  it('Oracle Energy when no free right and no protected right exists; insufficient → insufficient_energy, nothing written', async () => {
    const s = await reserved({ energy: 13 }, 14, 'energy');
    expect(energyOf(s.store)).toMatchObject({ available: 10, reserved: 3 });
    const poor = await world({ energy: 2 });
    seedOperation(poor.store, op(15), 'waiting');
    const before = snapshot(poor.store);
    expect(await code(poor.port.reserve({ identityKey: A }, { operationId: op(15) }))).toBe('insufficient_energy');
    expect(snapshot(poor.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- atomic settlement

describe('D-211 F4 — ready / failed transition and the decision settle in ONE transaction', () => {
  it('energy: ready → op ready + energy committed + decision committed + event, one commit; failed → released, energy back', async () => {
    const s = await reserved({ energy: 13 }, 20, 'energy');
    seedResult(s.store, s.operationId);
    const before = s.store.transactions;
    const next = await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    expect(next?.status).toBe('ready');
    expect(s.store.transactions - before).toBe(1);
    const paths = lastCommitPaths(s.store);
    expect(paths[0]).toBe(`readingOperations/${s.operationId}`);
    expect(paths).toContain(`energyReservations/${reservationIdFor(A, s.operationId)}`);
    expect(paths.slice(-2)).toEqual([`spendDecisions/${s.decisionId}`, `spendEvents/${spendEventIdFor(s.decisionId, 'commit')}`]);
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'committed', settledAtMs: T0, settlement: 'reading_flow' });
    expect(energyOf(s.store)).toMatchObject({ available: 10, reserved: 0 });
    // replay: no second decision write
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    expect(lastCommitPaths(s.store).some((p) => p.startsWith('spendDecisions/') || p.startsWith('spendEvents/'))).toBe(false);

    const f = await reserved({ energy: 13 }, 21, 'energy');
    const next2 = await f.settle({ ownerUserId: A, operationId: f.operationId, apply: toFailed, disposition: 'refund' });
    expect(next2?.status).toBe('failed');
    expect(decisionOf(f.store, f.decisionId)).toMatchObject({ state: 'released' });
    expect(energyOf(f.store)).toMatchObject({ available: 13, reserved: 0 });
  });

  it('first free / weekly free: ready → right consumed with the transition; failed → right released', async () => {
    for (const opts of [{ firstFree: true }, { weekly: true }] as WorldOptions[]) {
      const s = await reserved(opts, 22, opts.firstFree ? 'first_free' : 'weekly_free');
      seedResult(s.store, s.operationId);
      const before = s.store.transactions;
      await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
      expect(s.store.transactions - before).toBe(1);
      expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'committed' });
      expect(s.store.docs.get(`readingOperations/${s.operationId}`)).toMatchObject({ status: 'ready', resultId: RESULT_ID });
      if (opts.firstFree) expect(s.store.docs.get(`freeFirstReading/${firstFreeIdFor(A)}`)).toMatchObject({ state: 'consumed' });
      const f = await reserved(opts, 23);
      await f.settle({ ownerUserId: A, operationId: f.operationId, apply: toFailed, disposition: 'refund' });
      expect(decisionOf(f.store, f.decisionId)).toMatchObject({ state: 'released' });
    }
  });

  it('reading commerce: ready → hold kept + completed event with the transition; failed → lot / balance +1 and hold restored in the same commit', async () => {
    const s = await reserved({ commerce: 2 }, 24, 'protected');
    seedResult(s.store, s.operationId);
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'committed' });
    expect(commerceBalance(s.store)).toBe(1);
    const f = await reserved({ commerce: 2 }, 25, 'protected');
    expect(commerceBalance(f.store)).toBe(1);
    const before = f.store.transactions;
    await f.settle({ ownerUserId: A, operationId: f.operationId, apply: toFailed, disposition: 'refund' });
    expect(f.store.transactions - before).toBe(1);
    const paths = lastCommitPaths(f.store);
    expect(paths[0]).toBe(`readingOperations/${f.operationId}`);
    expect(paths).toContain(`readingEntitlementBalances/${readingDocId(A)}`);
    expect(decisionOf(f.store, f.decisionId)).toMatchObject({ state: 'released' });
    expect(commerceBalance(f.store)).toBe(2);
  });

  it('fortune pack: ready → credit consumed by the ledger + decision committed, one commit (D-210 path unchanged)', async () => {
    const s = await reserved({ credits: 3 }, 26, 'protected');
    seedResult(s.store, s.operationId);
    const before = s.store.transactions;
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' });
    expect(s.store.transactions - before).toBe(1);
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'committed' });
    expect(await s.ledger.availableCount(A)).toBe(2);
  });

  it('E-07 result relation: commit without the stored result → invalid_state; release after a stored result → invalid_state; nothing written', async () => {
    const s = await reserved({ energy: 13 }, 27, 'energy');
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('invalid_state');
    expect(snapshot(s.store)).toBe(before);
    seedResult(s.store, s.operationId);
    const mid = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toFailed, disposition: 'refund' }))).toBe('invalid_state');
    expect(snapshot(s.store)).toBe(mid);
  });

  it('no decision (existing flow): settlement returns null and writes nothing; without a transition port D-210 behaviour is unchanged', async () => {
    const w = await world({ energy: 13 });
    seedOperation(w.store, op(28), 'processing');
    seedResult(w.store, op(28));
    const before = snapshot(w.store);
    expect(await w.settle({ ownerUserId: A, operationId: op(28), apply: toReady, disposition: 'consume' })).toBeNull();
    expect(snapshot(w.store)).toBe(before);
    const legacy = bindPaidReadingSettlement(w.store, clock, w.ledger, w.flowSettle);
    const s = await reserved({ energy: 13 }, 29, 'energy');
    const legacyBound = bindPaidReadingSettlement(s.store, clock, s.ledger, s.flowSettle);
    seedResult(s.store, s.operationId);
    const mid = snapshot(s.store);
    expect(await legacyBound({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' })).toBeNull();
    expect(snapshot(s.store)).toBe(mid);
    expect(typeof legacy).toBe('function');
  });

  it('user port: commit of a reading-flow decision → settled_by_reading_flow (nothing written); release stays open', async () => {
    const s = await reserved({ energy: 13 }, 30, 'energy');
    setStatus(s.store, s.operationId, 'ready', { resultId: RESULT_ID });
    const before = snapshot(s.store);
    expect(await code(s.port.commit({ identityKey: A, operationId: s.operationId }))).toBe('settled_by_reading_flow');
    expect(snapshot(s.store)).toBe(before);
    setStatus(s.store, s.operationId, 'failed', { resultId: null });
    expect(await s.port.release({ identityKey: A, operationId: s.operationId })).toMatchObject({ state: 'released' });
    // an unflagged engine keeps the D-210 user-port commit
    const u = await reserved({ energy: 13, flag: false }, 31, 'energy');
    expect(decisionOf(u.store, u.decisionId)).not.toHaveProperty('settlement');
    setStatus(u.store, u.operationId, 'ready', { resultId: RESULT_ID });
    expect(await u.port.commit({ identityKey: A, operationId: u.operationId })).toMatchObject({ state: 'committed' });
  });
});

// ---------------------------------------------------------------- one reading, one payment

describe('D-211 Görev 2 / 3 — commit re-validation and a second reservation of the same reading', () => {
  it('gem debit added after the energy reservation: every commit path refuses (corrupt_state, decision stays reserved, never held); release returns the energy', async () => {
    const s = await reserved({ energy: 13 }, 40, 'energy');
    seedResult(s.store, s.operationId);
    setStatus(s.store, s.operationId, 'processing', { gemDebitId: 'synthetic-gem-debit-40' });
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('corrupt_state');
    expect(snapshot(s.store)).toBe(before);
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'reserved', heldAtMs: null });
    // user port (unflagged engine on the same store) refuses too
    const u = await reserved({ energy: 13, flag: false }, 41, 'energy');
    setStatus(u.store, u.operationId, 'ready', { resultId: RESULT_ID, gemDebitId: 'synthetic-gem-debit-41' });
    const mid = snapshot(u.store);
    expect(await code(u.port.commit({ identityKey: A, operationId: u.operationId }))).toBe('corrupt_state');
    expect(snapshot(u.store)).toBe(mid);
    expect(energyOf(u.store)).toMatchObject({ available: 10, reserved: 3 });
    setStatus(u.store, u.operationId, 'failed', { resultId: null });
    expect(await u.port.release({ identityKey: A, operationId: u.operationId })).toMatchObject({ state: 'released' });
    expect(energyOf(u.store)).toMatchObject({ available: 13, reserved: 0 });
    // the reading-flow refund releases too (gem never locks the energy)
    s.store.docs.delete(`readingOperationResults/${s.operationId}`);
    await s.settle({ ownerUserId: A, operationId: s.operationId, apply: toFailed, disposition: 'refund' });
    expect(decisionOf(s.store, s.decisionId)).toMatchObject({ state: 'released' });
    expect(energyOf(s.store)).toMatchObject({ available: 13, reserved: 0 });
  });

  it('fortune link / entitlement link / foreign energy reservation bound after the reservation: commit refused (user port and reading flow), nothing written', async () => {
    const cases: Array<[string, (store: StrictStore, operationId: string) => void, WorldOptions, string]> = [
      ['fortune link', (st, id) => st.docs.set(`readingCreditByOperation/${id}`, { creditId: 'x', ownerUserId: A }), { firstFree: true }, 'first_free'],
      ['entitlement link', (st, id) => st.docs.set(`readingEntitlementByOperation/${id}`, { holdId: 'x', ownerUserId: A }), { energy: 13 }, 'energy'],
      ['energy reservation', (st, id) => st.docs.set(`energyReservations/${reservationIdFor(A, id)}`, { state: 'reserved' }), { weekly: true }, 'weekly_free'],
    ];
    let n = 42;
    for (const [label, bind, opts, kind] of cases) {
      const s = await reserved({ ...opts, flag: false }, n++, kind);
      seedResult(s.store, s.operationId);
      bind(s.store, s.operationId);
      setStatus(s.store, s.operationId, 'ready', { resultId: RESULT_ID });
      const before = snapshot(s.store);
      expect(await code(s.port.commit({ identityKey: A, operationId: s.operationId })), label).toBe('corrupt_state');
      expect(snapshot(s.store), label).toBe(before);
      expect(decisionOf(s.store, s.decisionId), label).toMatchObject({ state: 'reserved' });
    }
    // reading flow: the entitlement link next to an energy decision (no fortune credit → transition port path)
    const f = await reserved({ energy: 13 }, 45, 'energy');
    seedResult(f.store, f.operationId);
    f.store.docs.set(`readingEntitlementByOperation/${f.operationId}`, { holdId: 'x', ownerUserId: A });
    const before = snapshot(f.store);
    expect(await code(f.settle({ ownerUserId: A, operationId: f.operationId, apply: toReady, disposition: 'consume' }))).toBe('corrupt_state');
    expect(snapshot(f.store)).toBe(before);
  });

  it('reserve refuses an older energy reservation of the operation (no second source), nothing written', async () => {
    const w = await world({ firstFree: true, energy: 13 });
    seedOperation(w.store, op(46), 'waiting');
    w.store.docs.set(`energyReservations/${reservationIdFor(A, op(46))}`, { state: 'reserved' });
    const before = snapshot(w.store);
    expect(await code(w.port.reserve({ identityKey: A }, { operationId: op(46) }))).toBe('corrupt_state');
    expect(snapshot(w.store)).toBe(before);
  });

  it('second reservation of the same (identity, operation): the same decision replays (no write); a released decision is never re-reserved; a changed cost table → replay_mismatch', async () => {
    const s = await reserved({ energy: 13 }, 47, 'energy');
    setStatus(s.store, s.operationId, 'waiting');
    const before = snapshot(s.store);
    expect(await s.port.reserve({ identityKey: A }, { operationId: s.operationId })).toMatchObject({ kind: 'energy', replayed: true });
    expect(snapshot(s.store)).toBe(before);
    expect(energyOf(s.store)).toMatchObject({ available: 10, reserved: 3 });
    const other = createSpendOrchestrator(s.store, clock, {
      ...s.deps, costTable: { version: 'synthetic-d211-b', energyCost: () => 3 },
    });
    expect(await code(other.reserve({ identityKey: A }, { operationId: s.operationId }))).toBe('replay_mismatch');
    expect(snapshot(s.store)).toBe(before);
    await s.port.release({ identityKey: A, operationId: s.operationId });
    const released = snapshot(s.store);
    expect(await s.port.reserve({ identityKey: A }, { operationId: s.operationId })).toMatchObject({ state: 'released', replayed: true });
    expect(snapshot(s.store)).toBe(released);
  });
});

// ---------------------------------------------------------------- failed / ambiguous / deletion

describe('D-211 — failed and ambiguous readings, deletion barrier', () => {
  it('ambiguous: processing → user release invalid_state; held decision → reading flow reservation_held; operation gone → operation_gone + held (no refund, no consumption)', async () => {
    const s = await reserved({ energy: 13 }, 50, 'energy');
    const before = snapshot(s.store);
    expect(await code(s.port.release({ identityKey: A, operationId: s.operationId }))).toBe('invalid_state');
    expect(snapshot(s.store)).toBe(before);
    s.store.docs.set(`spendDecisions/${s.decisionId}`, { ...decisionOf(s.store, s.decisionId)!, state: 'held_unknown', heldAtMs: T0 });
    seedResult(s.store, s.operationId);
    const held = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('reservation_held');
    expect(snapshot(s.store)).toBe(held);
    const g = await reserved({ energy: 13 }, 51, 'energy');
    g.store.docs.delete(`readingOperations/${g.operationId}`);
    expect(await code(g.port.release({ identityKey: A, operationId: g.operationId }))).toBe('operation_gone');
    expect(decisionOf(g.store, g.decisionId)).toMatchObject({ state: 'held_unknown' });
    expect(energyOf(g.store)).toMatchObject({ available: 10, reserved: 3 });
  });

  it('deletion barrier: reserve, reading-flow settlement and user port write nothing', async () => {
    const s = await reserved({ energy: 13 }, 52, 'energy');
    seedResult(s.store, s.operationId);
    seedOperation(s.store, op(53), 'waiting');
    s.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(s.store);
    expect(await code(s.settle({ ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume' }))).toBe('account_deleted');
    expect(await code(s.port.release({ identityKey: A, operationId: s.operationId }))).toBe('account_deleted');
    expect(await code(s.port.reserve({ identityKey: A }, { operationId: op(53) }))).toBe('account_deleted');
    expect(snapshot(s.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- reading commerce registration

describe('D-211 — reading_commerce adapter registered (fortune-pack precedent)', () => {
  it('a direct ReadingCommerceAdapter instance is a registered real adapter; a plain look-alike is not', () => {
    const store = new StrictStore();
    expect(isRegisteredAdapterInstance(new ReadingCommerceAdapter(store))).toBe(true);
    expect(isRegisteredAdapterInstance({ ...new ReadingCommerceAdapter(store) })).toBe(false);
  });

  it('simulated production context: reading_commerce reserve → commit and reserve → release with the real registered adapter', async () => {
    vi.resetModules();
    const pra = await import('../src/energy/orchestrator/protected-right-adapter.js');
    const adapters = await import('../src/energy/orchestrator/adapters/index.js');
    const orch = await import('../src/energy/orchestrator/spend-orchestrator.js');
    const energyModule = await import('../src/energy/energy-ledger.js');
    const creditModule = await import('../src/reading/reading-credit-ledger.js');
    // deep_tarot_pass has NO registered class in src (reported); a test-local class stands in for it.
    class DeepStub implements ProtectedRightAdapter {
      readonly adapterId = 'deep_tarot_pass' as const;
      supports() { return false; }
      async prepareReserve() { return null; }
      async prepareSettle(): Promise<never> { throw new Error('deep_stub_called'); }
      async getHolding() { return 0; }
    }
    pra.registerAdapterClass('deep_tarot_pass', DeepStub);
    const store = new StrictStore();
    seedCommerce(store, 2);
    const deps = {
      energyLedger: new energyModule.FirestoreEnergyLedger(store, clock),
      costTable: { version: 'synthetic-d211', energyCost: (k: string) => (k === 'coffee' ? 3 : null) },
      weeklyFreeKinds: new Set<string>(),
      adapters: [
        new adapters.FortunePackAdapter(new creditModule.FirestoreReadingCreditLedger(store, clock)),
        new adapters.ReadingCommerceAdapter(store),
        new DeepStub(),
      ],
    };
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    const port = orch.createSpendOrchestrator(store, clock, deps);
    seedOperation(store, op(60), 'waiting');
    seedOperation(store, op(61), 'waiting');
    expect(await port.reserve({ identityKey: A }, { operationId: op(60) })).toMatchObject({ kind: 'protected' });
    expect(await port.reserve({ identityKey: A }, { operationId: op(61) })).toMatchObject({ kind: 'protected' });
    expect(commerceBalance(store)).toBe(0);
    setStatus(store, op(60), 'ready', { resultId: RESULT_ID });
    expect(await port.commit({ identityKey: A, operationId: op(60) })).toMatchObject({ state: 'committed' });
    setStatus(store, op(61), 'failed');
    expect(await port.release({ identityKey: A, operationId: op(61) })).toMatchObject({ state: 'released' });
    expect(commerceBalance(store)).toBe(1);
    // without a registered deep_tarot_pass class the production factory still refuses
    vi.resetModules();
    const orch2 = await import('../src/energy/orchestrator/spend-orchestrator.js');
    const adapters2 = await import('../src/energy/orchestrator/adapters/index.js');
    const energy2 = await import('../src/energy/energy-ledger.js');
    expect(await code(() => orch2.createSpendOrchestrator(store, clock, {
      ...deps, energyLedger: new energy2.FirestoreEnergyLedger(store, clock),
      adapters: [deps.adapters[0], new adapters2.ReadingCommerceAdapter(store), new DeepStub()],
    }))).toBe('adapters_not_configured');
  });
});
