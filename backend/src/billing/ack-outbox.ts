/**
 * Durable server-only queue for a Play acknowledgement that failed after
 * the purchase was verified and bound. The document id is a hash. The raw
 * token stays in this collection so a later retry can call Play; it is
 * never returned to a client or written to a log.
 */
import { createHash } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import type { AppConfig } from '../config.js';
import type { FirestoreLike } from './entitlement-repository.js';

/** Backoff stays inside Play's 3-day acknowledgement window. */
export const ACK_RETRY_DELAYS_MS: readonly number[] = [
  60_000,
  5 * 60_000,
  15 * 60_000,
  60 * 60_000,
  3 * 3_600_000,
  6 * 3_600_000,
  12 * 3_600_000,
  24 * 3_600_000,
];

export const ACK_LEASE_MS = 2 * 60_000;
export const ACK_LOST_GRACE_MS = 15 * 60_000;
export const ACK_OVERDUE_MS = 60 * 3_600_000;
/** Extra spacing after the first eight attempts, still inside Play's 3 days. */
export const ACK_TAIL_DELAY_MS = 6 * 3_600_000;
/** Stop automatic retries two hours before Play's 72-hour refund window. */
export const ACK_WINDOW_MS = 70 * 3_600_000;

export type AckOutboxStatus = 'pending' | 'done' | 'closed';

export type AckOutboxEntry = {
  id: string;
  platform: 'android';
  productId: string;
  purchaseToken: string;
  ownerIdentityKey: string;
  attempts: number;
  status: AckOutboxStatus;
  lastReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
  nextAttemptAtMs?: number;
  scheduleFailed?: boolean;
  leaseUntilMs?: number;
};

export interface AckOutbox {
  readonly durable: boolean;
  create(entry: AckOutboxEntry): Promise<boolean>;
  get(id: string): Promise<AckOutboxEntry | null>;
  claimAttempt(
    id: string,
    nowMs: number,
    leaseMs: number,
  ): Promise<AckOutboxEntry | null>;
  update(id: string, patch: Partial<AckOutboxEntry>): Promise<void>;
  listPending(limit: number): Promise<AckOutboxEntry[]>;
}

export function ackOutboxId(platform: string, purchaseToken: string): string {
  return createHash('sha256')
    .update(`${platform}:${purchaseToken}`, 'utf8')
    .digest('hex');
}

/** One worker wins. A live lease, or a finished entry, claims nothing. */
export function nextClaim(
  entry: AckOutboxEntry | null,
  nowMs: number,
  leaseMs: number,
): AckOutboxEntry | null {
  if (!entry || entry.status !== 'pending') return null;
  if ((entry.leaseUntilMs ?? 0) > nowMs) return null;
  return {
    ...entry,
    attempts: entry.attempts + 1,
    leaseUntilMs: nowMs + leaseMs,
    updatedAtMs: nowMs,
  };
}

export class InMemoryAckOutbox implements AckOutbox {
  readonly durable = true;
  private readonly entries = new Map<string, AckOutboxEntry>();

  async create(entry: AckOutboxEntry): Promise<boolean> {
    if (this.entries.has(entry.id)) return false;
    this.entries.set(entry.id, { ...entry });
    return true;
  }

  async get(id: string): Promise<AckOutboxEntry | null> {
    const entry = this.entries.get(id);
    return entry ? { ...entry } : null;
  }

  async claimAttempt(id: string, nowMs: number, leaseMs: number) {
    const next = nextClaim(this.entries.get(id) ?? null, nowMs, leaseMs);
    if (!next) return null;
    this.entries.set(id, next);
    return { ...next };
  }

  async update(id: string, patch: Partial<AckOutboxEntry>): Promise<void> {
    const entry = this.entries.get(id);
    if (entry) this.entries.set(id, { ...entry, ...patch });
  }

  async listPending(limit: number): Promise<AckOutboxEntry[]> {
    return [...this.entries.values()]
      .filter((entry) => entry.status === 'pending')
      .slice(0, limit)
      .map((entry) => ({ ...entry }));
  }
}

type AckQuery = {
  limit(n: number): {
    get(): Promise<{ docs: Array<{ data(): AckOutboxEntry }> }>;
  };
};

type AckStore = FirestoreLike & {
  collection(name: string): ReturnType<FirestoreLike['collection']> & {
    where(field: string, op: string, value: string): AckQuery;
  };
};

export class FirestoreAckOutbox implements AckOutbox {
  readonly durable = true;

  constructor(
    private readonly db: AckStore,
    private readonly collection = 'billingAckOutbox',
  ) {}

  private doc(id: string) {
    return this.db.collection(this.collection).doc(id);
  }

  async create(entry: AckOutboxEntry): Promise<boolean> {
    const ref = this.doc(entry.id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.exists) return false;
      tx.set(ref, { ...entry });
      return true;
    });
  }

  async get(id: string): Promise<AckOutboxEntry | null> {
    const snap = await this.doc(id).get();
    return snap.exists ? (snap.data() as AckOutboxEntry) : null;
  }

  async claimAttempt(id: string, nowMs: number, leaseMs: number) {
    const ref = this.doc(id);
    return this.db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const current = snap.exists ? (snap.data() as AckOutboxEntry) : null;
      const next = nextClaim(current, nowMs, leaseMs);
      if (!next) return null;
      tx.update(ref, { ...next });
      return next;
    });
  }

  async update(id: string, patch: Partial<AckOutboxEntry>): Promise<void> {
    await this.db.runTransaction(async (tx) => {
      const ref = this.doc(id);
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      tx.update(ref, { ...patch });
    });
  }

  async listPending(limit: number): Promise<AckOutboxEntry[]> {
    const collection = this.db.collection(this.collection) as unknown as {
      where(field: string, op: string, value: string): AckQuery;
    };
    const snap = await collection.where('status', '==', 'pending').limit(limit).get();
    return snap.docs.map((doc) => doc.data());
  }
}

let shared: Firestore | null = null;

/** Null unless production has a real Firestore. A vanished queue is not used. */
export function createAckOutbox(config: AppConfig): AckOutbox | null {
  if (!config.entitlementDurableRequired || !config.firebaseProjectId) return null;
  try {
    shared ??= new Firestore({
      projectId: config.firebaseProjectId,
      databaseId: config.firestoreDatabaseId,
    });
    return new FirestoreAckOutbox(shared as unknown as AckStore);
  } catch {
    return null;
  }
}
