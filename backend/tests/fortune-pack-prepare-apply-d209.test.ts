/**
 * D-209 — fortune pack prepare / apply (reading-credit-ledger), the real
 * `fortune_pack` adapter, and the paid reading settlement (one transaction:
 * ledger consume / refund + operation transition + spend decision).
 *
 * LOCAL ONLY: in-memory strict store (refuses a read after a write with the
 * SDK message), synthetic owners / credits, a SYNTHETIC orchestrator read
 * phase. No Firestore, no emulator, no route, no production data.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FortunePackAdapter, ProtectedAdapterError, createFortunePackAdapter } from '../src/energy/orchestrator/adapters/index.js';
import {
  isIssuedProtectedHold,
  isIssuedProtectedSettle,
  isRegisteredAdapterInstance,
} from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, SpendError, spendTestContextActive } from '../src/energy/orchestrator/spend-decision-model.js';
import { parseStoredRecord, toStoredDocument, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import {
  fortunePackBindIdFor,
  PaidReadingSettlementPhaseError,
  settlePaidReading,
  type OrchestratorSettlePrepare,
} from '../src/reading/paid-reading-settlement.js';
import { DEFAULT_READING_ADMISSION_LIMITS, readingAdmissionRefs } from '../src/reading/reading-admission.js';
import { ReadingFencedError } from '../src/reading/reading-credit-fence.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { ReadingCreditRequiredError, ReadingCreditUnavailableError } from '../src/reading/reading-credit-policy.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:fortune-owner-a';
const B = 'sub:fortune-owner-b';
const T0 = Date.parse('2026-12-09T09:00:00Z');
const clock = { now: () => new Date(T0) };
const op = (n: number) => n.toString(16).padStart(32, 'c');
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const RESULT_ID = 'result-d209-0001';

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

// ---------------------------------------------------------------- strict store

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readonly commits: Write[][] = [];
  readonly reads: string[][] = [];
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
    const reads: string[] = [];
    this.reads.push(reads);
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: (ref) => {
        if (writes.length > 0) throw new Error(SDK_READ_AFTER_WRITE);
        reads.push(path(ref));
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

function cloneStore(src: StrictStore): StrictStore {
  const out = new StrictStore();
  for (const [k, v] of src.docs) out.docs.set(k, structuredClone(v));
  return out;
}

/** Audit event ids are random: compared by content under one placeholder path. */
const norm = (writes: Write[]) =>
  writes.map((w) => (w.path.startsWith('readingCreditEvents/') ? { ...w, path: 'readingCreditEvents/*' } : w));
const last = (store: StrictStore) => norm(store.commits[store.commits.length - 1] ?? []);
const snapshot = (store: StrictStore) => JSON.stringify([...store.docs.entries()].sort());

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
}

// ---------------------------------------------------------------- fixtures

const poolPath = (owner: string) => `readingCreditPools/${sha(`pool\0${owner}`)}`;
const bindPath = (key: string) => `readingCreditBinds/${sha(`bind\0${key}`)}`;
const admissionPath = (store: StrictStore, owner: string) =>
  (readingAdmissionRefs(store, owner, DEFAULT_READING_ADMISSION_LIMITS.createRateWindowMs, T0).admission as unknown as { path: string }).path;

function seedOperation(store: StrictStore, owner: string, operationId: string, status: string) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr', status,
    createdAtMs: T0 - 60_000, readyAtMs: T0 - 59_000, updatedAtMs: T0 - 60_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null,
  });
}

function setStatus(store: StrictStore, operationId: string, status: string) {
  store.docs.set(`readingOperations/${operationId}`, { ...store.docs.get(`readingOperations/${operationId}`)!, status });
}

function seedResult(store: StrictStore, owner: string, operationId: string) {
  store.docs.set(`readingOperationResults/${operationId}`, {
    ownerUserId: owner, operationId, readingType: 'coffee', resultId: RESULT_ID,
  });
}

const toReady = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'ready', resultId: RESULT_ID, failureCode: null, updatedAtMs: T0 });
const toFailed = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: T0 });
const keep = (c: ReadingOperationRecord): ReadingOperationRecord => ({ ...c, updatedAtMs: T0 });

async function granted(units: 1 | 3 = 3) {
  const store = new StrictStore();
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  const { creditIds } = await ledger.grant({ ownerUserId: A, units, grantKey: 'g1' });
  return { store, ledger, creditIds };
}

/** Legacy create path: reserveForCreate + a processing operation. */
async function legacyReserved(status = 'processing') {
  const g = await granted();
  const operationId = op(1);
  const r = await g.ledger.reserveForCreate({
    ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: operationId,
  });
  seedOperation(g.store, A, operationId, status);
  return { ...g, operationId, creditId: r.creditId };
}

/** D-214 — the ledger's settlement read phase + apply in one raw transaction (the former settleOperation writes). */
async function withinSettle(
  store: StrictStore,
  ledger: FirestoreReadingCreditLedger,
  operationId: string,
  apply: (c: ReadingOperationRecord) => ReadingOperationRecord,
  disposition: 'consume' | 'refund' | 'hold',
) {
  return store.runTransaction(async (tx) => {
    const prepared = await ledger.prepareSettleOperationWithin(tx, { ownerUserId: A, operationId }, apply, disposition, T0);
    prepared.apply();
    return prepared.next;
  });
}

function expectedOpWrite(store: StrictStore, operationId: string, apply: (c: ReadingOperationRecord) => ReadingOperationRecord): Write {
  const before = store.docs.get(`readingOperations/${operationId}`)!;
  return { op: 'set', path: `readingOperations/${operationId}`, data: { ...before, ...toStoredDocument(apply(parseStoredRecord(before)!)) } };
}

// ---------------------------------------------------------------- ledger prepare / apply (F3)

describe('D-209 F3 — settleOperation = prepareSettleOperationWithin + apply (writes unchanged)', () => {
  it('consume: credit consumed (delivered) → audit → admission → operation ready, one commit', async () => {
    const s = await legacyReserved();
    seedResult(s.store, A, s.operationId);
    const credit = s.store.docs.get(`readingCredits/${s.creditId}`)!;
    const expected: Write[] = [
      { op: 'set', path: `readingCredits/${s.creditId}`, data: { ...credit, state: 'consumed', deliveredAtMs: T0, updatedAtMs: T0 } },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, operationId: s.operationId, creditId: s.creditId, action: 'consume', atMs: T0 } },
      { op: 'set', path: admissionPath(s.store, A), data: { activeCount: 0, updatedAtMs: T0 } },
      expectedOpWrite(s.store, s.operationId, toReady),
    ];
    const before = s.store.transactions;
    const next = await s.ledger.settleOperation({ ownerUserId: A, operationId: s.operationId }, toReady, 'consume');
    expect(next?.status).toBe('ready');
    expect(s.store.transactions - before).toBe(1);
    expect(last(s.store)).toEqual(expected);
  });

  it('refund: fence → credit available → pool → bind / link deletes → audit → admission → operation failed', async () => {
    const s = await legacyReserved();
    const credit = s.store.docs.get(`readingCredits/${s.creditId}`)!;
    const pool = s.store.docs.get(poolPath(A))!;
    const expected: Write[] = [
      { op: 'set', path: `readingCreditFences/${s.operationId}`, data: { schemaVersion: 1, ownerUserId: A, operationId: s.operationId, reason: 'refund', atMs: T0 } },
      { op: 'set', path: `readingCredits/${s.creditId}`, data: { ...credit, state: 'available', operationId: null, readingType: null, bindId: null, updatedAtMs: T0 } },
      { op: 'set', path: poolPath(A), data: { schemaVersion: 1, ownerUserId: A, availableIds: [...(pool.availableIds as string[]), s.creditId], updatedAtMs: T0 } },
      { op: 'delete', path: bindPath('idem-1') },
      { op: 'delete', path: `readingCreditByOperation/${s.operationId}` },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, creditId: s.creditId, action: 'refund', operationId: s.operationId, atMs: T0 } },
      { op: 'set', path: admissionPath(s.store, A), data: { activeCount: 0, updatedAtMs: T0 } },
      expectedOpWrite(s.store, s.operationId, toFailed),
    ];
    await s.ledger.settleOperation({ ownerUserId: A, operationId: s.operationId }, toFailed, 'refund');
    expect(last(s.store)).toEqual(expected);
  });

  it('hold: credit held_unknown (heldAtMs) → audit → operation (no admission while still active)', async () => {
    const s = await legacyReserved();
    const credit = s.store.docs.get(`readingCredits/${s.creditId}`)!;
    const expected: Write[] = [
      { op: 'set', path: `readingCredits/${s.creditId}`, data: { ...credit, state: 'held_unknown', heldAtMs: T0, updatedAtMs: T0 } },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, operationId: s.operationId, creditId: s.creditId, action: 'hold_unknown', atMs: T0 } },
      expectedOpWrite(s.store, s.operationId, keep),
    ];
    await s.ledger.settleOperation({ ownerUserId: A, operationId: s.operationId }, keep, 'hold');
    expect(last(s.store)).toEqual(expected);
  });

  it('refusals write nothing: fence → consume refused; stored result → refund refused; no result → consume refused', async () => {
    const fenced = await legacyReserved();
    seedResult(fenced.store, A, fenced.operationId);
    fenced.store.docs.set(`readingCreditFences/${fenced.operationId}`, { ownerUserId: A, operationId: fenced.operationId });
    let before = snapshot(fenced.store);
    expect(await failure(fenced.ledger.settleOperation({ ownerUserId: A, operationId: fenced.operationId }, toReady, 'consume')))
      .toBeInstanceOf(ReadingFencedError);
    expect(snapshot(fenced.store)).toBe(before);

    const withResult = await legacyReserved();
    seedResult(withResult.store, A, withResult.operationId);
    before = snapshot(withResult.store);
    expect(await failure(withResult.ledger.settleOperation({ ownerUserId: A, operationId: withResult.operationId }, toFailed, 'refund')))
      .toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(withResult.store)).toBe(before);

    const noResult = await legacyReserved();
    before = snapshot(noResult.store);
    expect(await failure(noResult.ledger.settleOperation({ ownerUserId: A, operationId: noResult.operationId }, toReady, 'consume')))
      .toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(noResult.store)).toBe(before);
  });

  it('no bound credit: null and nothing written (free operation)', async () => {
    const g = await granted();
    seedOperation(g.store, A, op(9), 'processing');
    const before = snapshot(g.store);
    expect(await g.ledger.settleOperation({ ownerUserId: A, operationId: op(9) }, toReady, 'consume')).toBeNull();
    expect(last(g.store)).toEqual([]);
    expect(snapshot(g.store)).toBe(before);
  });

  it('prepare phase reads only; apply writes only and runs once', async () => {
    const s = await legacyReserved();
    seedResult(s.store, A, s.operationId);
    for (const disposition of ['consume', 'refund', 'hold'] as const) {
      const d = await legacyReserved();
      if (disposition === 'consume') seedResult(d.store, A, d.operationId);
      const apply = disposition === 'consume' ? toReady : disposition === 'refund' ? toFailed : keep;
      const reference = cloneStore(d.store);
      await new FirestoreReadingCreditLedger(reference, clock).settleOperation({ ownerUserId: A, operationId: d.operationId }, apply, disposition);
      await d.store.runTransaction(async (tx) => {
        let writing = false;
        const phased: FirestoreTransactionLike = {
          get: (ref) => { if (writing) throw new Error('read_in_apply'); return tx.get(ref); },
          set: (ref, data) => { if (!writing) throw new Error('write_in_prepare'); return tx.set(ref, data); },
          update: (ref, data) => { if (!writing) throw new Error('write_in_prepare'); return tx.update(ref, data); },
          delete: (ref) => { if (!writing) throw new Error('write_in_prepare'); return tx.delete(ref); },
        };
        const prepared = await d.ledger.prepareSettleOperationWithin(phased, { ownerUserId: A, operationId: d.operationId }, apply, disposition, T0);
        expect(prepared.bound).toMatchObject({ creditId: d.creditId, state: 'reserved', linkBindId: sha('bind\0idem-1'), creditBindId: sha('bind\0idem-1') });
        writing = true;
        prepared.apply();
      });
      expect(last(d.store), disposition).toEqual(last(reference));
    }
    // apply-once: a second apply of the same prepared write is refused.
    await s.store.runTransaction(async (tx) => {
      const prepared = await s.ledger.prepareSettleOperationWithin(tx, { ownerUserId: A, operationId: s.operationId }, toReady, 'consume', T0);
      prepared.apply();
      expect(() => prepared.apply()).toThrow(ReadingCreditUnavailableError);
    });
  });
});

describe('D-209 F3 — writeAvailable / reserveForCreate split (writes unchanged; D-211: F1 applied)', () => {
  it('releaseReservation (abandon): fence → credit → pool → bind / link deletes → audit', async () => {
    const s = await legacyReserved('waiting');
    const credit = s.store.docs.get(`readingCredits/${s.creditId}`)!;
    const pool = s.store.docs.get(poolPath(A))!;
    await s.ledger.releaseReservation({ ownerUserId: A, operationId: s.operationId, idempotencyKey: 'idem-1' });
    expect(last(s.store)).toEqual([
      { op: 'set', path: `readingCreditFences/${s.operationId}`, data: { schemaVersion: 1, ownerUserId: A, operationId: s.operationId, reason: 'abandon', atMs: T0 } },
      { op: 'set', path: `readingCredits/${s.creditId}`, data: { ...credit, state: 'available', operationId: null, readingType: null, bindId: null, updatedAtMs: T0 } },
      { op: 'set', path: poolPath(A), data: { schemaVersion: 1, ownerUserId: A, availableIds: [...(pool.availableIds as string[]), s.creditId], updatedAtMs: T0 } },
      { op: 'delete', path: bindPath('idem-1') },
      { op: 'delete', path: `readingCreditByOperation/${s.operationId}` },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, creditId: s.creditId, action: 'abandon', operationId: s.operationId, atMs: T0 } },
    ]);
  });

  it('pendingRevocation branch: credit revoked, out of the pool, revoke_unused audit (unchanged)', async () => {
    const s = await legacyReserved('waiting');
    const creditPath = `readingCredits/${s.creditId}`;
    s.store.docs.set(creditPath, { ...s.store.docs.get(creditPath)!, pendingRevocation: true });
    const credit = s.store.docs.get(creditPath)!;
    const pool = s.store.docs.get(poolPath(A))!;
    await s.ledger.releaseReservation({ ownerUserId: A, operationId: s.operationId, idempotencyKey: 'idem-1' });
    expect(last(s.store)).toEqual([
      { op: 'set', path: `readingCreditFences/${s.operationId}`, data: { schemaVersion: 1, ownerUserId: A, operationId: s.operationId, reason: 'abandon', atMs: T0 } },
      { op: 'set', path: creditPath, data: { ...credit, state: 'revoked', pendingRevocation: false, operationId: null, readingType: null, bindId: null, updatedAtMs: T0 } },
      { op: 'set', path: poolPath(A), data: { schemaVersion: 1, ownerUserId: A, availableIds: (pool.availableIds as string[]).filter((id) => id !== s.creditId), updatedAtMs: T0 } },
      { op: 'delete', path: bindPath('idem-1') },
      { op: 'delete', path: `readingCreditByOperation/${s.operationId}` },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, creditId: s.creditId, action: 'revoke_unused', operationId: s.operationId, atMs: T0 } },
    ]);
  });

  it('reserveForCreate: writes unchanged; D-211 F1 operation-link read + second-key refusal; replay / empty unchanged', async () => {
    const g = await granted();
    const pool = g.store.docs.get(poolPath(A))!.availableIds as string[];
    const creditId = pool[pool.length - 1];
    const credit = g.store.docs.get(`readingCredits/${creditId}`)!;
    const r = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: op(1) });
    expect(r).toEqual({ operationId: op(1), creditId, replayed: false });
    const bindId = sha('bind\0idem-1');
    expect(last(g.store)).toEqual([
      { op: 'set', path: `readingCredits/${creditId}`, data: { ...credit, state: 'reserved', operationId: op(1), readingType: 'coffee', bindId, updatedAtMs: T0 } },
      { op: 'set', path: poolPath(A), data: { schemaVersion: 1, ownerUserId: A, availableIds: pool.slice(0, -1), updatedAtMs: T0 } },
      { op: 'set', path: bindPath('idem-1'), data: { schemaVersion: 1, ownerUserId: A, creditId, operationId: op(1), readingType: 'coffee', createdAtMs: T0 } },
      { op: 'set', path: `readingCreditByOperation/${op(1)}`, data: { schemaVersion: 1, ownerUserId: A, creditId, operationId: op(1), bindId } },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, creditId, action: 'reserve', operationId: op(1), atMs: T0 } },
    ]);
    const reads = g.store.reads[g.store.reads.length - 1];
    // D-211 F1 (PO-approved): the operation link is now read (bind → link → pool).
    expect(reads).toHaveLength(5); // deletion barrier, bind, operation link, pool, credit
    expect(reads).toContain(`readingCreditByOperation/${op(1)}`);

    // Replay: same key → no write.
    const replay = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: op(2) });
    expect(replay).toEqual({ operationId: op(1), creditId, replayed: true });
    expect(last(g.store)).toEqual([]);

    // D-211 F1 (PO-approved): a new key for an operation that already holds a credit is refused, nothing written.
    const beforeSecond = snapshot(g.store);
    expect(await failure(g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-2', proposedOperationId: op(1) })))
      .toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(g.store)).toBe(beforeSecond);

    const empty = await granted(1);
    await empty.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'k1', proposedOperationId: op(3) });
    expect(await failure(empty.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'k2', proposedOperationId: op(4) })))
      .toBeInstanceOf(ReadingCreditRequiredError);
  });

  it('prepareReserveWithin: writes == reserveForCreate write list for the decision bindId (D-211 F2: create key refused); link / bind → conflict; empty → null', async () => {
    const g = await granted();
    const decisionId = decisionIdFor(A, op(5));
    // D-211 F2 (PO-approved): reserveForCreate refuses the `spend-decision` key
    // namespace, so the reference is the explicit reserveForCreate write list
    // (same paths / data as the F3 reserveForCreate test above) for this bindId.
    expect(await failure(new FirestoreReadingCreditLedger(cloneStore(g.store), clock).reserveForCreate({
      ownerUserId: A, readingType: 'coffee', idempotencyKey: `spend-decision\0${decisionId}`, proposedOperationId: op(5),
    }))).toBeInstanceOf(ReadingCreditUnavailableError);
    const bindId = fortunePackBindIdFor(decisionId);
    expect(bindId).toBe(sha(`bind\0spend-decision\0${decisionId}`));
    const pool = g.store.docs.get(poolPath(A))!.availableIds as string[];
    const creditId = pool[pool.length - 1];
    const credit = g.store.docs.get(`readingCredits/${creditId}`)!;
    await g.store.runTransaction(async (tx) => {
      const prepared = await g.ledger.prepareReserveWithin(tx, { ownerUserId: A, readingType: 'coffee', bindId, operationId: op(5), now: T0 });
      expect(prepared?.outcome).toBe('reserve');
      if (prepared?.outcome === 'reserve') prepared.apply();
    });
    expect(last(g.store)).toEqual([
      { op: 'set', path: `readingCredits/${creditId}`, data: { ...credit, state: 'reserved', operationId: op(5), readingType: 'coffee', bindId, updatedAtMs: T0 } },
      { op: 'set', path: poolPath(A), data: { schemaVersion: 1, ownerUserId: A, availableIds: pool.slice(0, -1), updatedAtMs: T0 } },
      { op: 'set', path: `readingCreditBinds/${bindId}`, data: { schemaVersion: 1, ownerUserId: A, creditId, operationId: op(5), readingType: 'coffee', createdAtMs: T0 } },
      { op: 'set', path: `readingCreditByOperation/${op(5)}`, data: { schemaVersion: 1, ownerUserId: A, creditId, operationId: op(5), bindId } },
      { op: 'set', path: 'readingCreditEvents/*', data: { schemaVersion: 1, ownerUserId: A, creditId, action: 'reserve', operationId: op(5), atMs: T0 } },
    ]);

    // Link of another reservation on the operation → conflict (even with an empty pool).
    const linked = await granted(1);
    linked.store.docs.set(`readingCreditByOperation/${op(6)}`, { ownerUserId: A, creditId: 'x', operationId: op(6), bindId: 'y' });
    linked.store.docs.set(poolPath(A), { schemaVersion: 1, ownerUserId: A, availableIds: [], updatedAtMs: T0 });
    const conflict = await linked.store.runTransaction((tx) => linked.ledger.prepareReserveWithin(tx, {
      ownerUserId: A, readingType: 'coffee', bindId: fortunePackBindIdFor(decisionIdFor(A, op(6))), operationId: op(6), now: T0,
    }));
    expect(conflict).toEqual({ outcome: 'conflict', reason: 'operation_linked' });
    // Existing bind → conflict.
    const again = await g.store.runTransaction((tx) => g.ledger.prepareReserveWithin(tx, {
      ownerUserId: A, readingType: 'coffee', bindId, operationId: op(7), now: T0,
    }));
    expect(again).toEqual({ outcome: 'conflict', reason: 'bind_exists' });
    // Empty pool, no link → null.
    const none = await linked.store.runTransaction((tx) => linked.ledger.prepareReserveWithin(tx, {
      ownerUserId: A, readingType: 'coffee', bindId: fortunePackBindIdFor('d-empty'), operationId: op(8), now: T0,
    }));
    expect(none).toBeNull();
  });
});

// ---------------------------------------------------------------- adapter

function adapterInput(owner: string, operationId: string, extra: Record<string, unknown> = {}) {
  return { identityKey: owner, operationId, readingKind: 'coffee', decisionId: decisionIdFor(owner, operationId), nowMs: T0, ...extra };
}

async function adapterReserved(opStatus = 'waiting') {
  const g = await granted();
  const adapter = new FortunePackAdapter(g.ledger);
  const operationId = op(20);
  seedOperation(g.store, A, operationId, opStatus);
  const hold = await g.store.runTransaction(async (tx) => {
    const h = await adapter.prepareReserve(tx, adapterInput(A, operationId));
    h?.apply();
    return h;
  });
  return { ...g, adapter, operationId, hold: hold!, decisionId: decisionIdFor(A, operationId) };
}

describe('D-209 fortune_pack adapter', () => {
  it('construction needs the ledger port; the factory stays closed (production orchestrator keeps failing closed)', () => {
    expect(() => new FortunePackAdapter()).toThrow('fortune_pack_blocked');
    expect(() => createFortunePackAdapter()).toThrow(ProtectedAdapterError);
    const store = new StrictStore();
    const adapter = new FortunePackAdapter(new FirestoreReadingCreditLedger(store, clock));
    expect(adapter.supports('coffee')).toBe(true);
    expect(adapter.supports('palm')).toBe(false);
    expect(adapter.supports('tarot')).toBe(false);
  });

  it('reserve: issued hold, credit reserved for the operation with the decision bindId; holding drops', async () => {
    const r = await adapterReserved();
    expect(isIssuedProtectedHold(r.hold)).toBe(true);
    expect(r.hold.holdRef).toBe(fortunePackBindIdFor(r.decisionId));
    const link = r.store.docs.get(`readingCreditByOperation/${r.operationId}`)!;
    expect(link).toMatchObject({ ownerUserId: A, operationId: r.operationId, bindId: r.hold.holdRef });
    expect(r.store.docs.get(`readingCredits/${link.creditId as string}`)).toMatchObject({ state: 'reserved', bindId: r.hold.holdRef });
    expect(await r.adapter.getHolding(A, 'coffee')).toBe(2);
    expect(await r.adapter.getHolding(A, 'tarot')).toBe(0);
  });

  it('existing credit link on the operation → corrupt_state, NOT null (no fall-through to energy); empty pool → null', async () => {
    const r = await adapterReserved();
    // Second reserve attempt for the same operation (e.g. another decision): corrupt, nothing written.
    const before = snapshot(r.store);
    const err = await failure(r.store.runTransaction((tx) => r.adapter.prepareReserve(tx, adapterInput(A, r.operationId, { decisionId: 'other-decision' }))));
    expect(err).toBeInstanceOf(SpendError);
    expect((err as SpendError).code).toBe('corrupt_state');
    expect(snapshot(r.store)).toBe(before);

    // Legacy reserveForCreate link with an EMPTY pool: still corrupt, never null.
    const legacy = await granted(1);
    await legacy.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-L', proposedOperationId: op(21) });
    const adapter = new FortunePackAdapter(legacy.ledger);
    const legacyErr = await failure(legacy.store.runTransaction((tx) => adapter.prepareReserve(tx, adapterInput(A, op(21)))));
    expect((legacyErr as SpendError).code).toBe('corrupt_state');
    // Same empty pool, untouched operation → null (orchestrator may use the next source).
    expect(await legacy.store.runTransaction((tx) => adapter.prepareReserve(tx, adapterInput(A, op(22))))).toBeNull();
    // Unsupported kind → null, nothing read.
    expect(await legacy.store.runTransaction((tx) => adapter.prepareReserve(tx, adapterInput(A, op(23), { readingKind: 'tarot' })))).toBeNull();
  });

  it('plain commit: reserved credit refused (fortune_pack_blocked, consume only via the reading flow); consumed → no-write settle', async () => {
    const r = await adapterReserved('processing');
    const input = { ...adapterInput(A, r.operationId), holdRef: r.hold.holdRef, action: 'commit' as const };
    const before = snapshot(r.store);
    const blocked = await failure(r.store.runTransaction((tx) => r.adapter.prepareSettle(tx, input)));
    expect(blocked).toBeInstanceOf(ProtectedAdapterError);
    expect((blocked as ProtectedAdapterError).code).toBe('fortune_pack_blocked');
    expect(snapshot(r.store)).toBe(before);

    seedResult(r.store, A, r.operationId);
    // D-214 P2-c: the legacy settleOperation refuses a spend-decision credit (nothing written);
    // the ledger consume is reached through its settlement read phase (same writes).
    const legacyBefore = snapshot(r.store);
    expect(await failure(r.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, toReady, 'consume')))
      .toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(r.store)).toBe(legacyBefore);
    await withinSettle(r.store, r.ledger, r.operationId, toReady, 'consume');
    const settled = await r.store.runTransaction(async (tx) => {
      const s = await r.adapter.prepareSettle(tx, input);
      s.apply();
      return s;
    });
    expect(isIssuedProtectedSettle(settled)).toBe(true);
    expect(last(r.store)).toEqual([]); // no credit write from the adapter

    // Wrong holdRef → corrupt.
    const wrong = await failure(r.store.runTransaction((tx) => r.adapter.prepareSettle(tx, { ...input, holdRef: 'f'.repeat(64) })));
    expect((wrong as SpendError).code).toBe('corrupt_state');
  });

  it('plain release: waiting + reserved → writes == releaseReservation; processing → refused; already refunded (fence) → no write', async () => {
    const r = await adapterReserved('waiting');
    // D-214 P2-c: the legacy releaseReservation refuses a spend-decision credit (nothing written).
    const legacy = cloneStore(r.store);
    const legacyBefore = snapshot(legacy);
    expect(await failure(new FirestoreReadingCreditLedger(legacy, clock).releaseReservation({
      ownerUserId: A, operationId: r.operationId, idempotencyKey: `spend-decision\0${r.decisionId}`,
    }))).toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(legacy)).toBe(legacyBefore);
    // Reference: the same return through the ledger's in-transaction release (writes == releaseReservation).
    const other = cloneStore(r.store);
    const otherLedger = new FirestoreReadingCreditLedger(other, clock);
    await other.runTransaction(async (tx) => {
      (await otherLedger.prepareReleaseReservedWithin(tx, {
        ownerUserId: A, operationId: r.operationId, bindId: r.hold.holdRef, now: T0,
      })).apply();
    });
    const input = { ...adapterInput(A, r.operationId), holdRef: r.hold.holdRef, action: 'release' as const };
    await r.store.runTransaction(async (tx) => {
      (await r.adapter.prepareSettle(tx, input)).apply();
    });
    expect(last(r.store)).toEqual(last(other));
    expect(r.store.docs.has(`readingCreditFences/${r.operationId}`)).toBe(true);
    // Replay after the return: fence of this owner, no link → no-write settle.
    await r.store.runTransaction(async (tx) => {
      (await r.adapter.prepareSettle(tx, input)).apply();
    });
    expect(last(r.store)).toEqual([]);

    const p = await adapterReserved('processing');
    const pInput = { ...adapterInput(A, p.operationId), holdRef: p.hold.holdRef, action: 'release' as const };
    const before = snapshot(p.store);
    const refused = await failure(p.store.runTransaction((tx) => p.adapter.prepareSettle(tx, pInput)));
    expect((refused as ProtectedAdapterError).code).toBe('fortune_pack_blocked');
    expect(snapshot(p.store)).toBe(before);

    // No link and no fence → corrupt (never a silent no-op).
    const g = await granted();
    const a = new FortunePackAdapter(g.ledger);
    const missing = await failure(g.store.runTransaction((tx) => a.prepareSettle(tx, {
      ...adapterInput(A, op(30)), holdRef: fortunePackBindIdFor(decisionIdFor(A, op(30))), action: 'release',
    })));
    expect((missing as SpendError).code).toBe('corrupt_state');
  });

  it('D-209 B: registered class — a direct instance mints issuer-bound results in a production context; others refused', async () => {
    const g = await granted();
    const adapter = new FortunePackAdapter(g.ledger);
    const twin = new FortunePackAdapter(g.ledger);
    class Forged extends FortunePackAdapter {}
    const forged = new Forged(g.ledger);
    expect(isRegisteredAdapterInstance(adapter)).toBe(true);
    expect(isRegisteredAdapterInstance(forged)).toBe(false);
    seedOperation(g.store, A, op(60), 'waiting');
    vi.stubEnv('K_SERVICE', 'synthetic-cloud-run-simulation'); // production context (Cloud Run marker)
    try {
      expect(spendTestContextActive()).toBe(false);
      const hold = await g.store.runTransaction(async (tx) => {
        const h = await adapter.prepareReserve(tx, adapterInput(A, op(60)));
        h!.apply();
        return h!;
      });
      expect(isIssuedProtectedHold(hold, adapter)).toBe(true);
      expect(isIssuedProtectedHold(hold, twin)).toBe(false); // bound to the minting instance
      const settle = await g.store.runTransaction(async (tx) => {
        const s = await adapter.prepareSettle(tx, { ...adapterInput(A, op(60)), holdRef: hold.holdRef, action: 'release' });
        s.apply();
        return s;
      });
      expect(isIssuedProtectedSettle(settle, adapter)).toBe(true);
      expect(g.store.docs.has(`readingCreditFences/${op(60)}`)).toBe(true);
      // A subclass instance cannot mint outside the test context; nothing written.
      seedOperation(g.store, A, op(61), 'waiting');
      const before = snapshot(g.store);
      const err = await failure(g.store.runTransaction(async (tx) => {
        const h = await forged.prepareReserve(tx, adapterInput(A, op(61)));
        h?.apply();
      }));
      expect((err as SpendError).code).toBe('test_factory_not_allowed');
      expect(snapshot(g.store)).toBe(before);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(spendTestContextActive()).toBe(true);
  });

  it('foreign owner cannot settle another owner\'s credit', async () => {
    const r = await adapterReserved('waiting');
    const input = { ...adapterInput(B, r.operationId), decisionId: r.decisionId, holdRef: r.hold.holdRef, action: 'release' as const };
    const before = snapshot(r.store);
    const err = await failure(r.store.runTransaction((tx) => r.adapter.prepareSettle(tx, input)));
    expect((err as SpendError).code).toBe('corrupt_state');
    expect(snapshot(r.store)).toBe(before);
  });
});

// ---------------------------------------------------------------- settlement (synthetic orchestrator read phase)

const DECISIONS = 'syntheticSpendDecisions';

/** SYNTHETIC stand-in for the engine `prepareSettleWithin` (reads only, writes in apply). */
function syntheticOrchestrator(
  store: StrictStore,
  adapter: FortunePackAdapter,
  calls: string[],
  fault?: 'throw' | 'write_in_prepare' | 'read_in_apply',
): OrchestratorSettlePrepare {
  return async (tx, input) => {
    calls.push(input.action);
    const decisionId = decisionIdFor(input.identityKey, input.operationId);
    const ref = store.collection(DECISIONS).doc(decisionId);
    const decision = (await tx.get(ref)).data();
    if (!decision || decision.state !== 'reserved' || decision.adapterId !== 'fortune_pack') throw new SpendError('corrupt_state');
    // Double-payment guard: the fortune credit the ledger settles must be THIS decision's hold.
    if (input.readingFlow.bound.linkBindId !== decision.ref) throw new SpendError('corrupt_state');
    const settle = await adapter.prepareReadingFlowSettle(tx, {
      identityKey: input.identityKey, operationId: input.operationId, readingKind: 'coffee', decisionId,
      nowMs: input.nowMs, holdRef: decision.ref as string, action: input.action,
    }, input.readingFlow);
    if (!isIssuedProtectedSettle(settle)) throw new SpendError('invalid_source');
    if (fault === 'throw') throw new SpendError('unavailable');
    if (fault === 'write_in_prepare') tx.set(store.ref('x/early'), { a: 1 });
    return {
      apply: () => {
        settle.apply();
        tx.set(ref, { ...decision, state: input.action === 'commit' ? 'committed' : 'released', settledAtMs: input.nowMs });
        if (fault === 'read_in_apply') void tx.get(store.ref('x/late'));
      },
    };
  };
}

async function orchestratorReserved(opStatus = 'waiting') {
  const g = await granted();
  const adapter = new FortunePackAdapter(g.ledger);
  const operationId = op(40);
  const decisionId = decisionIdFor(A, operationId);
  seedOperation(g.store, A, operationId, opStatus);
  // Synthetic orchestrator reserve: adapter hold + decision in one transaction.
  await g.store.runTransaction(async (tx) => {
    const hold = await adapter.prepareReserve(tx, adapterInput(A, operationId));
    if (!hold) throw new Error('no_hold');
    hold.apply();
    tx.set(g.store.collection(DECISIONS).doc(decisionId), {
      decisionId, identityKey: A, operationId, kind: 'protected', adapterId: 'fortune_pack', ref: hold.holdRef, state: 'reserved',
    });
  });
  setStatus(g.store, operationId, 'processing');
  return { ...g, adapter, operationId, decisionId };
}

describe('D-209 paid reading settlement — ledger consume / refund + decision in ONE commit', () => {
  it('consume: credit consumed + operation ready + decision committed in a single transaction; ledger writes == settleOperation', async () => {
    const s = await orchestratorReserved();
    seedResult(s.store, A, s.operationId);
    // D-214 P2-c: the legacy settleOperation refuses a spend-decision credit (nothing written).
    const legacy = cloneStore(s.store);
    const legacyBefore = snapshot(legacy);
    expect(await failure(new FirestoreReadingCreditLedger(legacy, clock).settleOperation(
      { ownerUserId: A, operationId: s.operationId }, toReady, 'consume',
    ))).toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(legacy)).toBe(legacyBefore);
    // Reference: the ledger's settlement read phase + apply alone (= the former settleOperation writes).
    const reference = cloneStore(s.store);
    await withinSettle(reference, new FirestoreReadingCreditLedger(reference, clock), s.operationId, toReady, 'consume');
    const calls: string[] = [];
    const before = s.store.transactions;
    const next = await settlePaidReading(s.store, clock, s.ledger, syntheticOrchestrator(s.store, s.adapter, calls), {
      ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume',
    });
    expect(next?.status).toBe('ready');
    expect(calls).toEqual(['commit']);
    expect(s.store.transactions - before).toBe(1);
    const commit = last(s.store);
    expect(commit.slice(0, -1)).toEqual(last(reference)); // ledger writes unchanged and first
    expect(commit[commit.length - 1]).toMatchObject({ op: 'set', path: `${DECISIONS}/${s.decisionId}`, data: { state: 'committed' } });
    const link = s.store.docs.get(`readingCreditByOperation/${s.operationId}`)!;
    expect(s.store.docs.get(`readingCredits/${link.creditId as string}`)).toMatchObject({ state: 'consumed', deliveredAtMs: T0 });
    expect(s.store.docs.get(`readingOperations/${s.operationId}`)).toMatchObject({ status: 'ready', resultId: RESULT_ID });
    // Exactly one unit spent: pool still holds the other two.
    expect((s.store.docs.get(poolPath(A))!.availableIds as string[])).toHaveLength(2);
  });

  it('refund: fence + credit back + operation failed + decision released in a single transaction', async () => {
    const s = await orchestratorReserved();
    // D-214 P2-c: the legacy settleOperation refuses a spend-decision credit (nothing written).
    const legacy = cloneStore(s.store);
    const legacyBefore = snapshot(legacy);
    expect(await failure(new FirestoreReadingCreditLedger(legacy, clock).settleOperation(
      { ownerUserId: A, operationId: s.operationId }, toFailed, 'refund',
    ))).toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(legacy)).toBe(legacyBefore);
    // Reference: the ledger's settlement read phase + apply alone (= the former settleOperation writes).
    const reference = cloneStore(s.store);
    await withinSettle(reference, new FirestoreReadingCreditLedger(reference, clock), s.operationId, toFailed, 'refund');
    const calls: string[] = [];
    const before = s.store.transactions;
    const next = await settlePaidReading(s.store, clock, s.ledger, syntheticOrchestrator(s.store, s.adapter, calls), {
      ownerUserId: A, operationId: s.operationId, apply: toFailed, disposition: 'refund',
    });
    expect(next?.status).toBe('failed');
    expect(calls).toEqual(['release']);
    expect(s.store.transactions - before).toBe(1);
    const commit = last(s.store);
    expect(commit.slice(0, -1)).toEqual(last(reference));
    expect(commit[commit.length - 1]).toMatchObject({ path: `${DECISIONS}/${s.decisionId}`, data: { state: 'released' } });
    expect(s.store.docs.has(`readingCreditFences/${s.operationId}`)).toBe(true);
    expect((s.store.docs.get(poolPath(A))!.availableIds as string[])).toHaveLength(3); // the unit is back once
  });

  it('atomic: an orchestrator failure, a write in the read phase or a read in the write phase commits nothing', async () => {
    for (const fault of ['throw', 'write_in_prepare', 'read_in_apply'] as const) {
      const s = await orchestratorReserved();
      seedResult(s.store, A, s.operationId);
      const before = snapshot(s.store);
      const commits = s.store.commits.length;
      const err = await failure(settlePaidReading(s.store, clock, s.ledger, syntheticOrchestrator(s.store, s.adapter, [], fault), {
        ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume',
      }));
      if (fault === 'throw') expect((err as SpendError).code).toBe('unavailable');
      else expect(err).toBeInstanceOf(PaidReadingSettlementPhaseError);
      if (fault === 'read_in_apply') expect((err as PaidReadingSettlementPhaseError).phase).toBe('read_in_write_phase');
      expect(snapshot(s.store), fault).toBe(before);
      expect(s.store.commits.length, fault).toBe(commits);
    }
  });

  it('fence → refused before the orchestrator is consulted; no fortune credit → null, orchestrator not called; hold refused', async () => {
    const fenced = await orchestratorReserved();
    seedResult(fenced.store, A, fenced.operationId);
    fenced.store.docs.set(`readingCreditFences/${fenced.operationId}`, { ownerUserId: A, operationId: fenced.operationId });
    const calls: string[] = [];
    let before = snapshot(fenced.store);
    expect(await failure(settlePaidReading(fenced.store, clock, fenced.ledger, syntheticOrchestrator(fenced.store, fenced.adapter, calls), {
      ownerUserId: A, operationId: fenced.operationId, apply: toReady, disposition: 'consume',
    }))).toBeInstanceOf(ReadingFencedError);
    expect(calls).toEqual([]);
    expect(snapshot(fenced.store)).toBe(before);

    const free = await granted();
    seedOperation(free.store, A, op(50), 'processing');
    before = snapshot(free.store);
    expect(await settlePaidReading(free.store, clock, free.ledger, syntheticOrchestrator(free.store, new FortunePackAdapter(free.ledger), calls), {
      ownerUserId: A, operationId: op(50), apply: toReady, disposition: 'consume',
    })).toBeNull();
    expect(calls).toEqual([]);
    expect(snapshot(free.store)).toBe(before);

    expect(await failure(settlePaidReading(free.store, clock, free.ledger, syntheticOrchestrator(free.store, new FortunePackAdapter(free.ledger), calls), {
      ownerUserId: A, operationId: op(50), apply: toReady, disposition: 'hold' as 'consume',
    }))).toBeInstanceOf(ReadingCreditUnavailableError);
  });

  it('a legacy-reserved credit (not this decision\'s bind) is never settled through a fortune decision', async () => {
    const s = await legacyReserved();
    seedResult(s.store, A, s.operationId);
    const decisionId = decisionIdFor(A, s.operationId);
    s.store.docs.set(`${DECISIONS}/${decisionId}`, {
      decisionId, identityKey: A, operationId: s.operationId, kind: 'protected', adapterId: 'fortune_pack',
      ref: fortunePackBindIdFor(decisionId), state: 'reserved',
    });
    const before = snapshot(s.store);
    const err = await failure(settlePaidReading(s.store, clock, s.ledger, syntheticOrchestrator(s.store, new FortunePackAdapter(s.ledger), []), {
      ownerUserId: A, operationId: s.operationId, apply: toReady, disposition: 'consume',
    }));
    expect((err as SpendError).code).toBe('corrupt_state');
    expect(snapshot(s.store)).toBe(before);
  });
});
