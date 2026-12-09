/**
 * Durable reading-operation store.
 * Production uses the existing Firestore client. Absence of Firestore fails
 * closed — never an in-process map pretending to be durable.
 */
import { createHash } from 'node:crypto';
import { Timestamp } from '@google-cloud/firestore';
import type { AppConfig } from '../config.js';
import { AccountDeletedError, assertNoDeletionBarrier } from '../account/deletion-barrier.js';
import { durableFirestoreFor } from '../firestore-client-factory.js';
import type {
  FirestoreDocRefLike,
  FirestoreDocSnapshotLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';
import type { OperationTransitionPort, PreparedOperationTransition } from './paid-reading-settlement.js';
import {
  parseStoredRecord,
  toStoredDocument,
  type ReadingOperationRecord,
} from './operation-model.js';
import {
  DEFAULT_READING_ADMISSION_LIMITS,
  ReadingAdmissionDenied,
  admitNewReadingInTx,
  readingAdmissionLimitsFromConfig,
  readingAdmissionRefs,
  releaseActiveReadingInTx,
  type ReadingAdmissionLimits,
} from './reading-admission.js';

const OPERATIONS = 'readingOperations';
const KEYS = 'readingOperationKeys';

export class ReadingStorageUnavailable extends Error {
  constructor() {
    super('reading_storage_unavailable');
    this.name = 'ReadingStorageUnavailable';
  }
}

export type CreateStored = {
  created: boolean;
  record: ReadingOperationRecord;
};

export interface ReadingOperationRepository {
  createIfAbsent(
    record: ReadingOperationRecord,
    idempotencyKey: string,
  ): Promise<CreateStored>;
  getById(operationId: string): Promise<ReadingOperationRecord | null>;
  /**
   * Owner-checked mutation inside one storage transaction.
   * Throws ReadingStorageUnavailable when missing or owned by someone else.
   */
  mutate(
    operationId: string,
    ownerUserId: string,
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
  ): Promise<ReadingOperationRecord>;
}

export class FirestoreReadingOperationRepository
  implements ReadingOperationRepository
{
  constructor(
    private readonly firestore: FirestoreLike,
    private readonly admissionLimits: ReadingAdmissionLimits = DEFAULT_READING_ADMISSION_LIMITS,
  ) {}

  async createIfAbsent(
    record: ReadingOperationRecord,
    idempotencyKey: string,
  ): Promise<CreateStored> {
    const keyRef = this.firestore.collection(KEYS).doc(documentIdFor(idempotencyKey));
    const opRef = this.firestore.collection(OPERATIONS).doc(record.operationId);
    try {
      return await this.firestore.runTransaction(async (tx) => {
        // D-219 G1 — account-deletion barrier: FIRST read of the create transaction, before any
        // write and before the idempotency replay. A deleted / being-deleted owner gets no new
        // operation, key, admission slot or replay (AccountDeletedError, never retried).
        await assertNoDeletionBarrier(tx, this.firestore, record.ownerUserId);
        const keySnap = await tx.get(keyRef);
        if (keySnap.exists) {
          const existingId = keySnap.data()?.operationId;
          if (typeof existingId !== 'string') {
            throw new ReadingStorageUnavailable();
          }
          const existing = await tx.get(
            this.firestore.collection(OPERATIONS).doc(existingId),
          );
          const parsed = parseStoredRecord(existing.data());
          if (!parsed) throw new ReadingStorageUnavailable();
          return { created: false, record: parsed };
        }
        const refs = readingAdmissionRefs(
          this.firestore,
          record.ownerUserId,
          this.admissionLimits.createRateWindowMs,
          record.createdAtMs,
        );
        const admissionSnap = await tx.get(refs.admission);
        const rateSnap = await tx.get(refs.rate);
        admitNewReadingInTx(tx, {
          ownerUserId: record.ownerUserId,
          nowMs: record.createdAtMs,
          limits: this.admissionLimits,
          admissionSnap,
          rateSnap,
          refs,
        });
        tx.set(opRef, toStoredDocument(record));
        tx.set(keyRef, {
          operationId: record.operationId,
          ownerUserId: record.ownerUserId,
          readingType: record.readingType,
          expiresAt: Timestamp.fromMillis(record.createdAtMs + 30 * 86_400_000),
        });
        return { created: true, record };
      });
    } catch (error) {
      if (
        error instanceof ReadingStorageUnavailable ||
        error instanceof ReadingAdmissionDenied ||
        error instanceof AccountDeletedError
      ) {
        throw error;
      }
      throw new ReadingStorageUnavailable();
    }
  }

  async getById(operationId: string): Promise<ReadingOperationRecord | null> {
    try {
      const snap = await this.firestore
        .collection(OPERATIONS)
        .doc(operationId)
        .get();
      if (!snap.exists) return null;
      return parseStoredRecord(snap.data());
    } catch {
      throw new ReadingStorageUnavailable();
    }
  }

  async mutate(
    operationId: string,
    ownerUserId: string,
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
  ): Promise<ReadingOperationRecord> {
    try {
      return await this.firestore.runTransaction(async (tx) => {
        const prepared = await this.prepareMutateWithin(tx, operationId, ownerUserId, apply);
        prepared.apply();
        return prepared.next;
      });
    } catch (error) {
      if (error instanceof ReadingStorageUnavailable) throw error;
      throw error;
    }
  }

  /**
   * D-211 — the transition of `mutate`, split into its READ phase (this call:
   * operation, then the admission slot when an active operation ends) and its
   * WRITE phase (`apply()`: admission release, then the operation document).
   * Same reads, same writes, same order as before; `mutate` is the
   * single-transaction wrapper. Runs inside the caller's transaction.
   */
  async prepareMutateWithin(
    tx: FirestoreTransactionLike,
    operationId: string,
    ownerUserId: string,
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
  ): Promise<PreparedOperationTransition> {
    const ref = this.firestore.collection(OPERATIONS).doc(operationId);
    const snap = await tx.get(ref);
    const current = parseStoredRecord(snap.data());
    if (!current || current.ownerUserId !== ownerUserId) {
      throw new ReadingStorageUnavailable();
    }
    const next = apply(current);
    if (next.operationId !== current.operationId) {
      throw new ReadingStorageUnavailable();
    }
    if (next.ownerUserId !== ownerUserId) {
      throw new ReadingStorageUnavailable();
    }
    let release: { snap: FirestoreDocSnapshotLike; ref: FirestoreDocRefLike } | null = null;
    if (isActive(current) && !isActive(next)) {
      const refs = readingAdmissionRefs(
        this.firestore,
        ownerUserId,
        this.admissionLimits.createRateWindowMs,
        next.updatedAtMs,
      );
      release = { snap: await tx.get(refs.admission), ref: refs.admission };
    }
    let applied = false;
    return Object.freeze({
      next,
      apply: (): void => {
        if (applied) throw new ReadingStorageUnavailable();
        applied = true;
        if (release) releaseActiveReadingInTx(tx, next.updatedAtMs, release.snap, release.ref);
        tx.set(ref, toStoredDocument(next));
      },
    });
  }
}

/**
 * D-211 F4 — the E-07 operation transition port of `settlePaidReading` for an
 * operation without a fortune credit: EXACTLY the writes of `mutate`
 * (admission-slot release when an active operation ends + operation document),
 * prepared inside the settlement transaction. Not bound by anything in src
 * (dark; the coffee spend flag is off and refused by the production wiring).
 */
export function createOperationTransitionPort(
  repository: FirestoreReadingOperationRepository,
): OperationTransitionPort {
  if (!(repository instanceof FirestoreReadingOperationRepository)) throw new ReadingStorageUnavailable();
  return Object.freeze({
    prepareTransitionWithin: (
      tx: FirestoreTransactionLike,
      input: { ownerUserId: string; operationId: string },
      apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    ) => repository.prepareMutateWithin(tx, input.operationId, input.ownerUserId, apply),
  });
}

export class FailClosedReadingOperationRepository
  implements ReadingOperationRepository
{
  async createIfAbsent(): Promise<CreateStored> {
    throw new ReadingStorageUnavailable();
  }

  async getById(): Promise<ReadingOperationRecord | null> {
    throw new ReadingStorageUnavailable();
  }

  async mutate(): Promise<ReadingOperationRecord> {
    throw new ReadingStorageUnavailable();
  }
}

export function createReadingOperationRepository(
  config: AppConfig,
): ReadingOperationRepository {
  if (!config.firebaseProjectId || !config.entitlementDurableRequired) {
    return new FailClosedReadingOperationRepository();
  }
  try {
    // WP3: one shared client from the central factory (gate-issued target).
    return new FirestoreReadingOperationRepository(
      durableFirestoreFor(config),
      readingAdmissionLimitsFromConfig(config),
    );
  } catch {
    return new FailClosedReadingOperationRepository();
  }
}

function isActive(record: ReadingOperationRecord): boolean {
  return record.status === 'waiting' || record.status === 'processing';
}

export function idempotencyKeyFor(input: {
  ownerUserId: string;
  readingType: string;
  sourceRequestId: string;
}): string {
  return `${input.ownerUserId}\0${input.readingType}\0${input.sourceRequestId}`;
}

function documentIdFor(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
