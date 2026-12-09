/**
 * E-07 F15 — KATMAN 1: closed-transaction injection (real emulator response,
 * forced rollback). A real emulator "Transaction is invalid or closed" on a
 * transactional READ, the transaction closed by a FORCED external rollback.
 *
 * Root cause (F15): when a transactional batchGetDocuments stream fails before
 * any response (emulator `Transaction lock timeout`), retry-request re-sends
 * the same request with the same, now closed, transaction id and the read ends
 * as `3 INVALID_ARGUMENT: Transaction is invalid or closed.` — not retried by
 * the SDK. The ledger's runner turns exactly that read failure into ABORTED so
 * the SDK re-runs the whole callback.
 *
 * Why lock forcing was dropped: the shared-lock design (B only failed at
 * commit) and the exclusive-lock chain (32 blockers; run 2026-12-01 02:46:29,
 * one `Transaction lock timeout` on A's COMMIT path, 0 read-path timeouts,
 * 0 closed reads) did not produce the target error: the emulator acquires a
 * commit's locks in ONE acquireLocks call at StronglyConsistentReadWriteView
 * init, so A's commit timed out by itself and B's read never waited.
 *
 * Forcing now (no timing, no lock order assumptions):
 *  1. the ledger call (settleOperation (a) / due reconcileOperation (b)) runs
 *     on the real emulator; its attempt 1 does its FIRST `tx.get` normally,
 *     which starts the transaction;
 *  2. before the SECOND `tx.get` of attempt 1 the observed store reads the
 *     transaction id from the SDK 9.0.1 Transaction (internal field
 *     `_transactionIdPromise`, test code only) and rolls that transaction back
 *     from OUTSIDE via the emulator's own REST endpoint
 *     `POST http://$FIRESTORE_EMULATOR_HOST/v1/projects/demo-oracly/databases/(default)/documents:rollback`;
 *  3. the second read is then sent with the closed id → the emulator answers
 *     `INVALID_ARGUMENT: Transaction is invalid or closed`
 *     (server log: EmulatorTransactionManager.reuseExisting ← batchGetDocuments)
 *     → ledger runner → ABORTED → the SDK rolls back and re-runs the callback
 *     with `retryTransaction` = the closed id → attempt 2 settles.
 * PROVES: the real emulator's closed-transaction READ response, the ledger
 * runner's conversion of it (attempt 1 rejected with ClosedTransactionReadError
 * code 10 before any commit), the real SDK retry accepted by the emulator (new
 * transaction id), and the final financial state (no double consume/refund).
 * DOES NOT PROVE: that a lock timeout closes the transaction — here the close is
 * a rollback forced by the test, not the emulator's lock timeout; nor the
 * transport (retry-request) re-send chain that carries the closed id in
 * production — here the SDK itself sends the closed id on the next read; nor
 * anything about production Firestore.
 * Every observed raw read error is recorded with its attempt and read index.
 * A `E07_F15_WINDOW` line marks the file's wall-clock window for the log
 * summary tool (artifacts/test-runs/20261130-q41/e07-emu-summary.mjs).
 * Emulator only (FIRESTORE_EMULATOR_HOST on loopback, project demo-oracly, the
 * rollback request goes only to that host); fake identities; per-run prefix.
 * Not production evidence.
 */
import { createHash } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../src/billing/entitlement-repository.js';
import { SCHEMA_VERSION, toStoredDocument, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { READING_CREDIT_FENCES } from '../src/reading/reading-credit-fence.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { isClosedTransactionRead } from '../src/reading/reading-transaction.js';

const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\]):\d+$/;
const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!LOOPBACK.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';
const firestore = new Firestore({ projectId, host, ssl: false });
const raw = firestore as unknown as FirestoreLike;

const run = `f15-${Date.now().toString(36)}`;
const h = (v: string) => createHash('sha256').update(`${run}-${v}`).digest('hex');
const owner = (n: string) => `sub:${h(`owner-${n}`).slice(0, 24)}`;
const opId = (n: string) => h(`op-${n}`).slice(0, 32);
const TWO_HOURS = 2 * 60 * 60 * 1000;
const setupLedger = new FirestoreReadingCreditLedger(raw, { now: () => new Date() });

/** Emulator-only REST endpoint; refuses anything but the loopback emulator of demo-oracly. */
function emulatorRollbackUrl() {
  if (!host || !LOOPBACK.test(host) || process.env.FIRESTORE_EMULATOR_HOST !== host) {
    throw new Error('firestore_emulator_not_local');
  }
  if (!projectId.startsWith('demo-')) throw new Error('firestore_emulator_project_not_demo');
  const url = new URL(`http://${host}/v1/projects/${projectId}/databases/(default)/documents:rollback`);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.host !== host) {
    throw new Error('firestore_emulator_not_local');
  }
  return url;
}

type ForcedClose = { attempt: number; beforeRead: number; transaction: string; status: number; body: string };

/** Rolls back `transaction` from outside the SDK (the emulator's REST rollback). */
async function rollbackOnEmulator(transaction: Uint8Array, attempt: number, beforeRead: number): Promise<ForcedClose> {
  const id = Buffer.from(transaction).toString('base64');
  const response = await fetch(emulatorRollbackUrl(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' }, // emulator admin token
    body: JSON.stringify({ transaction: id }),
    redirect: 'error',
    signal: AbortSignal.timeout(10_000),
  });
  return { attempt, beforeRead, transaction: id, status: response.status, body: (await response.text()).slice(0, 200) };
}

/** SDK 9.0.1 internals (transaction.js): `_transactionIdPromise` / `_prevTransactionId`. */
async function sdkTransactionId(tx: object): Promise<Uint8Array> {
  const pending = Reflect.get(tx, '_transactionIdPromise') as unknown;
  if (!(pending instanceof Promise)) throw new Error('sdk_internal_changed: _transactionIdPromise');
  const id = (await pending) as unknown;
  if (!(id instanceof Uint8Array) || id.length === 0) throw new Error('sdk_internal_changed: transaction id');
  return id;
}
function sdkPrevTransactionId(tx: object): string | null {
  const prev = Reflect.get(tx, '_prevTransactionId') as unknown;
  return prev instanceof Uint8Array ? Buffer.from(prev).toString('base64') : null;
}

type AttemptEnd = { attempt: number; callback: 'resolved' | 'rejected'; code?: unknown; name?: unknown };
type ReadError = { attempt: number; read: number; issuedAfterClose: boolean; ms: number; code: unknown; message: unknown };
type ReadTiming = { attempt: number; read: number; ms: number; ok: boolean };
type AttemptTx = { attempt: number; retryOf: string | null; transaction: string | null };

/**
 * The ledger's store over the real emulator: observes attempts and every raw
 * (pre-helper) read error; on attempt 1 it force-closes the transaction right
 * before the second read (once).
 */
class ObservedStore implements FirestoreLike {
  attempts = 0;
  readErrors: ReadError[] = [];
  /** Duration of every observed read (diagnostics only). */
  readTimings: ReadTiming[] = [];
  /** How each attempt's callback ended: 'rejected' = it never reached commit. */
  attemptEnds: AttemptEnd[] = [];
  /** Per attempt: the transaction id from its first read, and the SDK's retryTransaction id. */
  transactions: AttemptTx[] = [];
  forcedClose: ForcedClose | null = null;
  private closePending = true;

  collection(name: string) {
    return raw.collection(name);
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return raw.runTransaction((tx) => {
      this.attempts += 1;
      const attempt = this.attempts;
      const record: AttemptTx = { attempt, retryOf: sdkPrevTransactionId(tx), transaction: null };
      this.transactions.push(record);
      let reads = 0;
      const observedGet = async (target: FirestoreTransactionLike, ref: FirestoreDocRefLike) => {
        reads += 1;
        const read = reads;
        if (attempt === 1 && read === 2 && this.closePending) {
          this.closePending = false;
          this.forcedClose = await rollbackOnEmulator(await sdkTransactionId(target), attempt, read);
        }
        const issuedAfterClose = this.forcedClose !== null;
        const startedMs = Date.now();
        try {
          const snapshot = await target.get(ref);
          this.readTimings.push({ attempt, read, ms: Date.now() - startedMs, ok: true });
          if (read === 1) record.transaction = Buffer.from(await sdkTransactionId(target)).toString('base64');
          return snapshot;
        } catch (error) {
          const ms = Date.now() - startedMs;
          const e = error as { code?: unknown; message?: unknown };
          this.readTimings.push({ attempt, read, ms, ok: false });
          this.readErrors.push({ attempt, read, issuedAfterClose, ms, code: e.code, message: e.message });
          throw error;
        }
      };
      const observed = new Proxy(tx, {
        get: (target, property) => {
          if (property === 'get') return (ref: FirestoreDocRefLike) => observedGet(target, ref);
          const value = Reflect.get(target, property, target) as unknown;
          return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
        },
      });
      return fn(observed).then((value) => {
        this.attemptEnds.push({ attempt, callback: 'resolved' });
        return value;
      }, (error: unknown) => {
        const e = error as { code?: unknown; name?: unknown };
        this.attemptEnds.push({ attempt, callback: 'rejected', code: e.code, name: e.name });
        throw error;
      });
    });
  }
}

/** Local wall-clock stamp (same clock as the emulator's firestore-debug.log). */
function localStamp(d = new Date()) {
  const p = (n: number, w = 2) => n.toString().padStart(w, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds(), 3)}`;
}

async function paidOperation(who: string, n: string, agoMs: number, withResult: boolean) {
  await setupLedger.grantPurchasedPack({
    ownerUserId: who, platform: 'android', productId: 'fortune_pack_1', units: 1, storeKey: `gp:${h(`store-${n}`)}`,
  });
  const r = await setupLedger.reserveForCreate({
    ownerUserId: who, readingType: 'coffee', idempotencyKey: `${run}-idem-${n}`, proposedOperationId: opId(n),
  });
  const at = Date.now() - agoMs;
  const record: ReadingOperationRecord = {
    schemaVersion: SCHEMA_VERSION, operationId: r.operationId, ownerUserId: who, readingType: 'coffee', language: 'tr',
    status: 'processing', createdAtMs: at, readyAtMs: at, updatedAtMs: at, sourceRequestId: `${run}-src-${n}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: at,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null,
  };
  await firestore.collection('readingOperations').doc(r.operationId).set(toStoredDocument(record));
  if (withResult) {
    await firestore.collection('readingOperationResults').doc(r.operationId).set({
      ownerUserId: who, operationId: r.operationId, readingType: 'coffee', resultId: `coffee_${r.operationId}`,
    });
  }
  return r.operationId;
}

const eventCount = async (operationId: string, action: string) => (await firestore.collection('readingCreditEvents')
  .where('operationId', '==', operationId).where('action', '==', action).get()).size;
/** Same sets as the ledger's CONSUME_ACTIONS / RETURN_ACTIONS (audit trail of one operation). */
const CONSUMES = ['consume', 'reconcile_consume', 'resolve_consume'];
const RETURNS = ['refund', 'abandon', 'resolve_refund', 'revoke_unused', 'reconcile_refund'];
const eventTotal = async (operationId: string, actions: string[]) =>
  (await Promise.all(actions.map((action) => eventCount(operationId, action)))).reduce((sum, n) => sum + n, 0);
const fenceExists = async (operationId: string) =>
  (await firestore.collection(READING_CREDIT_FENCES).doc(operationId).get()).exists;
const opStatus = async (operationId: string) =>
  (await firestore.collection('readingOperations').doc(operationId).get()).data()?.status;

/** Runs the ledger call on the emulator; attempt 1 is force-closed before its second read. */
async function runWithForcedClose<T>(call: (ledger: FirestoreReadingCreditLedger) => Promise<T>) {
  const store = new ObservedStore();
  const ledger = new FirestoreReadingCreditLedger(store, { now: () => new Date() });
  const value = await call(ledger);
  return { value, store };
}

const shortId = (id: string | null | undefined) => (id ? `${id.slice(0, 12)}…(${id.length})` : id ?? null);

function expectForcedClosedRead(store: ObservedStore) {
  // Diagnostics only (message argument): rollback HTTP status, attempt-1 id
  // (shortened), read durations, attempt ends. The conditions are unchanged.
  const diagnostics = JSON.stringify({
    rollbackStatus: store.forcedClose?.status ?? null,
    rollbackBody: store.forcedClose?.status === 200 ? undefined : store.forcedClose?.body,
    attempt1Tx: shortId(store.transactions[0]?.transaction),
    attempt2Tx: shortId(store.transactions[1]?.transaction),
    attempt2RetryOf: shortId(store.transactions[1]?.retryOf),
    attempts: store.attempts,
    readTimings: store.readTimings,
    readErrors: store.readErrors,
    attemptEnds: store.attemptEnds,
  });
  // Forcing proof: the read after the forced rollback failed on the closed transaction.
  expect(store.readErrors.some((e) => isClosedTransactionRead(e)), diagnostics).toBe(true);
  expect(store.attempts, diagnostics).toBeGreaterThanOrEqual(2);
  expect(store.attempts, diagnostics).toBe(2); // exactly one re-run (auditor K4)
  // The closed-transaction error came from a READ (observed `tx.get`) of the
  // first attempt, and that attempt ended inside its callback with the ledger
  // runner's ABORTED — it never reached commit, so it is not a commit error.
  expect(store.readErrors.some((e) => e.attempt === 1 && isClosedTransactionRead(e)), diagnostics).toBe(true);
  expect(store.attemptEnds[0], diagnostics)
    .toMatchObject({ attempt: 1, callback: 'rejected', code: 10, name: 'ClosedTransactionReadError' });
  // The external rollback really happened (HTTP 200) on attempt 1's own
  // transaction, right before its second read.
  expect(store.forcedClose, diagnostics).toMatchObject({ attempt: 1, beforeRead: 2, status: 200 });
  expect(store.forcedClose?.transaction, diagnostics).toBe(store.transactions[0]?.transaction);
  // The closed read is exactly the read issued AFTER the rollback; the first read did not fail.
  expect(store.readErrors.filter((e) => e.attempt === 1), diagnostics).toHaveLength(1);
  expect(store.readErrors[0], diagnostics).toMatchObject({ attempt: 1, read: 2, issuedAfterClose: true, code: 3 });
  // Literal check, independent of the production regex (auditor K4).
  expect(store.readErrors[0]?.code, diagnostics).toBe(3);
  expect(String(store.readErrors[0]?.message), diagnostics).toContain('Transaction is invalid or closed');
  // The SDK re-ran with retryTransaction = the closed id, the emulator accepted
  // it and gave attempt 2 a different, live transaction; attempt 2 completed.
  expect(store.transactions[1], diagnostics).toMatchObject({ attempt: 2, retryOf: store.transactions[0]?.transaction });
  expect(typeof store.transactions[1]?.transaction, diagnostics).toBe('string');
  expect(store.transactions[1]?.transaction, diagnostics).not.toBe(store.transactions[0]?.transaction);
  expect(store.attemptEnds[store.attemptEnds.length - 1], diagnostics).toMatchObject({ callback: 'resolved' });
}

describe('E-07 F15 — closed-transaction injection (real emulator response, forced rollback)', () => {
  beforeAll(() => {
    console.log(`E07_F15_RUN=${run}`); // run trace for the summary tool, printed before the window opens
    console.log(`E07_F15_WINDOW begin=${localStamp()}`);
  });
  afterAll(() => { console.log(`E07_F15_WINDOW end=${localStamp()}`); });

  it('[F15] (a) settleOperation consume, closed-transaction injection (real emulator response, forced rollback): re-run, one consume, no refund, no fence', async () => {
    const a = owner('f15a');
    const operationId = await paidOperation(a, 'f15a', 0, true);
    const toReady = (r: ReadingOperationRecord): ReadingOperationRecord =>
      ({ ...r, status: 'ready', resultId: `coffee_${operationId}`, failureCode: null, updatedAtMs: Date.now() });
    const { value, store } = await runWithForcedClose(
      (ledger) => ledger.settleOperation({ ownerUserId: a, operationId }, toReady, 'consume'));
    expectForcedClosedRead(store);
    expect(value?.status).toBe('ready');
    expect((await setupLedger.inspectByOperation(operationId))?.state).toBe('consumed');
    expect(await eventCount(operationId, 'consume')).toBe(1);
    expect(await eventTotal(operationId, CONSUMES)).toBe(1); // no double consume
    expect(await eventTotal(operationId, RETURNS)).toBe(0); // no refund
    expect(await fenceExists(operationId)).toBe(false);
    expect(await opStatus(operationId)).toBe('ready');
    expect(await setupLedger.availableCount(a)).toBe(0);
  }, 60_000);

  it('[F15] (b) due reconcileOperation refund, closed-transaction injection (real emulator response, forced rollback): re-run, one refund + fence, credit back once', async () => {
    const a = owner('f15b');
    const operationId = await paidOperation(a, 'f15b', TWO_HOURS, false);
    const pool = await firestore.collection('readingCreditPools').where('ownerUserId', '==', a).get();
    expect(pool.size).toBe(1);
    const { value, store } = await runWithForcedClose(
      (ledger) => ledger.reconcileOperation({ ownerUserId: a, operationId }));
    expectForcedClosedRead(store);
    expect(value).toEqual({ disposition: 'refunded', changed: true });
    expect(await fenceExists(operationId)).toBe(true);
    expect(await eventCount(operationId, 'reconcile_refund')).toBe(1);
    expect(await eventTotal(operationId, RETURNS)).toBe(1); // no double refund
    expect(await eventTotal(operationId, CONSUMES)).toBe(0);
    expect(await opStatus(operationId)).toBe('failed');
    expect(await setupLedger.inspectByOperation(operationId)).toBeNull();
    expect(await setupLedger.availableCount(a)).toBe(1);
  }, 60_000);
});
