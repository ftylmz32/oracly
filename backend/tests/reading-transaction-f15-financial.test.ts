/**
 * E-07 F15 — KATMAN 2: controlled fault injection, financial outcome.
 *
 * NOT emulator evidence and NOT production evidence. No network: the REAL
 * `@google-cloud/firestore` 9.0.1 Transaction runner (its retry loop, retry
 * decision and attempt limit) drives the ledger over in-memory documents; the
 * FIRST `tx.get` of attempt 1 rejects once with the raw
 * `3 INVALID_ARGUMENT: Transaction is invalid or closed.` error.
 * Proves: the ledger runner converts that read error, the real SDK runner
 * re-runs the callback exactly once, attempt 1 leaves no write, and the money
 * outcome is exactly-once: one consume (no refund, no fence), or one refund +
 * fence with the user's credit back once. The emulator file
 * (emulator/reading-transaction-f15.test.ts) covers the real server response.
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

const CLOSED_MESSAGE = '3 INVALID_ARGUMENT: Transaction is invalid or closed.';
const closedError = () => Object.assign(new Error(CLOSED_MESSAGE), { code: 3 });

type SdkTransaction = { runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> };

/** A real SDK Transaction; no read goes through it, so commit/rollback send nothing; no backoff wait. */
function realSdkRunner(): SdkTransaction {
  const span = { setAttributes() {}, addEvent() {} };
  const fakeFirestore = {
    batch: () => ({ _reset() {}, isEmpty: true, _opCount: 0 }),
    _traceUtil: { startActiveSpan: (_name: string, fn: (s: typeof span) => unknown) => fn(span) },
    request: async () => { throw new Error('no network in this test'); },
  };
  const Ctor = Transaction as unknown as new (firestore: unknown, tag: string, options?: unknown) => SdkTransaction;
  const tx = new Ctor(fakeFirestore, 'f15-financial');
  (tx as unknown as { _backoff: unknown })._backoff = { backoffAndWait: async () => {}, resetToMax() {} };
  return tx;
}

/** In-memory documents inside the real SDK runner; attempt 1's FIRST read fails once (closed). */
class FirstReadClosedStore implements FirestoreLike {
  attempts = 0;
  commits = 0;
  injected = 0;
  readsPerAttempt: number[] = [];
  /** Raw errors seen by the store (before the ledger runner), with their attempt. */
  rawErrors: Array<{ attempt: number; read: number; code: unknown }> = [];

  constructor(readonly memory: MemoryDocumentStore) {}

  collection(name: string) {
    return this.memory.collection(name);
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return realSdkRunner().runTransaction(() => {
      this.attempts += 1;
      const attempt = this.attempts;
      this.readsPerAttempt.push(0);
      return this.memory.runTransaction(async (inner) => {
        const faulty: FirestoreTransactionLike = {
          get: (ref: FirestoreDocRefLike) => {
            const read = (this.readsPerAttempt[attempt - 1] += 1);
            if (attempt === 1 && read === 1 && this.injected === 0) {
              this.injected += 1;
              const error = closedError();
              this.rawErrors.push({ attempt, read, code: error.code });
              return Promise.reject(error);
            }
            return inner.get(ref);
          },
          set: (ref, data) => inner.set(ref, data),
          update: (ref, data) => inner.update(ref, data),
          delete: (ref) => inner.delete(ref),
        };
        const result = await fn(faulty);
        this.commits += 1;
        return result;
      });
    });
  }
}

const NOW = Date.parse('2026-12-01T09:00:00.000Z');
const OWNER = 'sub:f15-financial-owner';
const OP = 'f15f'.padEnd(32, '0');
const resultId = `coffee_${OP}`;
const CONSUMES = ['consume', 'reconcile_consume', 'resolve_consume'];
const RETURNS = ['refund', 'abandon', 'resolve_refund', 'revoke_unused', 'reconcile_refund'];

async function world() {
  const memory = new MemoryDocumentStore();
  const clock = { ms: NOW, now() { return new Date(this.ms); } };
  const setup = new FirestoreReadingCreditLedger(memory, clock);
  await setup.grantPurchasedPack({
    ownerUserId: OWNER, platform: 'android', productId: 'fortune_pack_3', units: 3, storeKey: 'gp:f15-financial',
  });
  await setup.reserveForCreate({
    ownerUserId: OWNER, readingType: 'coffee', idempotencyKey: 'f15-financial-idem', proposedOperationId: OP,
  });
  const record: ReadingOperationRecord = {
    schemaVersion: SCHEMA_VERSION, operationId: OP, ownerUserId: OWNER, readingType: 'coffee', language: 'tr',
    status: 'processing', createdAtMs: NOW, readyAtMs: NOW, updatedAtMs: NOW, sourceRequestId: 'f15-financial-src',
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: NOW,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null,
  };
  memory.docs.set(`readingOperations/${OP}`, toStoredDocument(record));
  const store = new FirstReadClosedStore(memory);
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  const events = (actions: string[]) => [...memory.docs.entries()]
    .filter(([p, d]) => p.startsWith('readingCreditEvents/') && d.operationId === OP && actions.includes(String(d.action))).length;
  const fenced = () => memory.docs.has(`readingCreditFences/${OP}`);
  const seedResult = () => memory.docs.set(`readingOperationResults/${OP}`, {
    ownerUserId: OWNER, operationId: OP, readingType: 'coffee', resultId,
  });
  const toReady = (r: ReadingOperationRecord): ReadingOperationRecord =>
    ({ ...r, status: 'ready', resultId, failureCode: null });
  return { memory, clock, store, ledger, setup, events, fenced, seedResult, toReady };
}

/** Attempt 1 failed on its first read (nothing else read), attempt 2 committed once. */
function expectOneInjectedRetry(store: FirstReadClosedStore) {
  expect(store.rawErrors).toEqual([{ attempt: 1, read: 1, code: 3 }]);
  expect(store.readsPerAttempt[0]).toBe(1);
  expect([store.attempts, store.commits]).toEqual([2, 1]);
}

describe('F15 KATMAN 2 (injected, not emulator): first read closed once → exactly-once money outcome', () => {
  it('settleOperation consume: one consume, no refund, no fence, other credits untouched', async () => {
    const w = await world();
    w.seedResult();
    const next = await w.ledger.settleOperation({ ownerUserId: OWNER, operationId: OP }, w.toReady, 'consume');
    expectOneInjectedRetry(w.store);
    expect(next?.status).toBe('ready');
    expect((await w.setup.inspectByOperation(OP))?.state).toBe('consumed');
    expect(w.events(CONSUMES)).toBe(1);
    expect(w.events(['consume'])).toBe(1);
    expect(w.events(RETURNS)).toBe(0);
    expect(w.fenced()).toBe(false);
    expect(w.memory.docs.get(`readingOperations/${OP}`)?.status).toBe('ready');
    expect(await w.setup.availableCount(OWNER)).toBe(2);
  });

  it('settleOperation refund: one refund + fence, the credit back once', async () => {
    const w = await world();
    const toFailed = (r: ReadingOperationRecord): ReadingOperationRecord =>
      ({ ...r, status: 'failed', failureCode: 'unavailable' });
    await w.ledger.settleOperation({ ownerUserId: OWNER, operationId: OP }, toFailed, 'refund');
    expectOneInjectedRetry(w.store);
    expect(w.events(RETURNS)).toBe(1);
    expect(w.events(['refund'])).toBe(1);
    expect(w.events(CONSUMES)).toBe(0);
    expect(w.fenced()).toBe(true);
    expect(await w.setup.inspectByOperation(OP)).toBeNull();
    expect(await w.setup.availableCount(OWNER)).toBe(3);
  });

  it('reconcileOperation with a stored result: one reconcile_consume, no refund, no fence', async () => {
    const w = await world();
    w.seedResult();
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: OP }))
      .toEqual({ disposition: 'consumed', changed: true });
    expectOneInjectedRetry(w.store);
    expect(w.events(CONSUMES)).toBe(1);
    expect(w.events(['reconcile_consume'])).toBe(1);
    expect(w.events(RETURNS)).toBe(0);
    expect(w.fenced()).toBe(false);
    expect(await w.setup.availableCount(OWNER)).toBe(2);
  });

  it('due reconcileOperation without a result: one reconcile_refund + fence, the credit back once', async () => {
    const w = await world();
    w.clock.ms = NOW + 2 * 60 * 60 * 1000;
    expect(await w.ledger.reconcileOperation({ ownerUserId: OWNER, operationId: OP }))
      .toEqual({ disposition: 'refunded', changed: true });
    expectOneInjectedRetry(w.store);
    expect(w.events(RETURNS)).toBe(1);
    expect(w.events(['reconcile_refund'])).toBe(1);
    expect(w.events(CONSUMES)).toBe(0);
    expect(w.fenced()).toBe(true);
    expect(w.memory.docs.get(`readingOperations/${OP}`)?.status).toBe('failed');
    expect(await w.setup.inspectByOperation(OP)).toBeNull();
    expect(await w.setup.availableCount(OWNER)).toBe(3);
  });
});
