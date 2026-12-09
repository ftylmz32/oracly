/**
 * E-07 (D-32) — permanent fence for a refunded paid Coffee/Palm operation.
 *
 * Every fortune-credit refund writes `readingCreditFences/{operationId}` in
 * the SAME transaction that returns the credit. After that no provider
 * attempt may start, no result may be persisted, and no consume may happen
 * for that operation. Checks run inside the guarded writer's own transaction
 * (read before write), so a late worker can never publish a refunded reading.
 *
 * The fence is never written for a free or Soulmate operation (they never
 * hold a credit binding), so those paths only see "not fenced". No TTL:
 * account deletion removes it by `ownerUserId` (owner-commerce-sweep).
 */
import type {
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';

export const READING_CREDIT_FENCES = 'readingCreditFences';

/** Default wait before an unfinished paid operation is reconciled. UX only:
 * safety comes from the fence, never from this value. */
export const PAID_RECONCILE_DEFAULT_MS = 30 * 60 * 1000;
/** Floor: 12 min processing lease + 3 min Cloud Run request timeout + 2 min
 * image-provider timeout (`--timeout=180`, OPENAI_IMAGE_TIMEOUT_SECONDS=120). */
export const PAID_RECONCILE_FLOOR_MS = 17 * 60 * 1000;

/** No configuration can go below the floor. */
export function resolvePaidReconcileMs(requested?: number): number {
  const value = typeof requested === 'number' && Number.isFinite(requested)
    ? requested
    : PAID_RECONCILE_DEFAULT_MS;
  return Math.max(PAID_RECONCILE_FLOOR_MS, value);
}

/** A typed, never-retryable signal: this paid operation was refunded. */
export class ReadingFencedError extends Error {
  constructor() {
    super('reading_operation_fenced');
    this.name = 'ReadingFencedError';
  }
}

export function readingFenceRef(firestore: FirestoreLike, operationId: string) {
  return firestore.collection(READING_CREDIT_FENCES).doc(operationId);
}

/**
 * D-213 — the ONE fence writer (write phase of a caller's transaction; no
 * read). Same document and field order as every E-07 fence so far:
 * `{ schemaVersion: 1, ownerUserId, operationId, reason, atMs }`. Used by the
 * credit ledger's returns (reason = the ledger action) and exported for the
 * spend orchestrator's controlled refund (reason `controlled_refund`). The
 * caller must have read the account-deletion barrier in the same transaction.
 */
export function writeReadingFenceInTx(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  fence: Readonly<{ ownerUserId: string; operationId: string; reason: string; atMs: number }>,
): void {
  if (!fence || typeof fence.ownerUserId !== 'string' || fence.ownerUserId.length === 0 ||
      typeof fence.operationId !== 'string' || fence.operationId.length === 0 ||
      typeof fence.reason !== 'string' || fence.reason.length === 0 ||
      typeof fence.atMs !== 'number' || !Number.isSafeInteger(fence.atMs) || fence.atMs < 0) {
    throw new Error('reading_fence_invalid');
  }
  tx.set(readingFenceRef(firestore, fence.operationId), {
    schemaVersion: 1,
    ownerUserId: fence.ownerUserId,
    operationId: fence.operationId,
    reason: fence.reason,
    atMs: fence.atMs,
  });
}

/** Transactional check; call before any write of the same transaction. */
export async function assertNotFenced(
  tx: FirestoreTransactionLike,
  firestore: FirestoreLike,
  operationId: string,
): Promise<void> {
  if ((await tx.get(readingFenceRef(firestore, operationId))).exists) {
    throw new ReadingFencedError();
  }
}

/** Plain read, for gates that are not themselves writers (result fetch). */
export async function isReadingFenced(firestore: FirestoreLike, operationId: string): Promise<boolean> {
  return (await readingFenceRef(firestore, operationId).get()).exists;
}
