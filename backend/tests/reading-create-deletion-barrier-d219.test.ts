/**
 * D-219 G1 — account-deletion barrier on reading-operation CREATE (PO D-219 §5).
 *
 * FirestoreReadingOperationRepository.createIfAbsent reads the deletion barrier
 * (accountDeletionReceipts/{receiptId}) as the FIRST read of its transaction, before any
 * write and before the idempotency replay. A deleted / being-deleted owner gets no new
 * operation, idempotency key, admission slot, reservation or replay; AccountDeletedError is
 * rethrown as is (never turned into ReadingStorageUnavailable) and the service answers the
 * existing final code 'forbidden' with the AccountDeletedError kept as cause. Owners without a
 * barrier keep the exact previous write set (+1 read).
 *
 * LOCAL ONLY: in-memory recording store with optimistic concurrency (a read document changed
 * before commit → the transaction is retried, like Firestore). No Firestore, no emulator, no
 * route, no production data. Does not import tests/helpers, src/server, account-deletion or
 * production-wiring.
 */
import { describe, expect, it } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
  findAccountDeletedError,
} from '../src/account/deletion-barrier.js';
import {
  FirestoreReadingOperationRepository,
  ReadingStorageUnavailable,
  idempotencyKeyFor,
} from '../src/reading/operation-repository.js';
import { ReadingOperationError, ReadingOperationService } from '../src/reading/operation-service.js';
import { SCHEMA_VERSION, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { DEFAULT_READING_ADMISSION_LIMITS, readingAdmissionRefs } from '../src/reading/reading-admission.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import type { ReadingCreditGate } from '../src/reading/reading-credit-gate.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';

const T0 = Date.parse('2026-12-06T09:00:00Z');
const clock = { now: () => new Date(T0) };
const OWNER = 'sub:d219-g1-deleted-owner';
const OTHER = 'sub:d219-g1-normal-owner';
const opId = (n: number) => n.toString(16).padStart(32, 'a');

type Doc = Record<string, unknown>;

class RecordingStore {
  readonly docs = new Map<string, Doc>();
  readonly versions = new Map<string, number>();
  /** Transactional reads per attempt, in order. */
  readonly reads: string[][] = [];
  /** Committed write paths per transaction. */
  readonly commits: string[][] = [];
  attempts = 0;
  readAfterWrite = 0;
  /** Fires once, after a transaction body ran and before its commit (a concurrent writer). */
  race: ((store: RecordingStore) => void) | null = null;
  /** Transactional reads of paths starting with this prefix fail (storage error). */
  failGetOn: string | null = null;

  ref(path: string) {
    return { path, get: async () => this.snap(path) };
  }

  collection(name: string) {
    return { doc: (id: string) => this.ref(`${name}/${id}`) };
  }

  snap(path: string) {
    const data = this.docs.get(path);
    return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
  }

  put(path: string, data: Doc): void {
    this.docs.set(path, structuredClone(data));
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      this.attempts += 1;
      const seen = new Map<string, number>();
      const pending: Array<[string, Doc | null]> = [];
      const reads: string[] = [];
      this.reads.push(reads);
      const pathOf = (ref: unknown) => (ref as { path: string }).path;
      const tx = {
        get: (ref: unknown) => {
          const p = pathOf(ref);
          if (pending.length > 0) {
            this.readAfterWrite += 1;
            throw new Error('read after write');
          }
          if (this.failGetOn && p.startsWith(this.failGetOn)) throw new Error('storage down');
          reads.push(p);
          seen.set(p, this.versions.get(p) ?? 0);
          return Promise.resolve(this.snap(p));
        },
        set: (ref: unknown, data: Doc) => {
          pending.push([pathOf(ref), structuredClone(data)]);
        },
        update: (ref: unknown, data: Doc) => {
          const p = pathOf(ref);
          pending.push([p, { ...(this.docs.get(p) ?? {}), ...structuredClone(data) }]);
        },
        delete: (ref: unknown) => {
          pending.push([pathOf(ref), null]);
        },
      };
      const result = await fn(tx as unknown as FirestoreTransactionLike);
      if (this.race) {
        const racer = this.race;
        this.race = null;
        racer(this);
      }
      const conflict = [...seen].some(([p, v]) => (this.versions.get(p) ?? 0) !== v);
      if (conflict) continue;
      for (const [p, d] of pending) {
        if (d === null) this.docs.delete(p);
        else this.docs.set(p, d);
        this.versions.set(p, (this.versions.get(p) ?? 0) + 1);
      }
      this.commits.push(pending.map(([p]) => p));
      return result;
    }
    throw new Error('transaction aborted');
  }
}

const asFirestore = (store: RecordingStore) => store as unknown as FirestoreLike;
const barrierPath = (owner: string) => `${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(owner)}`;
const writeBarrier = (store: RecordingStore, owner: string) => store.put(barrierPath(owner), { status: 'deleting' });
const snapshot = (store: RecordingStore) => JSON.stringify([...store.docs.entries()].sort());

function record(owner: string, n = 1): ReadingOperationRecord {
  return {
    schemaVersion: SCHEMA_VERSION,
    operationId: opId(n),
    ownerUserId: owner,
    readingType: 'palm',
    language: 'tr',
    status: 'waiting',
    createdAtMs: T0,
    readyAtMs: T0 + 60_000,
    updatedAtMs: T0,
    sourceRequestId: `src-request-${n}`,
    resultId: null,
    failureCode: null,
    acceleratedAtMs: null,
    gemDebitId: null,
    executionStartedAtMs: null,
    executionMode: null,
    coffeeIntention: null,
    coffeeInputContract: null,
    coffeeCaptureContract: null,
  } as ReadingOperationRecord;
}

const keyOf = (r: ReadingOperationRecord) =>
  idempotencyKeyFor({ ownerUserId: r.ownerUserId, readingType: r.readingType, sourceRequestId: r.sourceRequestId });

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (error) {
    return error;
  }
  return null;
}

describe('D-219 G1 repository: barrier is the first read of the create transaction', () => {
  it('no barrier: same write set as before (operation, key, admission, rate); +1 read — the barrier, first', async () => {
    const store = new RecordingStore();
    const repo = new FirestoreReadingOperationRepository(asFirestore(store));
    const rec = record(OTHER, 1);
    const stored = await repo.createIfAbsent(rec, keyOf(rec));
    expect(stored).toEqual({ created: true, record: rec });
    const refs = readingAdmissionRefs(asFirestore(store), OTHER, DEFAULT_READING_ADMISSION_LIMITS.createRateWindowMs, T0);
    const admissionPath = (refs.admission as unknown as { path: string }).path;
    const ratePath = (refs.rate as unknown as { path: string }).path;
    expect(store.reads).toHaveLength(1);
    const [first, keyPath, ...rest] = store.reads[0];
    expect(first).toBe(barrierPath(OTHER));
    expect(keyPath.startsWith('readingOperationKeys/')).toBe(true);
    expect(rest).toEqual([admissionPath, ratePath]);
    expect(store.commits).toHaveLength(1);
    expect([...store.commits[0]].sort()).toEqual([`readingOperations/${opId(1)}`, keyPath, admissionPath, ratePath].sort());
    expect(store.docs.has(barrierPath(OTHER))).toBe(false);
    expect(store.readAfterWrite).toBe(0);
  });

  it('barrier present → AccountDeletedError as is (not ReadingStorageUnavailable), zero writes, only the barrier read', async () => {
    const store = new RecordingStore();
    writeBarrier(store, OWNER);
    const before = snapshot(store);
    const repo = new FirestoreReadingOperationRepository(asFirestore(store));
    const rec = record(OWNER, 2);
    const error = await failure(repo.createIfAbsent(rec, keyOf(rec)));
    expect(error).toBeInstanceOf(AccountDeletedError);
    expect(error).not.toBeInstanceOf(ReadingStorageUnavailable);
    expect(store.reads).toEqual([[barrierPath(OWNER)]]);
    expect(store.commits).toEqual([]);
    expect(snapshot(store)).toBe(before);
  });

  it('idempotent replay after the barrier is refused too; nothing is written', async () => {
    const store = new RecordingStore();
    const repo = new FirestoreReadingOperationRepository(asFirestore(store));
    const rec = record(OWNER, 3);
    expect((await repo.createIfAbsent(rec, keyOf(rec))).created).toBe(true);
    writeBarrier(store, OWNER);
    const before = snapshot(store);
    const commitsBefore = store.commits.length;
    const error = await failure(repo.createIfAbsent(rec, keyOf(rec)));
    expect(error).toBeInstanceOf(AccountDeletedError);
    expect(store.commits).toHaveLength(commitsBefore);
    expect(snapshot(store)).toBe(before);
  });

  it('race: the barrier commits while the create transaction is in flight → retried, refused, nothing written', async () => {
    const store = new RecordingStore();
    const repo = new FirestoreReadingOperationRepository(asFirestore(store));
    store.race = (s) => writeBarrier(s, OWNER);
    const rec = record(OWNER, 4);
    const error = await failure(repo.createIfAbsent(rec, keyOf(rec)));
    expect(error).toBeInstanceOf(AccountDeletedError);
    expect(store.attempts).toBe(2);
    expect(store.commits).toEqual([]);
    expect([...store.docs.keys()]).toEqual([barrierPath(OWNER)]);
  });

  it('race control: a concurrent barrier of ANOTHER owner does not touch this create (no retry, created)', async () => {
    const store = new RecordingStore();
    const repo = new FirestoreReadingOperationRepository(asFirestore(store));
    store.race = (s) => writeBarrier(s, OWNER);
    const rec = record(OTHER, 5);
    expect((await repo.createIfAbsent(rec, keyOf(rec))).created).toBe(true);
    expect(store.attempts).toBe(1);
    expect(store.docs.has(`readingOperations/${opId(5)}`)).toBe(true);
  });

  it('storage failures keep ReadingStorageUnavailable (barrier read failing, transaction failing)', async () => {
    const failingRead = new RecordingStore();
    failingRead.failGetOn = ACCOUNT_DELETION_RECEIPTS;
    const rec = record(OTHER, 6);
    const e1 = await failure(new FirestoreReadingOperationRepository(asFirestore(failingRead)).createIfAbsent(rec, keyOf(rec)));
    expect(e1).toBeInstanceOf(ReadingStorageUnavailable);
    expect(failingRead.commits).toEqual([]);
    expect(failingRead.docs.size).toBe(0);
    const failingTx = new RecordingStore();
    failingTx.runTransaction = async () => {
      throw new Error('deadline exceeded');
    };
    const e2 = await failure(new FirestoreReadingOperationRepository(asFirestore(failingTx)).createIfAbsent(rec, keyOf(rec)));
    expect(e2).toBeInstanceOf(ReadingStorageUnavailable);
    expect(failingTx.docs.size).toBe(0);
  });
});

describe('D-219 G1 service: deleted owner → final forbidden, no operation / key / admission / reservation write', () => {
  it('credits off: forbidden with the AccountDeletedError cause; normal owners keep the existing create', async () => {
    const store = new RecordingStore();
    writeBarrier(store, OWNER);
    const before = snapshot(store);
    const service = new ReadingOperationService(
      new FirestoreReadingOperationRepository(asFirestore(store)),
      clock,
      provisionalWaitPolicy(),
      () => opId(7),
    );
    const error = await failure(service.create({ ownerUserId: OWNER, readingType: 'palm', sourceRequestId: 'src-request-7' }));
    expect(error).toBeInstanceOf(ReadingOperationError);
    expect((error as ReadingOperationError).code).toBe('forbidden');
    expect(findAccountDeletedError(error)).toBeInstanceOf(AccountDeletedError);
    expect(snapshot(store)).toBe(before);

    const created = await service.create({ ownerUserId: OTHER, readingType: 'palm', sourceRequestId: 'src-request-8' });
    expect(created).toMatchObject({ ownerUserId: OTHER, status: 'waiting', operationId: opId(7) });
  });

  it('credits on (real ledger): the deleted owner gets no reservation and no operation; forbidden', async () => {
    const store = new RecordingStore();
    const ledger = new FirestoreReadingCreditLedger(asFirestore(store), clock);
    await ledger.grant({ ownerUserId: OWNER, units: 3, grantKey: 'g-d219-g1' });
    writeBarrier(store, OWNER);
    const before = snapshot(store);

    const reserveError = await failure(
      ledger.reserveForCreate({ ownerUserId: OWNER, readingType: 'palm', idempotencyKey: 'idem-d219-g1', proposedOperationId: opId(9) }),
    );
    expect(findAccountDeletedError(reserveError)).toBeInstanceOf(AccountDeletedError);
    expect(snapshot(store)).toBe(before);

    const gate: ReadingCreditGate = {
      enabled: true,
      mode: 'enforced',
      reserveForCreate: (input) => ledger.reserveForCreate(input),
      releaseReservation: async () => undefined,
      authorizeProviderCall: async () => ({ ok: false, reason: 'test' }),
      consume: async () => undefined,
      refund: async () => undefined,
      holdUnknown: async () => undefined,
    };
    const service = new ReadingOperationService(
      new FirestoreReadingOperationRepository(asFirestore(store)),
      clock,
      provisionalWaitPolicy(),
      () => opId(10),
      gate,
    );
    const error = await failure(service.create({ ownerUserId: OWNER, readingType: 'palm', sourceRequestId: 'src-request-10' }));
    expect(error).toBeInstanceOf(ReadingOperationError);
    expect((error as ReadingOperationError).code).toBe('forbidden');
    expect(findAccountDeletedError(error)).toBeInstanceOf(AccountDeletedError);
    expect(snapshot(store)).toBe(before);
  });
});
