/**
 * E-07 F15 — a transactional read on a closed transaction is retried by the
 * SDK's own transaction runner, nothing else is.
 *
 * Proof split (no network, no emulator):
 *  (a) the helper converts ONLY `tx.get` failures with code 3 + "Transaction is
 *      invalid or closed" into code 10, original kept in `cause`;
 *  (b) the REAL `@google-cloud/firestore` Transaction runner (9.0.1, its retry
 *      decision and attempt limit) re-runs the callback for that code 10 and
 *      does not retry the raw code 3; only its network I/O is stubbed (no
 *      reads go through it, so commit/rollback send nothing);
 *  (c) the ledger's settleOperation / reconcileOperation over the in-memory
 *      store inside that real runner: a failed attempt leaves no write, the
 *      re-run settles exactly once.
 * The emulator test (emulator/reading-transaction-f15.test.ts) covers the real
 * lock timeout and the server's acceptance of the retried transaction.
 */
import { Transaction } from '@google-cloud/firestore';
import { describe, expect, it } from 'vitest';
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { SCHEMA_VERSION, toStoredDocument, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import {
  ClosedTransactionReadError,
  isClosedTransactionRead,
  runLedgerTransaction,
} from '../src/reading/reading-transaction.js';

const CLOSED_MESSAGE = '3 INVALID_ARGUMENT: Transaction is invalid or closed.';
const grpcError = (code: number, message: string) => Object.assign(new Error(message), { code });

type SdkTransaction = { runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> };

/** A real SDK Transaction (retry loop, retry decision, attempt limit). Its
 * write batch is empty and no read goes through it, so commit and rollback
 * send nothing; the backoff wait is skipped. */
function realSdkRunner(): SdkTransaction {
  const span = { setAttributes() {}, addEvent() {} };
  const fakeFirestore = {
    batch: () => ({ _reset() {}, isEmpty: true, _opCount: 0 }),
    _traceUtil: { startActiveSpan: (_name: string, fn: (s: typeof span) => unknown) => fn(span) },
    request: async () => { throw new Error('no network in this test'); },
  };
  const Ctor = Transaction as unknown as new (firestore: unknown, tag: string, options?: unknown) => SdkTransaction;
  const tx = new Ctor(fakeFirestore, 'f15-test');
  (tx as unknown as { _backoff: unknown })._backoff = { backoffAndWait: async () => {}, resetToMax() {} };
  return tx;
}

type Fault = { attempts: 'first' | 'every'; read: (path: string, index: number) => boolean; error: () => Error };

/** In-memory documents inside the real SDK runner. Every SDK attempt is one
 * memory transaction: its writes apply only when the callback resolves. */
class SdkBackedStore implements FirestoreLike {
  attempts = 0;
  commits = 0;
  fault: Fault | null = null;
  commitError: Error | null = null;

  constructor(readonly memory: MemoryDocumentStore) {}

  collection(name: string) {
    return this.memory.collection(name);
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return realSdkRunner().runTransaction(() => {
      this.attempts += 1;
      const attempt = this.attempts;
      return this.memory.runTransaction(async (inner) => {
        let reads = 0;
        const faulty: FirestoreTransactionLike = {
          get: (ref: FirestoreDocRefLike) => {
            reads += 1;
            const path = String((ref as { path?: unknown }).path);
            const f = this.fault;
            if (f && (f.attempts === 'every' || attempt === 1) && f.read(path, reads)) return Promise.reject(f.error());
            return inner.get(ref);
          },
          set: (ref, data) => inner.set(ref, data),
          update: (ref, data) => inner.update(ref, data),
          delete: (ref) => inner.delete(ref),
        };
        const result = await fn(faulty);
        if (this.commitError) throw this.commitError; // a commit-phase failure, not a read
        this.commits += 1;
        return result;
      });
    });
  }
}

const NOW = Date.parse('2026-12-01T09:00:00.000Z');
const OWNER = 'sub:f15-owner';
const OP = 'f15'.padEnd(32, '0');
const resultId = `coffee_${OP}`;

async function world() {
  const memory = new MemoryDocumentStore();
  const clock = { ms: NOW, now() { return new Date(this.ms); } };
  const setup = new FirestoreReadingCreditLedger(memory, clock);
  await setup.grantPurchasedPack({
    ownerUserId: OWNER, platform: 'android', productId: 'fortune_pack_3', units: 3, storeKey: 'gp:f15',
  });
  await setup.reserveForCreate({
    ownerUserId: OWNER, readingType: 'coffee', idempotencyKey: 'f15-idem', proposedOperationId: OP,
  });
  const record: ReadingOperationRecord = {
    schemaVersion: SCHEMA_VERSION, operationId: OP, ownerUserId: OWNER, readingType: 'coffee', language: 'tr',
    status: 'processing', createdAtMs: NOW, readyAtMs: NOW, updatedAtMs: NOW, sourceRequestId: 'f15-src',
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: NOW,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null,
  };
  memory.docs.set(`readingOperations/${OP}`, toStoredDocument(record));
  const store = new SdkBackedStore(memory);
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  const snapshot = () => JSON.stringify([...memory.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
  const events = (action: string) => [...memory.docs.entries()]
    .filter(([p, d]) => p.startsWith('readingCreditEvents/') && d.operationId === OP && d.action === action).length;
  const fenced = () => memory.docs.has(`readingCreditFences/${OP}`);
  const seedResult = () => memory.docs.set(`readingOperationResults/${OP}`, {
    ownerUserId: OWNER, operationId: OP, readingType: 'coffee', resultId,
  });
  const toReady = (r: ReadingOperationRecord): ReadingOperationRecord =>
    ({ ...r, status: 'ready', resultId, failureCode: null });
  return { memory, clock, store, ledger, setup, snapshot, events, fenced, seedResult, toReady };
}

const closedOnce = (read: Fault['read']): Fault =>
  ({ attempts: 'first', read, error: () => grpcError(3, CLOSED_MESSAGE) });
const secondRead: Fault['read'] = (_path, index) => index === 2;

describe('F15 helper: only a closed-transaction read becomes ABORTED', () => {
  const oneShot = (get: () => Promise<never>): FirestoreLike => ({
    collection: () => { throw new Error('unused'); },
    runTransaction: (fn) => fn({ get, set() {}, update() {}, delete() {} }),
  });
  const ref = { get: async () => ({ exists: false, data: () => undefined }) };

  it('code 3 + closed message on tx.get → code 10, original in cause', async () => {
    const original = grpcError(3, CLOSED_MESSAGE);
    const error = await runLedgerTransaction(oneShot(() => Promise.reject(original)), (tx) => tx.get(ref))
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClosedTransactionReadError);
    expect((error as { code: number }).code).toBe(10);
    expect((error as Error).cause).toBe(original);
  });

  it('every other read error passes unchanged (same object)', async () => {
    for (const original of [
      grpcError(3, '3 INVALID_ARGUMENT: Value for argument "data" is not a valid Firestore document.'),
      grpcError(10, '10 ABORTED: Transaction lock timeout.'),
      grpcError(9, 'Transaction is invalid or closed.'),
      new Error('Transaction is invalid or closed.'),
    ]) {
      const error = await runLedgerTransaction(oneShot(() => Promise.reject(original)), (tx) => tx.get(ref))
        .catch((e: unknown) => e);
      expect(error).toBe(original);
    }
    expect(isClosedTransactionRead({ code: 3, message: 42 })).toBe(false);
  });

  it('a callback / runTransaction error (no read) passes unchanged', async () => {
    const original = grpcError(3, CLOSED_MESSAGE);
    const failing: FirestoreLike = { collection: () => { throw new Error('unused'); }, runTransaction: () => Promise.reject(original) };
    expect(await runLedgerTransaction(failing, async () => 1).catch((e: unknown) => e)).toBe(original);
    const thrown = await runLedgerTransaction(oneShot(() => Promise.reject(new Error('unused'))), async () => {
      throw original;
    }).catch((e: unknown) => e);
    expect(thrown).toBe(original);
  });

  it('writes reach the original transaction with its own `this`', async () => {
    const calls: unknown[] = [];
    const tx = {
      marker: 'original',
      get: async () => ({ exists: false, data: () => undefined }),
      set(this: { marker: string }, r: unknown, d: unknown) { calls.push(['set', this.marker, r, d]); },
      update(this: { marker: string }, r: unknown, d: unknown) { calls.push(['update', this.marker, r, d]); },
      delete(this: { marker: string }, r: unknown) { calls.push(['delete', this.marker, r]); },
    };
    const store: FirestoreLike = { collection: () => { throw new Error('unused'); }, runTransaction: (fn) => fn(tx) };
    await runLedgerTransaction(store, async (t) => { t.set(ref, { a: 1 }); t.update(ref, { b: 2 }); t.delete(ref); });
    expect(calls).toEqual([['set', 'original', ref, { a: 1 }], ['update', 'original', ref, { b: 2 }], ['delete', 'original', ref]]);
  });
});

describe('F15 real SDK 9.0.1 runner contract', () => {
  it('retries the converted code 10; does not retry the raw closed-transaction code 3', async () => {
    let runs = 0;
    const value = await realSdkRunner().runTransaction(async () => {
      runs += 1;
      if (runs === 1) throw new ClosedTransactionReadError(grpcError(3, CLOSED_MESSAGE));
      return 'second';
    });
    expect([value, runs]).toEqual(['second', 2]);
    let rawRuns = 0;
    const raw = grpcError(3, CLOSED_MESSAGE);
    await expect(realSdkRunner().runTransaction(async () => { rawRuns += 1; throw raw; })).rejects.toBe(raw);
    expect(rawRuns).toBe(1);
  });
});

describe('F15 ledger over the real SDK runner (in-memory documents)', () => {
  it('settleOperation consume: 2nd read closed once → re-run, one commit, consumed once, no fence', async () => {
    const w = await world();
    w.seedResult();
    w.store.fault = closedOnce(secondRead);
    const next = await w.ledger.settleOperation({ ownerUserId: OWNER, operationId: OP }, w.toReady, 'consume');
    expect(next?.status).toBe('ready');
    expect([w.store.attempts, w.store.commits]).toEqual([2, 1]);
    expect((await w.setup.inspectByOperation(OP))?.state).toBe('consumed');
    expect(w.events('consume')).toBe(1);
    expect(w.fenced()).toBe(false);
    expect(await w.setup.availableCount(OWNER)).toBe(2);
  });

  it('reconcileOperation consume: closed read once → reconcile_consume once, no refund', async () => {
    const w = await world();
    w.seedResult();
    w.store.fault = closedOnce(secondRead);
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: OP }))
      .toEqual({ disposition: 'consumed', changed: true });
    expect([w.store.attempts, w.store.commits]).toEqual([2, 1]);
    expect(w.events('reconcile_consume')).toBe(1);
    expect(w.events('reconcile_refund')).toBe(0);
    expect(w.fenced()).toBe(false);
    expect(await w.setup.availableCount(OWNER)).toBe(2);
  });

  it('reconcileOperation refund: the LAST read (pool) closed once → no write left by attempt 1, one refund + fence', async () => {
    const w = await world();
    w.clock.ms = NOW + 31 * 60 * 1000;
    w.store.fault = closedOnce((path) => path.startsWith('readingCreditPools/'));
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: OP }))
      .toEqual({ disposition: 'refunded', changed: true });
    expect([w.store.attempts, w.store.commits]).toEqual([2, 1]);
    expect(w.events('reconcile_refund')).toBe(1);
    expect(w.fenced()).toBe(true);
    expect(w.memory.docs.get(`readingOperations/${OP}`)?.status).toBe('failed');
    expect(await w.setup.availableCount(OWNER)).toBe(3);
  });

  it('another code 3 message is not retried: one attempt, nothing written, same error', async () => {
    const w = await world();
    w.seedResult();
    const before = w.snapshot();
    const other = grpcError(3, '3 INVALID_ARGUMENT: Some other argument problem.');
    w.store.fault = { attempts: 'first', read: secondRead, error: () => other };
    await expect(w.ledger.settleOperation({ ownerUserId: OWNER, operationId: OP }, w.toReady, 'consume')).rejects.toBe(other);
    expect([w.store.attempts, w.store.commits]).toEqual([1, 0]);
    expect(w.snapshot()).toBe(before);
  });

  it('a commit-phase closed-transaction error is not converted and not retried', async () => {
    const w = await world();
    w.seedResult();
    const before = w.snapshot();
    const commit = grpcError(3, CLOSED_MESSAGE);
    w.store.commitError = commit;
    await expect(w.ledger.settleOperation({ ownerUserId: OWNER, operationId: OP }, w.toReady, 'consume')).rejects.toBe(commit);
    expect([w.store.attempts, w.store.commits]).toEqual([1, 0]);
    expect(w.snapshot()).toBe(before);
  });

  it('closed on every attempt: the SDK stops at its 5-attempt limit, the error surfaces, nothing written', async () => {
    const w = await world();
    w.seedResult();
    const before = w.snapshot();
    w.store.fault = { attempts: 'every', read: secondRead, error: () => grpcError(3, CLOSED_MESSAGE) };
    const error = await w.ledger.settleOperation({ ownerUserId: OWNER, operationId: OP }, w.toReady, 'consume')
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ClosedTransactionReadError);
    expect(isClosedTransactionRead((error as Error).cause)).toBe(true);
    expect([w.store.attempts, w.store.commits]).toEqual([5, 0]);
    expect(w.snapshot()).toBe(before);
    expect((await w.setup.inspectByOperation(OP))?.state).toBe('reserved');
  });
});
