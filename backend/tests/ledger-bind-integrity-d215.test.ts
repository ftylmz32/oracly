/**
 * D-215 KOL A — ledger binding integrity (P2-1) and the legacy consume()
 * account-deletion barrier (P2-2).
 *
 * P2-1: a bound credit is `legacy` ONLY when link bind and credit bind are both
 * present, equal, well-formed (64 hex), not the spend bind, and no spend
 * decision document exists. Anything else (`ambiguous`, `spend`) is refused by
 * every legacy entry, nothing written. Real independent credits: unchanged.
 * P2-2: consume() reads the deletion barrier FIRST; a deleted / deleting owner
 * gets no write.
 *
 * LOCAL ONLY: in-memory MOCK stores (StrictStore serialized; RacingStore an
 * optimistic-concurrency model, not Firestore). No provider, no route, no
 * production data, no migration, no bulk refund.
 */
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { FortunePackAdapter } from '../src/energy/orchestrator/adapters/index.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { createOperationTransitionPort, FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { bindPaidReadingSettlement, holdUnknownPaidReading } from '../src/reading/paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { ReadingCreditUnavailableError } from '../src/reading/reading-credit-policy.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:d215-bind-owner';
const T0 = Date.parse('2026-12-12T09:00:00Z');
const RESULT_ID = 'result-d215-0001';
const op = (n: number) => n.toString(16).padStart(32, 'e');

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readonly commits: Write[][] = [];
  readonly txReads: string[][] = [];
  readAfterWrite = 0;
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
    const self = this;
    return {
      doc: (id: string) => this.ref(`${name}/${id}`),
      where: (field: string, _op: '==', value: unknown) => ({
        async get() {
          const docs = [...self.docs.entries()]
            .filter(([p, d]) => p.startsWith(`${name}/`) && d[field] === value)
            .map(([p, d]) => ({ id: p.slice(name.length + 1), ref: self.ref(p), data: () => structuredClone(d) }));
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      }),
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  protected async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const writes: Write[] = [];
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
      set: (ref, data) => { writes.push({ op: 'set', path: path(ref), data: structuredClone(data) }); },
      update: (ref, data) => { writes.push({ op: 'update', path: path(ref), data: structuredClone(data) }); },
      delete: (ref) => { writes.push({ op: 'delete', path: path(ref) }); },
    };
    this.txReads.push(reads);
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

/** OPTIMISTIC-CONCURRENCY MOCK: concurrent transactions; a stale read re-runs the callback; one winner per conflict. */
class RacingStore extends StrictStore {
  private readonly versions = new Map<string, number>();

  override runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return this.optimistic(fn, 0);
  }

  private async optimistic<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>, attempt: number): Promise<T> {
    const reads = new Map<string, number>();
    const writes: Write[] = [];
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (ref) => {
        if (writes.length > 0) throw new Error(SDK_READ_AFTER_WRITE);
        await new Promise((r) => setTimeout(r, 0));
        const p = path(ref);
        reads.set(p, this.versions.get(p) ?? 0);
        const data = this.docs.get(p);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
      set: (ref, data) => { writes.push({ op: 'set', path: path(ref), data: structuredClone(data) }); },
      update: (ref, data) => { writes.push({ op: 'update', path: path(ref), data: structuredClone(data) }); },
      delete: (ref) => { writes.push({ op: 'delete', path: path(ref) }); },
    };
    const result = await fn(tx);
    if ([...reads].some(([p, v]) => (this.versions.get(p) ?? 0) !== v)) {
      if (attempt >= 8) throw new Error('aborted_too_often');
      return this.optimistic(fn, attempt + 1);
    }
    for (const w of writes) {
      this.versions.set(w.path, (this.versions.get(w.path) ?? 0) + 1);
      if (w.op === 'delete') this.docs.delete(w.path);
      else if (w.op === 'set') this.docs.set(w.path, w.data!);
      else this.docs.set(w.path, { ...(this.docs.get(w.path) ?? {}), ...w.data });
    }
    this.commits.push(writes);
    return result;
  }
}

// ---------------------------------------------------------------- fixtures

function seedOperation(store: StrictStore, operationId: string) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: A, readingType: 'coffee', language: 'tr', status: 'processing',
    createdAtMs: T0 - 60_000, readyAtMs: T0 - 59_000, updatedAtMs: T0 - 60_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null,
  });
}
const seedResult = (store: StrictStore, operationId: string) =>
  store.docs.set(`readingOperationResults/${operationId}`, { ownerUserId: A, operationId, readingType: 'coffee', resultId: RESULT_ID });
const toReady = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'ready', resultId: RESULT_ID, failureCode: null, updatedAtMs: T0 });
const toFailed = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: T0 });

async function world(store: StrictStore = new StrictStore()) {
  let nowMs = T0;
  const clock = { now: () => new Date(nowMs) };
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  await ledger.grant({ ownerUserId: A, units: 3, grantKey: 'd215-g1' });
  return { store, ledger, clock, setNow: (ms: number) => { nowMs = ms; } };
}
type World = Awaited<ReturnType<typeof world>>;

/** A real independent credit: reserveForCreate (equal, well-formed binds; no spend decision). */
async function legacyReserved(w: World, n: number, held = false) {
  const operationId = op(n);
  seedOperation(w.store, operationId);
  await w.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: `legacy-${n}`, proposedOperationId: operationId });
  if (held) await w.ledger.holdUnknown({ ownerUserId: A, operationId });
  return operationId;
}

const linkPath = (operationId: string) => `readingCreditByOperation/${operationId}`;
const creditPathOf = (s: StrictStore, operationId: string) => `readingCredits/${s.docs.get(linkPath(operationId))!.creditId as string}`;
const patch = (s: StrictStore, path: string, fields: Doc) => s.docs.set(path, { ...s.docs.get(path)!, ...fields });
const snapshot = (s: StrictStore) => JSON.stringify([...s.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
const lastWrites = (s: StrictStore) => s.commits.at(-1)!.map((x) => `${x.op}:${x.path.split('/')[0]}`);

/** Corruptions that make a binding AMBIGUOUS (or spend through a decision document). */
const CORRUPTIONS: Array<[string, (s: StrictStore, operationId: string) => void]> = [
  ['link bind missing', (s, id) => patch(s, linkPath(id), { bindId: null })],
  ['credit bind missing', (s, id) => patch(s, creditPathOf(s, id), { bindId: null })],
  ['link bind ≠ credit bind', (s, id) => patch(s, linkPath(id), { bindId: 'b'.repeat(64) })],
  ['malformed binds (equal, not 64 hex)', (s, id) => {
    patch(s, linkPath(id), { bindId: 'not-a-bind' });
    patch(s, creditPathOf(s, id), { bindId: 'not-a-bind' });
  }],
  ['independent binds but a spend decision document exists', (s, id) =>
    s.docs.set(`spendDecisions/${decisionIdFor(A, id)}`, { identityKey: A, operationId: id, state: 'reserved' })],
];

type Entry = Readonly<{ name: string; call: () => Promise<unknown>; reconcile?: true }>;

function legacyEntries(w: World, operationId: string): Entry[] {
  const L = w.ledger;
  const input = { ownerUserId: A, operationId };
  return [
    { name: 'settleHeldFromEvidence(consume)', call: () => L.settleHeldFromEvidence({ ...input, decision: 'consume' }) },
    { name: 'settleHeldFromEvidence(refund)', call: () => L.settleHeldFromEvidence({ ...input, decision: 'refund' }) },
    { name: 'settleHeldFromEvidence(unknown)', call: () => L.settleHeldFromEvidence({ ...input, decision: 'unknown' }) },
    { name: 'resolveHeld(consume)', call: () => L.resolveHeld({ ...input, decision: 'consume' }) },
    { name: 'resolveHeld(refund)', call: () => L.resolveHeld({ ...input, decision: 'refund' }) },
    { name: 'settleOperation(consume)', call: () => L.settleOperation(input, toReady, 'consume') },
    { name: 'settleOperation(refund)', call: () => L.settleOperation(input, toFailed, 'refund') },
    { name: 'settleOperation(hold)', call: () => L.settleOperation(input, (c) => c, 'hold') },
    { name: 'consume', call: () => L.consume(input) },
    { name: 'refund', call: () => L.refund(input) },
    { name: 'releaseReservation', call: () => L.releaseReservation({ ...input, idempotencyKey: 'd215-release' }) },
    { name: 'holdUnknown', call: () => L.holdUnknown(input) },
    { name: 'reconcileOperation', call: () => L.reconcileOperation(input), reconcile: true },
  ];
}

/** resolveHeld refuses a non-held credit on its state before the bind check; every other entry refuses on the bind. */
async function expectAllRefused(w: World, operationId: string, rounds = 2) {
  const before = snapshot(w.store);
  for (let round = 0; round < rounds; round++) {
    for (const entry of legacyEntries(w, operationId)) {
      const label = `${entry.name} (round ${round + 1})`;
      if (entry.reconcile) {
        expect(await entry.call(), label).toEqual({ disposition: 'still_unknown', changed: false });
      } else {
        await expect(entry.call(), label).rejects.toBeInstanceOf(ReadingCreditUnavailableError);
      }
      expect(snapshot(w.store), label).toBe(before);
    }
  }
}

// ================================================================ P2-1 — ambiguous bindings are never independent credits

describe('D-215 P2-1 — corrupt / contradictory / missing bindings are never treated as independent credits', () => {
  for (const state of ['reserved', 'held'] as const) {
    for (const [label, corrupt] of CORRUPTIONS) {
      it(`${state} credit, ${label}: every legacy entry refused (reconcile still_unknown), nothing written, repeat identical`, async () => {
        const w = await world();
        const operationId = await legacyReserved(w, 10, state === 'held');
        corrupt(w.store, operationId);
        await expectAllRefused(w, operationId);
        expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
        expect(w.store.readAfterWrite).toBe(0);
      });
    }
  }

  it('ambiguous credit with a stored result and long past due: reconcile writes nothing (no consume, no refund)', async () => {
    for (const withResult of [true, false]) {
      const w = await world();
      const operationId = await legacyReserved(w, 11, true);
      patch(w.store, linkPath(operationId), { bindId: 'b'.repeat(64) });
      if (withResult) seedResult(w.store, operationId);
      w.setNow(T0 + 30 * 24 * 3_600_000);
      const before = snapshot(w.store);
      expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId })).toEqual({ disposition: 'still_unknown', changed: false });
      expect(snapshot(w.store)).toBe(before);
    }
  });

  it('operation gone + consumed ambiguous credit + no evidence: the owner sweep never returns it', async () => {
    const w = await world();
    const operationId = await legacyReserved(w, 12);
    patch(w.store, creditPathOf(w.store, operationId), { state: 'consumed', bindId: null });
    w.store.docs.delete(`readingOperations/${operationId}`);
    const creditPath = creditPathOf(w.store, operationId);
    await w.ledger.listOpenPaidOperations(A);
    expect(w.store.docs.get(creditPath)).toMatchObject({ state: 'consumed' });
    expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
    expect(w.store.docs.has(`readingCreditRecoveries/${operationId}`)).toBe(false);
  });

  it('spend-path Within writers also refuse an ambiguous binding (existing bindId equality checks), nothing written', async () => {
    for (const [label, corrupt] of CORRUPTIONS.slice(0, 4)) {
      for (const held of [false, true]) {
        const w = await world();
        const operationId = await legacyReserved(w, 14, held);
        const original = w.store.docs.get(linkPath(operationId))!.bindId as string;
        corrupt(w.store, operationId);
        const candidates = new Set([original, w.store.docs.get(linkPath(operationId))!.bindId, w.store.docs.get(creditPathOf(w.store, operationId))!.bindId]
          .filter((b): b is string => typeof b === 'string'));
        const before = snapshot(w.store);
        for (const bindId of candidates) {
          const within = held
            ? (tx: FirestoreTransactionLike) => w.ledger.prepareControlledRefundWithin(tx, { ownerUserId: A, operationId, bindId, now: T0 })
            : (tx: FirestoreTransactionLike) => w.ledger.prepareReleaseReservedWithin(tx, { ownerUserId: A, operationId, bindId, now: T0 });
          await expect(w.store.runTransaction(async (tx) => (await within(tx)).apply()), `${label} / ${bindId}`)
            .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
          expect(snapshot(w.store)).toBe(before);
        }
      }
    }
  });

  it('race (optimistic MOCK): concurrent legacy consume ↔ refund on an ambiguous credit → both refused, nothing written', async () => {
    for (const first of ['consume', 'refund'] as const) {
      const w = await world(new RacingStore());
      const operationId = await legacyReserved(w, 13);
      patch(w.store, linkPath(operationId), { bindId: 'b'.repeat(64) });
      const before = snapshot(w.store);
      const consume = () => w.ledger.consume({ ownerUserId: A, operationId });
      const refund = () => w.ledger.refund({ ownerUserId: A, operationId });
      const settled = await Promise.allSettled(first === 'consume' ? [consume(), refund()] : [refund(), consume()]);
      for (const s of settled) {
        expect(s.status).toBe('rejected');
        expect((s as PromiseRejectedResult).reason).toBeInstanceOf(ReadingCreditUnavailableError);
      }
      expect(snapshot(w.store)).toBe(before);
    }
  });
});

// ================================================================ P2-1 — real independent credits unchanged

describe('D-215 P2-1 — real independent credits (equal well-formed binds, no decision): behaviour and writes unchanged', () => {
  it('consume / releaseReservation / holdUnknown → resolveHeld(refund): same write lists; the decision document is read before any write', async () => {
    const w = await world();
    const consumed = await legacyReserved(w, 20);
    await w.ledger.consume({ ownerUserId: A, operationId: consumed });
    expect(lastWrites(w.store)).toEqual(['set:readingCredits', 'set:readingCreditEvents']);
    // P2-2 + P2-1 reads, all before the writes: barrier → link → credit → spend decision.
    expect(w.store.txReads.at(-1)!.map((p) => p.split('/')[0])).toEqual([
      ACCOUNT_DELETION_RECEIPTS, 'readingCreditByOperation', 'readingCredits', 'spendDecisions',
    ]);

    const released = await legacyReserved(w, 21);
    await w.ledger.releaseReservation({ ownerUserId: A, operationId: released, idempotencyKey: 'x' });
    expect(lastWrites(w.store)).toEqual([
      'set:readingCreditFences', 'set:readingCredits', 'set:readingCreditPools',
      'delete:readingCreditBinds', 'delete:readingCreditByOperation', 'set:readingCreditEvents',
    ]);

    const held = await legacyReserved(w, 22, true);
    expect(w.store.docs.get(creditPathOf(w.store, held))).toMatchObject({ state: 'held_unknown', heldAtMs: T0 });
    await w.ledger.resolveHeld({ ownerUserId: A, operationId: held, decision: 'refund' });
    expect(lastWrites(w.store)).toEqual([
      'set:readingCreditFences', 'set:readingCredits', 'set:readingCreditPools',
      'delete:readingCreditBinds', 'delete:readingCreditByOperation', 'set:readingCreditEvents',
    ]);
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('settleOperation(consume) and E-07 reconcile (not_due → refunded; result → consumed) unchanged', async () => {
    const w = await world();
    const settled = await legacyReserved(w, 23);
    seedResult(w.store, settled);
    expect(await w.ledger.settleOperation({ ownerUserId: A, operationId: settled }, toReady, 'consume')).toMatchObject({ status: 'ready' });
    const writes = lastWrites(w.store);
    expect(writes.slice(0, 2)).toEqual(['set:readingCredits', 'set:readingCreditEvents']);
    expect(writes.at(-1)).toBe('set:readingOperations');

    const due = await legacyReserved(w, 24, true);
    expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId: due })).toMatchObject({ disposition: 'not_due' });
    w.setNow(T0 + 31 * 60_000);
    expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId: due })).toMatchObject({ disposition: 'refunded', changed: true });
    expect(w.store.docs.get(`readingCreditFences/${due}`)).toMatchObject({ reason: 'reconcile_refund' });

    const delivered = await legacyReserved(w, 25, true);
    seedResult(w.store, delivered);
    expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId: delivered })).toMatchObject({ disposition: 'consumed', changed: true });
    expect(w.store.readAfterWrite).toBe(0);
  });
});

// ================================================================ P2-2 — consume() deletion barrier

describe('D-215 P2-2 — legacy consume() applies the account-deletion barrier first', () => {
  it('barrier present → AccountDeletedError, nothing written; repeated calls identical', async () => {
    const w = await world();
    const operationId = await legacyReserved(w, 30);
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(w.store);
    for (let i = 0; i < 2; i++) {
      await expect(w.ledger.consume({ ownerUserId: A, operationId })).rejects.toBeInstanceOf(AccountDeletedError);
      expect(snapshot(w.store)).toBe(before);
      // The barrier is the FIRST (and only) read of the refused transaction.
      expect(w.store.txReads.at(-1)).toEqual([`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`]);
    }
    expect(w.store.docs.get(creditPathOf(w.store, operationId))).toMatchObject({ state: 'reserved' });
  });

  it('no barrier → legacy consume unchanged; a repeat is the existing no-write replay', async () => {
    const w = await world();
    const operationId = await legacyReserved(w, 31);
    await w.ledger.consume({ ownerUserId: A, operationId });
    expect(lastWrites(w.store)).toEqual(['set:readingCredits', 'set:readingCreditEvents']);
    const before = snapshot(w.store);
    const commits = w.store.commits.length;
    await w.ledger.consume({ ownerUserId: A, operationId });
    expect(snapshot(w.store)).toBe(before);
    expect(w.store.commits.slice(commits).flat()).toEqual([]);
  });

  it('barrier committed before the consume transaction → consume refused (sequential order)', async () => {
    const w = await world();
    const operationId = await legacyReserved(w, 32);
    await w.store.runTransaction(async (tx) => {
      tx.set(w.store.ref(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`), { status: 'deleting' });
    });
    const before = snapshot(w.store);
    await expect(w.ledger.consume({ ownerUserId: A, operationId })).rejects.toBeInstanceOf(AccountDeletedError);
    expect(snapshot(w.store)).toBe(before);
  });

  it('race (optimistic MOCK): barrier write ↔ consume → never a consume after the barrier committed', async () => {
    for (const first of ['barrier', 'consume'] as const) {
      const w = await world(new RacingStore());
      const operationId = await legacyReserved(w, 33);
      const barrierPath = `${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`;
      const barrier = () => w.store.runTransaction(async (tx) => {
        await tx.get(w.store.ref(barrierPath));
        tx.set(w.store.ref(barrierPath), { status: 'deleting' });
      });
      const consume = () => w.ledger.consume({ ownerUserId: A, operationId });
      const [a, b] = await Promise.allSettled(first === 'barrier' ? [barrier(), consume()] : [consume(), barrier()]);
      const consumeResult = first === 'barrier' ? b : a;
      expect(w.store.docs.has(barrierPath)).toBe(true);
      const barrierCommit = w.store.commits.findIndex((c) => c.some((x) => x.path === barrierPath));
      const consumeCommit = w.store.commits.findIndex((c) => c.some((x) => x.path === creditPathOf(w.store, operationId)
        && x.data?.state === 'consumed'));
      if (consumeResult.status === 'fulfilled') {
        // The consume serialized BEFORE the barrier (its barrier read was not stale).
        expect(consumeCommit).toBeGreaterThanOrEqual(0);
        expect(consumeCommit).toBeLessThan(barrierCommit);
      } else {
        expect((consumeResult as PromiseRejectedResult).reason).toBeInstanceOf(AccountDeletedError);
        expect(consumeCommit).toBe(-1);
        expect(w.store.docs.get(creditPathOf(w.store, operationId))).toMatchObject({ state: 'reserved' });
      }
    }
  });
});

// ================================================================ P2-1 — spend settlement paths refuse an ambiguous credit (open risk 1)

const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

const settlementStandIn = (adapterId: 'reading_commerce' | 'deep_tarot_pass'): ProtectedRightAdapter => Object.freeze({
  adapterId, supports: () => false, prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); }, getHolding: async () => 0,
});

/** The REAL spend settlement parts on the same store / ledger / clock. */
function spendPaths(w: World) {
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(w.store, w.clock),
    costTable: { version: 'synthetic-d215', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [new FortunePackAdapter(w.ledger), settlementStandIn('reading_commerce'), settlementStandIn('deep_tarot_pass')],
    protectedOrder: { coffee: ['fortune_pack'] },
    operationKindEvidence: coffeeV3Evidence,
  };
  const port = createSpendOrchestrator(w.store, w.clock, deps);
  const flowSettle = createSpendReadingFlowSettle(w.store, w.clock, deps);
  const transition = createOperationTransitionPort(new FirestoreReadingOperationRepository(w.store));
  const settle = bindPaidReadingSettlement(w.store, w.clock, w.ledger, flowSettle, transition);
  const hold = (operationId: string) => holdUnknownPaidReading(w.store, w.clock, w.ledger, flowSettle, { ownerUserId: A, operationId });
  return { port, settle, hold };
}

/** A spend-decision fortune credit (real reserve), operation processing, provider stage unknown. */
async function spendReserved(w: World, paths: ReturnType<typeof spendPaths>, n: number, held: boolean) {
  const operationId = op(n);
  seedOperation(w.store, operationId);
  patch(w.store, `readingOperations/${operationId}`, { status: 'waiting', coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT });
  await paths.port.reserve({ identityKey: A }, { operationId });
  patch(w.store, `readingOperations/${operationId}`, { status: 'processing', executionStartedAtMs: T0 - 30_000 });
  w.store.docs.set(`readingProviderStages/${operationId}`, { operationId, ownerUserId: A, state: 'provider_outcome_unknown', attemptCount: 1 });
  if (held) expect(await paths.hold(operationId)).toBe('held');
  return operationId;
}

/** Every spend settlement path on the credit of `operationId`: each must be REFUSED, nothing written. */
async function expectSpendPathsRefuse(w: World, paths: ReturnType<typeof spendPaths>, operationId: string, label: string) {
  w.store.docs.set(`readingProviderStages/${operationId}`, { operationId, ownerUserId: A, state: 'provider_outcome_unknown', attemptCount: 1 });
  seedResult(w.store, operationId); // completion / consume needs its delivery proof
  const before = snapshot(w.store);
  const attempts: Array<[string, () => Promise<unknown>]> = [
    ['settle consume (completion)', () => paths.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' })],
    ['settle refund', () => paths.settle({ ownerUserId: A, operationId, apply: toFailed, disposition: 'refund' })],
    ['holdUnknownPaidReading', () => paths.hold(operationId)],
  ];
  for (const [name, call] of attempts) {
    const outcome = await call().then(
      (value) => ({ status: 'fulfilled' as const, value }),
      (reason: unknown) => ({ status: 'rejected' as const, reason }),
    );
    expect(outcome.status, `${label} / ${name}: ${JSON.stringify(outcome)}`).toBe('rejected');
    expect(snapshot(w.store), `${label} / ${name}`).toBe(before);
  }
  const credit = w.store.docs.get(creditPathOf(w.store, operationId));
  expect(credit?.state === 'consumed' || credit?.state === 'available').toBe(false);
  expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
  expect(w.store.readAfterWrite).toBe(0);
}

describe('D-215 P2-1 — the spend settlement paths refuse an ambiguous fortune credit (no consume, no refund)', () => {
  // Independent-origin credit (no spend decision) made ambiguous: "no decision + fortune credit",
  // and the 5th corruption "a spend decision document exists" (malformed → corrupt).
  for (const state of ['reserved', 'held'] as const) {
    for (const [label, corrupt] of CORRUPTIONS) {
      it(`no decision / fake decision, ${state}, ${label}: settle consume, settle refund, holdUnknownPaidReading → refused, nothing written`, async () => {
        const w = await world();
        const paths = spendPaths(w);
        const operationId = await legacyReserved(w, 40, state === 'held');
        patch(w.store, `readingOperations/${operationId}`, { coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT });
        corrupt(w.store, operationId);
        await expectSpendPathsRefuse(w, paths, operationId, label);
      });
    }
  }

  // Spend-origin credit whose binding was corrupted: the decision ref no longer matches the link
  // (or the credit) bind → refused by the settlement read phases.
  const SPEND_CORRUPTIONS: Array<[string, (s: StrictStore, operationId: string) => void]> = [
    ['link bind missing', (s, id) => patch(s, linkPath(id), { bindId: null })],
    ['credit bind missing', (s, id) => patch(s, creditPathOf(s, id), { bindId: null })],
    ['link bind ≠ decision ref', (s, id) => patch(s, linkPath(id), { bindId: 'b'.repeat(64) })],
    ['credit bind ≠ decision ref', (s, id) => patch(s, creditPathOf(s, id), { bindId: 'b'.repeat(64) })],
    ['both binds replaced (equal, not the decision ref)', (s, id) => {
      patch(s, linkPath(id), { bindId: 'b'.repeat(64) });
      patch(s, creditPathOf(s, id), { bindId: 'b'.repeat(64) });
    }],
    ['malformed binds', (s, id) => {
      patch(s, linkPath(id), { bindId: 'not-a-bind' });
      patch(s, creditPathOf(s, id), { bindId: 'not-a-bind' });
    }],
  ];
  for (const held of [false, true]) {
    for (const [label, corrupt] of SPEND_CORRUPTIONS) {
      it(`spend decision, ${held ? 'held' : 'reserved'}, ${label}: settle consume, settle refund, holdUnknownPaidReading → refused, nothing written`, async () => {
        const w = await world();
        const paths = spendPaths(w);
        const operationId = await spendReserved(w, paths, 41, held);
        corrupt(w.store, operationId);
        await expectSpendPathsRefuse(w, paths, operationId, label);
      });
    }
  }
});
