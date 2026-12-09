/**
 * E-07 F15 — ledger transaction runner.
 *
 * A transactional read whose gRPC stream fails before any response (for
 * example a lock timeout) is re-sent by the transport (retry-request) with the
 * SAME transaction id. The backend has already closed that transaction, so the
 * re-sent read fails with `3 INVALID_ARGUMENT: Transaction is invalid or
 * closed.`, which the SDK does not retry and which hides the original abort.
 *
 * Only that exact read failure is re-thrown as ABORTED (code 10, original in
 * `cause`), so the SDK rolls back and re-runs the callback with its own
 * bounded retry. A read failure means the commit was never sent: nothing of
 * the failed attempt is written. Every other error — another INVALID_ARGUMENT,
 * any commit error, any error of `runTransaction` itself — passes unchanged.
 * Only `tx.get` is wrapped; writes, timeouts and concurrency are untouched.
 * `tx.getAll` is NOT wrapped: a ledger callback that adds a `getAll` read
 * would not get this protection (none uses it today).
 */
import type {
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';

const INVALID_ARGUMENT = 3;
const ABORTED = 10;
const CLOSED_TRANSACTION = /Transaction is invalid or closed/;

/** A transactional read hit a transaction the backend had already closed. */
export class ClosedTransactionReadError extends Error {
  readonly code = ABORTED;

  constructor(cause: unknown) {
    super('transaction_read_on_closed_transaction', { cause });
    this.name = 'ClosedTransactionReadError';
  }
}

export function isClosedTransactionRead(error: unknown): boolean {
  if (error == null || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === INVALID_ARGUMENT && typeof message === 'string' && CLOSED_TRANSACTION.test(message);
}

function guardReads(tx: FirestoreTransactionLike): FirestoreTransactionLike {
  const get = async (ref: FirestoreDocRefLike): Promise<FirestoreDocSnapshotLike> => {
    try {
      return await tx.get(ref);
    } catch (error) {
      if (isClosedTransactionRead(error)) throw new ClosedTransactionReadError(error);
      throw error;
    }
  };
  return new Proxy(tx, {
    get(target, property) {
      if (property === 'get') return get;
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export function runLedgerTransaction<T>(
  firestore: FirestoreLike,
  fn: (tx: FirestoreTransactionLike) => Promise<T>,
): Promise<T> {
  return firestore.runTransaction((tx) => fn(guardReads(tx)));
}
