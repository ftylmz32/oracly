/**
 * Server-first Play acknowledgement.
 * Entitlement claim must already have succeeded. A failed ack never
 * revokes that claim. Tokens are stored for retry and never logged.
 *
 * G10A — durable job:
 *  - Automatic retries are bounded by time, not by a count: they stop at
 *    `createdAtMs + PLAY_ACK_DEADLINE_MS - PLAY_ACK_SAFETY_MS`.
 *  - A job that stops automatic retries is `closed` with `recoverable: true`
 *    (time budget spent). It is never deleted, the
 *    automatic sweep never retries it, and `recoverPremiumAck` (reverify
 *    first) or a fresh client verify (re-enqueue) can still finish it.
 *  - `recoverable: false` closes only on a definitive Play purchase state.
 *  - Every state write is fenced by a lease token taken in a transaction:
 *    a worker whose lease was taken over cannot write.
 *  - Exactly-once acknowledge is NOT claimed: an uncertain ack (timeout or
 *    network) is retried and Play answers "already acknowledged" → done.
 */

import { createHash, randomUUID } from 'node:crypto';
import { FieldPath, Timestamp } from '@google-cloud/firestore';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../config.js';
import { createRequestId, logSafe } from '../logging.js';
import type {
  EntitlementBindingRepository,
  FirestoreLike,
  FirestoreQueryCollectionLike,
  FirestoreQueryLike,
  FirestoreQuerySnapshotLike,
  FirestoreQueryStoreLike,
} from './entitlement-repository.js';
import {
  FirestoreEntitlementRepository,
  PREMIUM_ACK_MISSING_INDEX_FALLBACK,
  PREMIUM_ACK_OWNER_HASH_READER,
  VERIFIED_SUB_IDENTITY,
  ackJobOwnerHash,
  identityOwnerHash,
  premiumAckIndexWrites,
  purchaseBindingKey,
  readPlayAckDeliveryEvidence,
  reopenedAckJob,
  sharedDurableFirestore,
  type PlayAckDeliveryEvidence,
  type PlayAckWrite,
} from './entitlement-repository.js';
import { deletionBarrierExists } from '../account/deletion-barrier.js';
import { runLedgerTransaction } from '../reading/reading-transaction.js';
import {
  PLAY_ACK_DEADLINE_MS,
  PLAY_ACK_REQUEST_TIMEOUT_MS,
} from './google-play-acknowledge.js';
import type { PlayAcknowledgeOutcome } from './google-play-acknowledge.js';
import type { PremiumAckTaskScheduler } from './premium-ack-wake.js';
import { withTimeout } from './with-timeout.js';
import type {
  BillingVerifyRequest,
  BillingVerifyResult,
  PlayAcknowledgeResult,
} from './types.js';

const COLLECTION = 'billingAckOutbox';

/** Verify happens after the purchase: stop automatic retries one hour early. */
export const PLAY_ACK_SAFETY_MS = 60 * 60 * 1000;
/** One job per lease: reverify + one ack call. Longer than the ack timeout. */
export const PLAY_ACK_LEASE_MS = 2 * 60 * 1000;
/** A final attempt is scheduled this long before the automatic budget ends. */
export const PLAY_ACK_FINAL_ATTEMPT_LEAD_MS = 15 * 60 * 1000;
/**
 * G10C — outer bound of one reverify or one acknowledge call as seen by the
 * outbox (the Play client bounds token 10 s + request 20 s inside). Two such
 * calls fit in one lease.
 */
export const PLAY_ACK_CALL_TIMEOUT_MS = 35 * 1000;
/** G10C — a sweep stops taking new jobs after this; the rest wait for the next delivery. */
export const PLAY_ACK_SWEEP_BUDGET_MS = 90 * 1000;
/** G10C — Cloud Run request timeout of the sweep/recover routes (deployment setting). */
export const PLAY_ACK_ROUTE_LIMIT_MS = 180 * 1000;
/**
 * G10C — the second automatic recovery runs after the Play window closed
 * (budget start + 72 h + 1 h): a Play auto-refund is then visible to the
 * reverify, closes the job and is reflected (G10B).
 */
export const PLAY_ACK_FINAL_RECOVER_AFTER_MS = PLAY_ACK_DEADLINE_MS + 60 * 60 * 1000;
/** G10C-INDEX — jobs per outbox listing page (sweep and recover-all). */
export const PLAY_ACK_LIST_PAGE_SIZE = 100;
/** G10C-INDEX — parallel job reads per step of the legacy `index` listing. */
export const PLAY_ACK_LEGACY_READ_CHUNK = 25;

if (PLAY_ACK_LEASE_MS <= PLAY_ACK_REQUEST_TIMEOUT_MS) {
  throw new Error('play_ack_lease_shorter_than_request_timeout');
}
if (PLAY_ACK_LEASE_MS <= 2 * PLAY_ACK_CALL_TIMEOUT_MS) {
  throw new Error('play_ack_lease_shorter_than_two_calls');
}
if (PLAY_ACK_SWEEP_BUDGET_MS + 2 * PLAY_ACK_CALL_TIMEOUT_MS >= PLAY_ACK_ROUTE_LIMIT_MS) {
  throw new Error('play_ack_sweep_budget_exceeds_route_limit');
}

export type AckJob = {
  id: string;
  /** Legacy schema owner (D-216: absent on new-schema and terminal jobs). */
  identityKey?: string;
  /** D-216 new schema: sha256Hex(identityKey) of a verified `sub:` identity. */
  ownerHash?: string;
  /** D-216 — the owner account was deleted (open job kept, identity removed). */
  ownerDeleted?: boolean;
  platform: 'android';
  productId: string;
  purchaseToken: string;
  attempts: number;
  createdAtMs: number;
  nextAttemptAtMs: number;
  status: 'pending' | 'done' | 'closed';
  lastReason: string;
  /** closed only. true: automatic retries stopped, recovery may finish it. */
  recoverable?: boolean;
  /** Last failure reason, kept when `lastReason` becomes a closing reason. */
  lastFailure?: string;
  /** Fencing token of the current lease holder, or null. */
  leaseOwner?: string | null;
  leaseUntilMs?: number;
  /** Play purchase time when known. The budget starts at the earlier of this and createdAtMs. */
  purchaseTimeMs?: number;
  /** How many times a closed job was reopened by a fresh verify. */
  reopenCount?: number;
  /** D-216 — definitive close (done / closed recoverable:false) time. */
  terminalAtMs?: number;
  /** D-216 — TTL field (terminal only): terminalAtMs + 7 days. Never on an open job. */
  expireAt?: Timestamp;
  /** D-216 (P-3) — automatic budget spent: operator review required since / due by (+24 h). */
  reviewRequiredAtMs?: number;
  reviewDueAtMs?: number;
};

/** pending-due: sweep · pending: settle after a fresh verify · recover: stalled jobs. */
export type AckClaimMode = 'due' | 'pending' | 'recover';

export type AckLease = { job: AckJob; lease: string };

/**
 * G10C-INDEX — listing cursor: the last job of the previous page. Due pages
 * are ordered by (`nextAttemptAtMs`, document id), recoverable pages by
 * document id.
 */
export type AckCursor = { id: string; nextAttemptAtMs?: number };

export type AckPageRequest = {
  limit: number;
  after?: AckCursor;
  /** Legacy listing only: stop reading jobs at this wall-clock time (first step always runs). */
  deadlineMs?: number;
  clock?: () => number;
};

/**
 * G10C-INDEX — one listing page. `query`: Firestore query (composite index).
 * `legacy-index`: the old `index` document (a store without queries, or
 * `fallback: 'index_missing'` when the query failed with FAILED_PRECONDITION).
 * `list`: an outbox without pages (memory) returned its whole list.
 * A legacy page holds every match after the cursor (no limit); `hasMore` is
 * then true only when its read was cut by `deadlineMs`.
 */
export type AckPage = {
  jobs: AckJob[];
  hasMore: boolean;
  next?: AckCursor;
  source: 'query' | 'legacy-index' | 'list';
  fallback?: 'index_missing';
};

/**
 * D-216 — `account_deleted`: the owner's deletion barrier exists; no job was
 * written or reopened (P-5: no new ack job after the barrier).
 */
export type AckEnqueueResult = 'enqueued' | 'duplicate' | 'account_deleted';

export type PremiumAckOutbox = {
  /**
   * `ownerIdentity`: the authenticated identity the job belongs to. The
   * durable outbox reads its deletion barrier inside the enqueue
   * transaction (required for a new-schema job, which stores only a hash).
   */
  enqueue(job: AckJob, ownerIdentity?: string): Promise<AckEnqueueResult>;
  /** Atomic. Null when the job is missing, not eligible, or leased by someone else. */
  /**
   * `nowMs` (real clock) decides lease freedom and the new lease end.
   * G10C: `dueAtMs` (≥ nowMs, early task delivery) only widens the due check.
   */
  claim(id: string, input: AckClaimInput): Promise<AckLease | null>;
  /** Every write below is applied only while `lease` is the current lease; true when applied. */
  markDone(id: string, lease: string): Promise<boolean>;
  close(id: string, reason: string, lease: string, options?: { recoverable?: boolean; lastFailure?: string }): Promise<boolean>;
  recordFailure(id: string, reason: string, nextAttemptAtMs: number, lease: string): Promise<boolean>;
  /** Drops the lease without a state change (recovery that could not finish). */
  release(id: string, lease: string, lastFailure?: string): Promise<boolean>;
  listDue(nowMs: number): Promise<AckJob[]>;
  listRecoverable(): Promise<AckJob[]>;
  get(id: string): Promise<AckJob | null>;
  /** G10C-INDEX — optional paged listings; the sweep / recover-all use them when present. */
  listDuePage?(dueAtMs: number, page: AckPageRequest): Promise<AckPage>;
  listRecoverablePage?(page: AckPageRequest): Promise<AckPage>;
  /**
   * D-205 — delivery gate: read-only evidence that the job's purchase was
   * delivered (committed binding, entitlement-repository). Checked before
   * every Play acknowledge call; THROWS when it cannot be read (transient).
   * The production outbox (createPremiumAckOutbox) always has it; an outbox
   * without it (development / test memory outbox) acknowledges unchecked.
   */
  deliveryEvidence?(job: AckJob): Promise<PlayAckDeliveryEvidence>;
};

export function ackJobId(platform: string, purchaseToken: string): string {
  return createHash('sha256').update(`${platform}:${purchaseToken}`).digest('hex');
}

/**
 * D-216 Faz 1 — SECURITY GATE (default CLOSED). While false every writer
 * keeps the legacy schema (`identityKey`). When true a new job stores only
 * `ownerHash = sha256Hex(identityKey)` of a verified `sub:` identity and no
 * `identityKey`. Production has no switch: changing it is a code change.
 * It may only open while the Faz 0 reader (PREMIUM_ACK_OWNER_HASH_READER)
 * is present: checked at module load and on every call.
 */
export const PREMIUM_ACK_OWNER_HASH_WRITES = false as boolean;
if (PREMIUM_ACK_OWNER_HASH_WRITES && PREMIUM_ACK_OWNER_HASH_READER !== true) {
  throw new Error('premium_ack_owner_hash_writes_without_reader');
}

/** D-216 — owner fields of a new ack job; null: no job may be created (fail closed). */
export type AckOwnerFields = { identityKey: string } | { ownerHash: string };

/**
 * D-216 Faz 1 (P-6) — gate closed: the legacy `{ identityKey }` (unchanged
 * behaviour). Gate open: `{ ownerHash }` for a verified `sub:<24 hex>`
 * identity only; `ip:` / `tok:` / anything else → null (no ack job; the
 * binding / entitlement decision is not affected). `ownerHashWrites` is a
 * test seam only; production callers never pass it.
 */
export function premiumAckOwnerFields(
  identityKey: string,
  ownerHashWrites: boolean = PREMIUM_ACK_OWNER_HASH_WRITES,
): AckOwnerFields | null {
  if (!ownerHashWrites) return { identityKey };
  if (PREMIUM_ACK_OWNER_HASH_READER !== true) return null;
  if (typeof identityKey !== 'string' || !VERIFIED_SUB_IDENTITY.test(identityKey)) return null;
  return { ownerHash: identityOwnerHash(identityKey) };
}

/**
 * D-216 — the one builder of a new Play acknowledge job (verify route,
 * purchase recovery, settle). `id` is always ackJobId('android', token) =
 * the binding document id. Null when the owner may not get a job.
 */
export function premiumPlayAckWrite(input: {
  identityKey: string;
  productId: string;
  purchaseToken: string;
  nowMs: number;
  purchaseTimeMs?: number;
  ownerHashWrites?: boolean;
}): PlayAckWrite | null {
  const owner = premiumAckOwnerFields(input.identityKey, input.ownerHashWrites);
  if (!owner) return null;
  return {
    ...(input.purchaseTimeMs != null ? { purchaseTimeMs: input.purchaseTimeMs } : {}),
    id: ackJobId('android', input.purchaseToken),
    ...owner,
    platform: 'android',
    productId: input.productId,
    purchaseToken: input.purchaseToken,
    attempts: 0,
    createdAtMs: input.nowMs,
    nextAttemptAtMs: input.nowMs,
    status: 'pending',
    lastReason: 'awaiting_ack',
  };
}

/** D-216 (P-2) — a definitive close keeps the minimal technical record for this long (local policy; TTL field only). */
export const PLAY_ACK_TERMINAL_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** D-216 (P-3) — operator review target after the automatic budget is spent. */
export const PLAY_ACK_REVIEW_DUE_MS = 24 * 60 * 60 * 1000;

/**
 * D-216 (P-2) — removed atomically, in the same fenced write, by a
 * definitive close (done / closed recoverable:false): raw token, owner
 * identity / hash, failure detail, lease and review markers.
 */
export const PLAY_ACK_TERMINAL_REMOVED_FIELDS = [
  'purchaseToken',
  'identityKey',
  'ownerHash',
  'ownerDeleted',
  'lastFailure',
  'leaseOwner',
  'leaseUntilMs',
  'reviewRequiredAtMs',
  'reviewDueAtMs',
] as const;

/** D-216 (P-1) — an open (pending / recoverable) job never carries a TTL field. */
const PLAY_ACK_OPEN_REMOVED_FIELDS = ['expireAt', 'terminalAtMs'] as const;

/**
 * End of automatic retries. After this the job is stalled (closed + recoverable).
 * Starts at the earlier of the purchase time (when Play reported it) and the
 * first server verify; a reopen keeps the oldest of both.
 */
export function ackBudgetEndMs(job: Pick<AckJob, 'createdAtMs' | 'purchaseTimeMs'>): number {
  return ackBudgetStartMs(job) + PLAY_ACK_DEADLINE_MS - PLAY_ACK_SAFETY_MS;
}

/** Earlier of the Play purchase time (when known) and the first server verify. */
export function ackBudgetStartMs(job: Pick<AckJob, 'createdAtMs' | 'purchaseTimeMs'>): number {
  const purchase = readPurchaseTimeMs(job);
  return purchase == null ? job.createdAtMs : Math.min(job.createdAtMs, purchase);
}

/** Internal verify field (Play purchase time). Undefined when absent or invalid. */
export function readPurchaseTimeMs(source: unknown): number | undefined {
  const value = (source as { purchaseTimeMs?: unknown } | null)?.purchaseTimeMs;
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * Backoff 5 min · 2^attempts, capped by the step limit (5 h 20 min) and the
 * 6 h ceiling. Never schedules past the budget end: the last slot is moved to
 * `end - PLAY_ACK_FINAL_ATTEMPT_LEAD_MS`, then the budget end (stall).
 */
export function nextAckAttemptAtMs(job: Pick<AckJob, 'createdAtMs' | 'attempts' | 'purchaseTimeMs'>, nowMs: number): number {
  const end = ackBudgetEndMs(job);
  const next = nowMs + backoffMs(job.attempts);
  if (next < end) return next;
  const finalAt = end - PLAY_ACK_FINAL_ATTEMPT_LEAD_MS;
  return nowMs < finalAt ? finalAt : end;
}

/**
 * G10C — next attempt after a failure while processing the slot `slotMs`
 * (an early-delivered wake's atMs, else now). Always STRICTLY later than the
 * processed slot, so the failure never re-requests the task it is running
 * (same name → 409 → no task left). The final slot (`end - lead`) advances
 * to `end` (stall + recovery); `end` itself advances by 1 ms (stall).
 * The returned value is both `nextAttemptAtMs` and the wake task time.
 */
export function nextAckAttemptAfterSlotMs(
  job: Pick<AckJob, 'createdAtMs' | 'attempts' | 'purchaseTimeMs'>,
  nowMs: number,
  slotMs: number = nowMs,
): number {
  const slot = Math.max(nowMs, slotMs);
  const next = nextAckAttemptAtMs(job, nowMs);
  if (next > slot) return next;
  const fromSlot = nextAckAttemptAtMs(job, slot);
  return fromSlot > slot ? fromSlot : slot + 1;
}

export type AckClaimInput = { nowMs: number; mode: AckClaimMode; leaseMs?: number; dueAtMs?: number };

function claimable(job: AckJob, input: AckClaimInput): boolean {
  const { mode, nowMs } = input;
  // Lease freedom always on the real clock (never an early task's atMs).
  const free = !job.leaseOwner || Number(job.leaseUntilMs ?? 0) <= nowMs;
  if (!free) return false;
  if (mode === 'recover') return job.status === 'closed' && job.recoverable === true;
  if (job.status !== 'pending') return false;
  const dueAt = Math.max(nowMs, input.dueAtMs ?? nowMs);
  return mode === 'pending' || job.nextAttemptAtMs <= dueAt;
}

type AckWrite =
  | { kind: 'done' }
  | { kind: 'close'; reason: string; recoverable: boolean; lastFailure?: string }
  | { kind: 'failure'; reason: string; nextAttemptAtMs: number }
  | { kind: 'release'; lastFailure?: string };

/** D-216 — a fenced write: fields to set and fields to remove, applied atomically. */
type AckFencedWrite = { patch: Record<string, unknown>; remove: readonly string[] };

/**
 * Shared by both outboxes. Null = rejected (lease lost or state changed).
 * D-216: a definitive close (done / closed recoverable:false) removes the
 * raw token, owner identity / hash, failure detail and lease in the SAME
 * write and sets `terminalAtMs` + `expireAt` (TTL field only, 7 days). An
 * open or recoverable job never gets `expireAt` (P-1); a recoverable close
 * records the operator review (`reviewRequiredAtMs`, due +24 h; the first
 * one is kept). Nothing here deletes, consumes or refunds anything.
 */
function fencedPatch(job: AckJob, lease: string, write: AckWrite, nowMs: number): AckFencedWrite | null {
  if (!lease || job.leaseOwner !== lease) return null;
  const released = { leaseOwner: null, leaseUntilMs: 0 };
  const terminal = (patch: Record<string, unknown>): AckFencedWrite => ({
    patch: {
      ...patch,
      terminalAtMs: nowMs,
      expireAt: Timestamp.fromMillis(nowMs + PLAY_ACK_TERMINAL_RETENTION_MS),
    },
    remove: PLAY_ACK_TERMINAL_REMOVED_FIELDS,
  });
  const open = (patch: Record<string, unknown>): AckFencedWrite => ({ patch, remove: PLAY_ACK_OPEN_REMOVED_FIELDS });
  switch (write.kind) {
    case 'done':
      return terminal({ status: 'done', lastReason: 'acknowledged', recoverable: false });
    case 'close': {
      if (job.status === 'done') return null;
      if (!write.recoverable) return terminal({ status: 'closed', lastReason: write.reason, recoverable: false });
      const requiredAt = typeof job.reviewRequiredAtMs === 'number' && Number.isFinite(job.reviewRequiredAtMs)
        ? job.reviewRequiredAtMs
        : nowMs;
      return open({
        status: 'closed',
        lastReason: write.reason,
        recoverable: true,
        ...(write.lastFailure ? { lastFailure: write.lastFailure } : {}),
        reviewRequiredAtMs: requiredAt,
        reviewDueAtMs: requiredAt + PLAY_ACK_REVIEW_DUE_MS,
        ...released,
      });
    }
    case 'failure':
      if (job.status !== 'pending') return null;
      return open({
        attempts: Number(job.attempts ?? 0) + 1,
        lastReason: write.reason,
        lastFailure: write.reason,
        nextAttemptAtMs: write.nextAttemptAtMs,
        ...released,
      });
    case 'release':
      return open({ ...(write.lastFailure ? { lastFailure: write.lastFailure } : {}), ...released });
  }
}

/** D-216 — the stored document after a fenced write (memory outbox / full replace). */
function appliedAckDocument(current: Record<string, unknown>, write: AckFencedWrite): Record<string, unknown> {
  const next: Record<string, unknown> = { ...current, ...write.patch };
  for (const key of write.remove) {
    if (!(key in write.patch)) delete next[key];
  }
  return next;
}

export class MemoryPlayAckOutbox implements PremiumAckOutbox {
  private readonly jobs = new Map<string, AckJob>();
  readonly deliveryEvidence?: (job: AckJob) => Promise<PlayAckDeliveryEvidence>;

  /** D-205 — optional delivery gate (development / test only outbox). */
  constructor(deliveryEvidence?: (job: AckJob) => Promise<PlayAckDeliveryEvidence>) {
    if (deliveryEvidence) this.deliveryEvidence = deliveryEvidence;
  }

  async enqueue(job: AckJob): Promise<AckEnqueueResult> {
    const existing = this.jobs.get(job.id);
    if (existing && (existing.status === 'pending' || existing.status === 'done')) {
      return 'duplicate';
    }
    this.jobs.set(job.id, reopenedAckJob(existing, job, job.createdAtMs) as AckJob);
    return 'enqueued';
  }

  async claim(id: string, input: AckClaimInput): Promise<AckLease | null> {
    // Synchronous check-and-set: atomic within this process.
    const job = this.jobs.get(id);
    if (!job || !claimable(job, input)) return null;
    const lease = randomUUID();
    job.leaseOwner = lease;
    job.leaseUntilMs = input.nowMs + (input.leaseMs ?? PLAY_ACK_LEASE_MS);
    return { job: { ...job }, lease };
  }

  private write(id: string, lease: string, write: AckWrite): boolean {
    const job = this.jobs.get(id);
    if (!job) return false;
    const fenced = fencedPatch(job, lease, write, Date.now());
    if (!fenced) return false;
    this.jobs.set(id, appliedAckDocument(job as unknown as Record<string, unknown>, fenced) as unknown as AckJob);
    return true;
  }

  async markDone(id: string, lease: string): Promise<boolean> {
    return this.write(id, lease, { kind: 'done' });
  }

  async close(id: string, reason: string, lease: string, options: { recoverable?: boolean; lastFailure?: string } = {}): Promise<boolean> {
    return this.write(id, lease, { kind: 'close', reason, recoverable: options.recoverable === true, lastFailure: options.lastFailure });
  }

  async recordFailure(id: string, reason: string, nextAttemptAtMs: number, lease: string): Promise<boolean> {
    return this.write(id, lease, { kind: 'failure', reason, nextAttemptAtMs });
  }

  async release(id: string, lease: string, lastFailure?: string): Promise<boolean> {
    return this.write(id, lease, { kind: 'release', lastFailure });
  }

  async listDue(nowMs: number): Promise<AckJob[]> {
    return [...this.jobs.values()]
      .filter((job) => job.status === 'pending' && job.nextAttemptAtMs <= nowMs)
      .map((job) => ({ ...job }));
  }

  async listRecoverable(): Promise<AckJob[]> {
    return [...this.jobs.values()]
      .filter((job) => job.status === 'closed' && job.recoverable === true)
      .map((job) => ({ ...job }));
  }

  async get(id: string): Promise<AckJob | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }
}

/** G10C-INDEX — how the durable outbox lists jobs. */
export type AckListMode = 'query' | 'legacy-index';

type FirestoreAckOutboxOptions = {
  /** `query`: the store must offer queries (else the constructor throws). Default: detected. */
  mode?: 'query' | 'auto';
  /** One WARNING on the first legacy-index listing (counts only). */
  log?: FastifyBaseLogger;
  /**
   * D-205 — delivery gate on the SAME store: the binding collection whose
   * committed binding proves delivery before a Play acknowledge. Absent →
   * no gate (direct test construction only; createPremiumAckOutbox sets it).
   */
  delivery?: { bindingCollection?: string };
};

/**
 * D-216 C1 — the listing query failed with FAILED_PRECONDITION (composite
 * index missing). Never answered from the legacy `index` document: the
 * sweep / recovery reports it as an ERROR signal (`indexFallback` count,
 * route log `premium_ack_index_fallback` / errorCode `index_missing`) and
 * leaves every job untouched. Fixed message: no token, id or project.
 */
export class PremiumAckIndexMissing extends Error {
  constructor() {
    super('premium_ack_index_missing');
    this.name = 'PremiumAckIndexMissing';
  }
}

/** Firestore FAILED_PRECONDITION (gRPC 9): the query needs a composite index that does not exist (yet). */
export function isMissingIndexError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 9 || code === 'failed-precondition' || code === 'FAILED_PRECONDITION';
}

function compareDue(a: AckCursor, b: AckCursor): number {
  const byTime = Number(a.nextAttemptAtMs ?? 0) - Number(b.nextAttemptAtMs ?? 0);
  if (byTime !== 0) return byTime;
  return compareId(a, b);
}

function compareId(a: { id: string }, b: { id: string }): number {
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

function isDueJob(job: AckJob, dueAtMs: number): boolean {
  return job.status === 'pending' && job.nextAttemptAtMs <= dueAtMs;
}

function isStalledJob(job: AckJob): boolean {
  return job.status === 'closed' && job.recoverable === true;
}

export class FirestorePlayAckOutbox implements PremiumAckOutbox {
  private mode: AckListMode | null = null;
  private legacyWarned = false;
  readonly deliveryEvidence?: (job: AckJob) => Promise<PlayAckDeliveryEvidence>;

  constructor(
    private readonly firestore: FirestoreLike,
    private readonly collection: string = COLLECTION,
    private readonly options: FirestoreAckOutboxOptions = {},
  ) {
    if (options.delivery) {
      const bindingCollection = options.delivery.bindingCollection;
      // Read only: one binding document, no transaction, no write.
      this.deliveryEvidence = (job) => readPlayAckDeliveryEvidence(firestore, job, bindingCollection);
    }
    if (options.mode === 'query') {
      if (!FirestorePlayAckOutbox.offersQueries(firestore, collection)) {
        throw new Error('ack_outbox_query_unavailable');
      }
      this.mode = 'query';
    }
  }

  /**
   * G10C-INDEX — production construction: the store TYPE must offer
   * queries. The mode is still read from the instance (K1-b): the real
   * client always has `where`, so it always lists by query and uses the
   * legacy document only after a FAILED_PRECONDITION (composite index
   * missing). A test double injected in place of the client without `where`
   * lists through the legacy document instead of failing the construction
   * (which would drop the factory to the fail-closed outbox).
   */
  static withQueries(
    firestore: FirestoreQueryStoreLike,
    collection: string = COLLECTION,
    log?: FastifyBaseLogger,
    delivery?: FirestoreAckOutboxOptions['delivery'],
  ): FirestorePlayAckOutbox {
    return new FirestorePlayAckOutbox(firestore, collection, { mode: 'auto', log, ...(delivery ? { delivery } : {}) });
  }

  private static offersQueries(firestore: FirestoreLike, collection: string): boolean {
    return typeof (firestore.collection(collection) as Partial<FirestoreQueryLike>).where === 'function';
  }

  /** D-217 (§5) — whether the outbox collection of this store offers queries (read only, no I/O). */
  static storeOffersQueries(firestore: FirestoreLike, collection: string = COLLECTION): boolean {
    return FirestorePlayAckOutbox.offersQueries(firestore, collection);
  }

  /** `query` on a store with queries (always the real client); `legacy-index` only without. */
  get listMode(): AckListMode {
    this.mode ??= FirestorePlayAckOutbox.offersQueries(this.firestore, this.collection) ? 'query' : 'legacy-index';
    return this.mode;
  }

  private ref(id: string) {
    return this.firestore.collection(this.collection).doc(id);
  }

  async enqueue(job: AckJob, ownerIdentity?: string): Promise<AckEnqueueResult> {
    // D-216 (P-5 / P-6) — the barrier identity must be the job's owner.
    // Fixed messages only (no token, id, identity or hash).
    const identity = typeof ownerIdentity === 'string' && ownerIdentity
      ? ownerIdentity
      : (typeof job.identityKey === 'string' ? job.identityKey : '');
    if (!identity) throw new Error('premium_ack_owner_required');
    const ownerHash = ackJobOwnerHash(job);
    if (!ownerHash || ownerHash !== identityOwnerHash(identity)) throw new Error('premium_ack_owner_mismatch');
    // D-216 C2 — a store with queries never touches the shared index document.
    const indexWrites = premiumAckIndexWrites(this.firestore);
    return runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(this.ref(job.id));
      const status = snap.exists ? snap.data()?.status : undefined;
      // G10C-INDEX — a duplicate never reads the shared index document.
      if (status === 'pending' || status === 'done') return 'duplicate' as const;
      const indexSnap = indexWrites ? await tx.get(this.ref('index')) : null;
      // D-216 (P-5) — deletion barrier read in THIS transaction, after the
      // other reads and before any write: deleted / being deleted → no new
      // or reopened job. A barrier committed concurrently conflicts with
      // this read (the transaction is retried and then sees it).
      if (await deletionBarrierExists(tx, this.firestore, identity)) return 'account_deleted' as const;
      tx.set(this.ref(job.id), reopenedAckJob(snap.exists ? snap.data() : undefined, job, job.createdAtMs));
      if (indexSnap) {
        const ids = Array.isArray(indexSnap.data()?.ids)
          ? [...(indexSnap.data()!.ids as string[])]
          : [];
        if (!ids.includes(job.id)) ids.push(job.id);
        tx.set(this.ref('index'), { ids });
      }
      return 'enqueued' as const;
    });
  }

  async claim(id: string, input: AckClaimInput): Promise<AckLease | null> {
    if (id === 'index') return null;
    return runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(this.ref(id));
      if (!snap.exists) return null;
      // G10CI-F1 — the lease holder's later writes address the document id.
      const job = withDocumentId(snap.data(), id);
      if (!claimable(job, input)) return null;
      // A retried transaction callback mints a new token; only the committed one is returned.
      const lease = randomUUID();
      const patch = { leaseOwner: lease, leaseUntilMs: input.nowMs + (input.leaseMs ?? PLAY_ACK_LEASE_MS) };
      tx.update(this.ref(id), patch);
      return { job: { ...job, ...patch }, lease };
    });
  }

  private async write(id: string, lease: string, write: AckWrite): Promise<boolean> {
    if (id === 'index') return false;
    return runLedgerTransaction(this.firestore, async (tx) => {
      const snap = await tx.get(this.ref(id));
      // A missing job (e.g. removed by account deletion) is never re-created.
      if (!snap.exists) return false;
      const current = snap.data() ?? {};
      const fenced = fencedPatch(current as AckJob, lease, write, Date.now());
      if (!fenced) return false;
      if (fenced.remove.some((key) => key in current && !(key in fenced.patch))) {
        // D-216 — field removal: the whole document is replaced in the same
        // transaction (read above), so removal and patch are atomic.
        tx.set(this.ref(id), appliedAckDocument(current, fenced));
      } else {
        tx.update(this.ref(id), fenced.patch);
      }
      return true;
    });
  }

  async markDone(id: string, lease: string): Promise<boolean> {
    return this.write(id, lease, { kind: 'done' });
  }

  async close(id: string, reason: string, lease: string, options: { recoverable?: boolean; lastFailure?: string } = {}): Promise<boolean> {
    return this.write(id, lease, { kind: 'close', reason, recoverable: options.recoverable === true, lastFailure: options.lastFailure });
  }

  async recordFailure(id: string, reason: string, nextAttemptAtMs: number, lease: string): Promise<boolean> {
    return this.write(id, lease, { kind: 'failure', reason, nextAttemptAtMs });
  }

  async release(id: string, lease: string, lastFailure?: string): Promise<boolean> {
    return this.write(id, lease, { kind: 'release', lastFailure });
  }

  /**
   * G10C-INDEX — legacy listing through the `index` document. D-216: used
   * only on a store WITHOUT queries (development / test doubles, whose
   * writers still append to it — premiumAckIndexWrites). Never after a
   * FAILED_PRECONDITION (C1) and never on a store with queries, whose
   * writers no longer maintain it (C2). Job reads run in small parallel
   * steps; after the first step it stops at `deadlineMs`.
   */
  private async legacyScan(
    match: (job: AckJob) => boolean,
    page: Partial<AckPageRequest> = {},
  ): Promise<{ jobs: AckJob[]; complete: boolean }> {
    const index = await this.ref('index').get();
    const raw = Array.isArray(index.data()?.ids) ? (index.data()!.ids as unknown[]) : [];
    const ids = [...new Set(raw.filter((id): id is string => typeof id === 'string' && id !== 'index'))];
    const clock = page.clock ?? Date.now;
    const found: AckJob[] = [];
    for (let offset = 0; offset < ids.length; offset += PLAY_ACK_LEGACY_READ_CHUNK) {
      if (offset > 0 && page.deadlineMs != null && clock() >= page.deadlineMs) {
        return { jobs: found, complete: false };
      }
      const step = await Promise.all(ids.slice(offset, offset + PLAY_ACK_LEGACY_READ_CHUNK).map((id) => this.get(id)));
      for (const job of step) if (job && match(job)) found.push(job);
    }
    return { jobs: found, complete: true };
  }

  private async legacyPage(
    kind: 'due' | 'recover',
    dueAtMs: number,
    page: Partial<AckPageRequest>,
    fallback?: 'index_missing',
  ): Promise<AckPage> {
    if (!fallback && !this.legacyWarned) {
      this.legacyWarned = true;
      if (this.options.log) {
        logSafe(this.options.log, 'warn', 'premium_ack_outbox_legacy_index', {
          requestId: createRequestId(),
          operation: 'premium_ack_list',
          severity: 'WARNING',
          errorCode: 'store_without_queries',
        });
      }
    }
    const scan = await this.legacyScan((job) => (kind === 'due' ? isDueJob(job, dueAtMs) : isStalledJob(job)), page);
    const order = kind === 'due' ? compareDue : compareId;
    const after = page.after;
    const jobs = scan.jobs
      .filter((job) => !after || order(job, after) > 0)
      .sort(order);
    const last = jobs[jobs.length - 1];
    return {
      jobs,
      hasMore: !scan.complete,
      ...(last ? { next: { id: last.id, nextAttemptAtMs: last.nextAttemptAtMs } } : {}),
      source: 'legacy-index',
      ...(fallback ? { fallback } : {}),
    };
  }

  private queryCollection(): FirestoreQueryCollectionLike {
    return this.firestore.collection(this.collection) as FirestoreQueryCollectionLike;
  }

  private static queryPage(
    snap: FirestoreQuerySnapshotLike,
    limit: number,
    match: (job: AckJob) => boolean,
  ): AckPage {
    const raw = snap.docs.slice(0, limit);
    const jobs: AckJob[] = [];
    for (const doc of raw) {
      if (doc.id === 'index') continue;
      const data = doc.data();
      if (!data) continue;
      const job = withDocumentId(data, doc.id);
      if (match(job)) jobs.push(job);
    }
    const last = raw[raw.length - 1];
    const lastTime = last ? last.data()?.nextAttemptAtMs : undefined;
    return {
      jobs,
      hasMore: snap.docs.length > limit,
      ...(last ? { next: { id: last.id, ...(typeof lastTime === 'number' ? { nextAttemptAtMs: lastTime } : {}) } } : {}),
      source: 'query',
    };
  }

  /**
   * G10C-INDEX — due jobs: `status == 'pending'`, `nextAttemptAtMs <= dueAtMs`,
   * ordered by (`nextAttemptAtMs`, document id), `limit`, cursor. Needs the
   * composite index (status ASC, nextAttemptAtMs ASC, __name__ ASC). The
   * `index` document has no `status` and never matches. FAILED_PRECONDITION
   * → legacy listing (`fallback: 'index_missing'`); any other error throws.
   */
  async listDuePage(dueAtMs: number, page: AckPageRequest): Promise<AckPage> {
    if (this.listMode === 'legacy-index') return this.legacyPage('due', dueAtMs, page);
    const limit = Math.max(1, Math.trunc(page.limit));
    try {
      let query = this.queryCollection()
        .where('status', '==', 'pending')
        .where('nextAttemptAtMs', '<=', dueAtMs)
        .orderBy('nextAttemptAtMs')
        .orderBy(FieldPath.documentId());
      if (page.after) query = query.startAfter(Number(page.after.nextAttemptAtMs ?? 0), page.after.id);
      const snap = await query.limit(limit + 1).get();
      return FirestorePlayAckOutbox.queryPage(snap, limit, (job) => isDueJob(job, dueAtMs));
    } catch (error) {
      if (!isMissingIndexError(error)) throw error;
      // D-216 C1 — no legacy `index` fallback: fail closed, jobs stay pending.
      if (!PREMIUM_ACK_MISSING_INDEX_FALLBACK) throw new PremiumAckIndexMissing();
      return this.legacyPage('due', dueAtMs, page, 'index_missing');
    }
  }

  /**
   * G10C-INDEX — stalled jobs: `recoverable == true` ordered by document id
   * (single-field index); `status === 'closed'` is checked in memory.
   */
  async listRecoverablePage(page: AckPageRequest): Promise<AckPage> {
    if (this.listMode === 'legacy-index') return this.legacyPage('recover', 0, page);
    const limit = Math.max(1, Math.trunc(page.limit));
    try {
      let query = this.queryCollection()
        .where('recoverable', '==', true)
        .orderBy(FieldPath.documentId());
      if (page.after) query = query.startAfter(page.after.id);
      const snap = await query.limit(limit + 1).get();
      return FirestorePlayAckOutbox.queryPage(snap, limit, isStalledJob);
    } catch (error) {
      if (!isMissingIndexError(error)) throw error;
      // D-216 C1 — no legacy `index` fallback: fail closed, jobs stay stalled.
      if (!PREMIUM_ACK_MISSING_INDEX_FALLBACK) throw new PremiumAckIndexMissing();
      return this.legacyPage('recover', 0, page, 'index_missing');
    }
  }

  private async listAll(read: (after?: AckCursor) => Promise<AckPage>): Promise<AckJob[]> {
    const found: AckJob[] = [];
    let after: AckCursor | undefined;
    for (;;) {
      const page = await read(after);
      found.push(...page.jobs);
      if (!page.hasMore || !page.next) return found;
      if (after && after.id === page.next.id && after.nextAttemptAtMs === page.next.nextAttemptAtMs) return found;
      after = page.next;
    }
  }

  async listDue(nowMs: number): Promise<AckJob[]> {
    return this.listAll((after) => this.listDuePage(nowMs, { limit: PLAY_ACK_LIST_PAGE_SIZE, after }));
  }

  async listRecoverable(): Promise<AckJob[]> {
    return this.listAll((after) => this.listRecoverablePage({ limit: PLAY_ACK_LIST_PAGE_SIZE, after }));
  }

  async get(id: string): Promise<AckJob | null> {
    const snap = await this.firestore.collection(this.collection).doc(id).get();
    if (!snap.exists) return null;
    return withDocumentId(snap.data(), id);
  }
}

/**
 * G10CI-F1 — a job's `id` is always its document id. A stored `id` field
 * that is missing or different never decides which document a later
 * claim / fenced write addresses (no log: the stored value may be anything).
 */
function withDocumentId(data: Record<string, unknown> | undefined, id: string): AckJob {
  return { ...(data ?? {}), id } as AckJob;
}

/**
 * G10C-DURABILITY — durable storage is required but the outbox store could
 * not be set up. Every operation rejects: an unreachable outbox never looks
 * like an empty, healthy one (no empty list, no null claim, no
 * 'enqueued' / 'duplicate', no applied write). Routes answer 5xx.
 */
export class PremiumAckStorageUnavailable extends Error {
  constructor() {
    super('premium_ack_storage_unavailable');
    this.name = 'PremiumAckStorageUnavailable';
  }
}

export class FailClosedPremiumAckOutbox implements PremiumAckOutbox {
  private unavailable(): Promise<never> {
    return Promise.reject(new PremiumAckStorageUnavailable());
  }

  enqueue(): Promise<AckEnqueueResult> { return this.unavailable(); }
  claim(): Promise<AckLease | null> { return this.unavailable(); }
  markDone(): Promise<boolean> { return this.unavailable(); }
  close(): Promise<boolean> { return this.unavailable(); }
  recordFailure(): Promise<boolean> { return this.unavailable(); }
  release(): Promise<boolean> { return this.unavailable(); }
  listDue(): Promise<AckJob[]> { return this.unavailable(); }
  listRecoverable(): Promise<AckJob[]> { return this.unavailable(); }
  get(): Promise<AckJob | null> { return this.unavailable(); }
  listDuePage(): Promise<AckPage> { return this.unavailable(); }
  listRecoverablePage(): Promise<AckPage> { return this.unavailable(); }
  deliveryEvidence(): Promise<PlayAckDeliveryEvidence> { return this.unavailable(); }
}

/** Fixed code of the one construction-time ERROR (log-based alert). */
export const PREMIUM_ACK_OUTBOX_UNAVAILABLE = 'premium_ack_outbox_unavailable';

type AckOutboxOptions = {
  /**
   * The entitlement repository of the same app. A Firestore repository's own
   * store is reused, so claimWithPlayAck and the outbox share ONE object.
   */
  repository?: EntitlementBindingRepository;
  log?: FastifyBaseLogger;
};

function reportOutboxUnavailable(
  log: FastifyBaseLogger | undefined,
  stage: 'project_missing' | 'setup_failed' | 'query_unavailable',
  error?: unknown,
): void {
  const name = error instanceof Error ? error.name : '';
  const fields = {
    requestId: createRequestId(),
    operation: 'premium_ack_outbox',
    severity: 'ERROR' as const,
    errorCode: PREMIUM_ACK_OUTBOX_UNAVAILABLE,
    diagnosticStage: stage,
    // Error.name only — never the message (may carry a project or a path).
    ...(/^[A-Za-z][A-Za-z0-9]{0,39}$/.test(name) ? { errorName: name } : {}),
  };
  if (log) {
    logSafe(log, 'error', PREMIUM_ACK_OUTBOX_UNAVAILABLE, fields);
    return;
  }
  console.error(JSON.stringify({ msg: PREMIUM_ACK_OUTBOX_UNAVAILABLE, ...fields }));
}

/**
 * D-217 (§5) — the durable outbox must list by query (fail closed on a store
 * without queries): production / staging. Development / test: detected mode.
 */
export function premiumAckQueryModeRequired(config: Pick<AppConfig, 'appEnv'>): boolean {
  return config.appEnv === 'production' || config.appEnv === 'staging';
}

/**
 * G10C-DURABILITY — memory ONLY when durable storage is not required
 * (development/test). Durable required: the Firestore outbox on the shared
 * client (the repository's own store when it is a Firestore repository),
 * else fail closed with one ERROR at construction. Never a silent fallback
 * to a process-local outbox.
 */
export function createPremiumAckOutbox(config: AppConfig, options: AckOutboxOptions = {}): PremiumAckOutbox {
  if (!config.entitlementDurableRequired) {
    return new MemoryPlayAckOutbox();
  }
  if (!config.firebaseProjectId) {
    reportOutboxUnavailable(options.log, 'project_missing');
    return new FailClosedPremiumAckOutbox();
  }
  try {
    const firestore = options.repository instanceof FirestoreEntitlementRepository
      ? options.repository.durableStore as FirestoreQueryStoreLike
      : sharedDurableFirestore(config);
    // D-205 — the production outbox always gates Play acknowledge on the
    // committed binding of the same store (read only).
    const delivery = options.repository instanceof FirestoreEntitlementRepository
      ? { bindingCollection: options.repository.bindingCollection }
      : {};
    // D-217 (§5) — a locked environment (production / staging; Cloud Run is
    // always locked, G10E-ENV) forces `mode: 'query'`: a store without
    // queries is a construction failure → one ERROR + fail-closed outbox,
    // never a silent legacy-index listing. Development / test keep the
    // detected mode (`auto`: store doubles without queries list through
    // the legacy document, unchanged).
    if (premiumAckQueryModeRequired(config)) {
      if (!FirestorePlayAckOutbox.storeOffersQueries(firestore)) {
        reportOutboxUnavailable(options.log, 'query_unavailable');
        return new FailClosedPremiumAckOutbox();
      }
      return new FirestorePlayAckOutbox(firestore, COLLECTION, { mode: 'query', delivery });
    }
    // G10C-INDEX — development / test: detected mode (type-checked store).
    return FirestorePlayAckOutbox.withQueries(firestore, COLLECTION, undefined, delivery);
  } catch (error) {
    reportOutboxUnavailable(options.log, 'setup_failed', error);
    return new FailClosedPremiumAckOutbox();
  }
}

export type AckSettle = 'acknowledged' | 'pending' | 'not_required';

/**
 * G10C — counts behind the sweep/recover severity (no token, no id).
 * config: not configured or Play 401/403 · deferred: left for the next
 * delivery (time budget) · reflectFailed: G10B reflection not written after
 * a terminal close · scheduleFailed: a wake/recover task was not created.
 */
export type AckSignals = {
  config: number;
  /**
   * G10C-INDEX: jobs left in the current page plus 1 when a further page
   * exists (or was not read because the budget ran out).
   */
  deferred: number;
  reflectFailed: number;
  scheduleFailed: number;
  /** G10C-INDEX — jobs whose outbox step threw; the sweep moved on (ERROR). */
  failedJobs: number;
  /**
   * G10C-INDEX / D-216 C1 — listings that hit FAILED_PRECONDITION (composite
   * index missing). ERROR. Since C1 the listing is NOT served (no legacy
   * index fallback): the run stops and every job stays as it was.
   */
  indexFallback: number;
  /** G10C-INDEX — listings served by the legacy index of a store without queries (never production). */
  legacyIndex: number;
};

function emptySignals(): AckSignals {
  return { config: 0, deferred: 0, reflectFailed: 0, scheduleFailed: 0, failedJobs: 0, indexFallback: 0, legacyIndex: 0 };
}

function noteListing(signals: AckSignals, page: AckPage): void {
  if (page.fallback) signals.indexFallback += 1;
  else if (page.source === 'legacy-index') signals.legacyIndex += 1;
}

/** One page of due jobs; an outbox without pages returns its whole list (unchanged order). */
async function readDuePage(
  outbox: PremiumAckOutbox,
  dueAtMs: number,
  page: AckPageRequest,
): Promise<AckPage> {
  if (outbox.listDuePage) return outbox.listDuePage(dueAtMs, page);
  return { jobs: await outbox.listDue(dueAtMs), hasMore: false, source: 'list' };
}

async function readRecoverablePage(outbox: PremiumAckOutbox, page: AckPageRequest): Promise<AckPage> {
  if (outbox.listRecoverablePage) return outbox.listRecoverablePage(page);
  return { jobs: await outbox.listRecoverable(), hasMore: false, source: 'list' };
}

function sameCursor(a: AckCursor | undefined, b: AckCursor): boolean {
  return a != null && a.id === b.id && a.nextAttemptAtMs === b.nextAttemptAtMs;
}

/** Optional G10C execution limits (defaults are the production values). */
type AckRunLimits = {
  /** Wake/recover tasks. Absent → no task (the outbox stays the record). */
  schedule?: PremiumAckTaskScheduler;
  /** Outer bound of one reverify / acknowledge call. */
  callTimeoutMs?: number;
};

/** Internal: the slot being processed (sweep due cut-off); never exported to callers. */
type AckAttemptContext = AckRunLimits & { slotMs?: number };

async function scheduleWake(
  schedule: PremiumAckTaskScheduler | undefined,
  signals: AckSignals,
  id: string,
  atMs: number,
): Promise<void> {
  if (!schedule) return;
  try {
    const result = await schedule.wake(id, atMs);
    if (result === 'failed' || result === 'invalid') signals.scheduleFailed += 1;
  } catch {
    signals.scheduleFailed += 1;
  }
}

/** Fenced failure write; the wake task is created only after it committed. */
async function recordFailureAndWake(
  outbox: PremiumAckOutbox,
  limits: AckRunLimits,
  signals: AckSignals,
  input: { id: string; reason: string; nextAttemptAtMs: number; lease: string },
): Promise<boolean> {
  const applied = await outbox.recordFailure(input.id, input.reason, input.nextAttemptAtMs, input.lease);
  if (applied) await scheduleWake(limits.schedule, signals, input.id, input.nextAttemptAtMs);
  return applied;
}

type AckSettleInput = {
  request: BillingVerifyRequest;
  result: BillingVerifyResult;
  identityKey: string;
  outbox: PremiumAckOutbox;
  acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
  nowMs: number;
  /** D-216 test seam only (Faz 1 gate); production callers never pass it. */
  ownerHashWrites?: boolean;
} & AckRunLimits;

export async function settlePremiumPlayAck(input: AckSettleInput): Promise<AckSettle> {
  return (await settlePremiumPlayAckDetailed(input)).outcome;
}

/**
 * Same settle; also returns the G10C severity signals (counts only) and a
 * code-only failure class, so the verify route can alert on a settle-time
 * 401/403, missing acknowledge, rejected ack or a task that was not created.
 */
export async function settlePremiumPlayAckDetailed(input: AckSettleInput): Promise<{
  outcome: AckSettle;
  signals: AckSignals;
  attention: number;
  errorCode?: 'config' | 'rejected' | 'undelivered' | 'owner_ineligible';
}> {
  const signals = emptySignals();
  const done = (outcome: AckSettle, attempt?: AckAttempt) => ({
    outcome,
    signals,
    attention: attempt === 'config' || attempt === 'rejected' || attempt === 'undelivered' ? 1 : 0,
    ...(attempt === 'config' || attempt === 'rejected' || attempt === 'undelivered' ? { errorCode: attempt } : {}),
  });
  if (input.request.platform !== 'android') return done('not_required');
  if (input.result.status !== 'active') return done('not_required');
  if (input.result.acknowledgementPending !== true) return done('not_required');
  const id = ackJobId(input.request.platform, input.request.purchaseToken);
  const purchaseTimeMs = readPurchaseTimeMs(input.result);
  // D-216 — the shared builder (Faz 1 gate). Null: this owner may not get
  // an ack job (gate open and not a verified `sub:` identity). Fail closed:
  // no job, flagged; the already committed entitlement is not touched.
  const write = premiumPlayAckWrite({
    identityKey: input.identityKey,
    productId: input.request.productId,
    purchaseToken: input.request.purchaseToken,
    nowMs: input.nowMs,
    ...(purchaseTimeMs != null ? { purchaseTimeMs } : {}),
    ...(input.ownerHashWrites !== undefined ? { ownerHashWrites: input.ownerHashWrites } : {}),
  });
  if (!write) return { outcome: 'pending', signals, attention: 1, errorCode: 'owner_ineligible' };
  const job: AckJob = { ...write };
  // D-216 (P-5) — deleted / being deleted owner: no new or reopened job.
  if ((await input.outbox.enqueue(job, input.identityKey)) === 'account_deleted') return done('not_required');
  // G10C — due check (RISK-ACK-SETTLE-NO-BACKOFF): a new or reopened job has
  // nextAttemptAtMs = now and is tried at once; a job inside its backoff
  // window is left to its scheduled wake. A job leased by a sweep is left to
  // that sweep.
  const claimed = await input.outbox.claim(id, { nowMs: input.nowMs, mode: 'due' });
  if (!claimed) {
    // Self-heal: make sure the wake for the current backoff slot exists
    // (same deterministic name as the failure that set it → 409).
    const current = await input.outbox.get(id).catch(() => null);
    const leased = Boolean(current?.leaseOwner) && Number(current?.leaseUntilMs ?? 0) > input.nowMs;
    if (current?.status === 'pending' && !leased && current.nextAttemptAtMs > input.nowMs) {
      await scheduleWake(input.schedule, signals, id, current.nextAttemptAtMs);
    }
    return done('pending');
  }
  const attempt = await attemptAck(input.outbox, claimed, input.acknowledge, input.request, input.nowMs, input, signals);
  return done(attempt === 'acknowledged' ? 'acknowledged' : 'pending', attempt);
}

/** `undelivered` (D-205): no delivery proof — closed as stalled, never acknowledged. */
type AckAttempt = 'acknowledged' | 'retry' | 'config' | 'rejected' | 'undelivered' | 'lost';

/** D-205 — gate result; `unavailable`: the evidence read threw (transient). */
type AckDeliveryGate = PlayAckDeliveryEvidence | 'unavailable' | 'unchecked';

/**
 * D-205 — read-only delivery check before a Play acknowledge. Never writes a
 * binding or an entitlement (a deleted account gains nothing here). Not
 * atomic with the external Play call that may follow.
 */
async function checkDelivery(outbox: PremiumAckOutbox, job: AckJob): Promise<AckDeliveryGate> {
  if (!outbox.deliveryEvidence) return 'unchecked';
  try {
    return await outbox.deliveryEvidence(job);
  } catch {
    return 'unavailable';
  }
}

function ackFailureReason(ack: PlayAcknowledgeOutcome): string {
  switch (ack.failure) {
    case 'auth':
      return `ack_auth_${ack.httpStatus ?? 'unknown'}`;
    case 'rate_limited':
      return 'ack_rate_limited';
    case 'server':
      return `ack_server_${ack.httpStatus ?? 'unknown'}`;
    case 'uncertain':
      return 'ack_uncertain';
    case 'rejected':
      return `ack_rejected_${ack.httpStatus ?? 'unknown'}`;
    default:
      return 'transient';
  }
}

/** One acknowledge call, bounded; a throw or timeout is uncertain (G10A). */
async function boundedAck(
  acknowledge: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>,
  request: BillingVerifyRequest,
  callTimeoutMs: number | undefined,
): Promise<PlayAcknowledgeOutcome> {
  try {
    return await withTimeout(acknowledge(request), callTimeoutMs ?? PLAY_ACK_CALL_TIMEOUT_MS);
  } catch {
    // The request may have reached Play: retry, Play answers "already".
    return { ok: false, permanent: false, already: false, failure: 'uncertain' };
  }
}

/** One reverify call, bounded; a throw or timeout is provider_unavailable (retry). */
async function boundedReverify(
  reverify: (job: AckJob) => Promise<BillingVerifyResult>,
  job: AckJob,
  callTimeoutMs: number | undefined,
): Promise<BillingVerifyResult> {
  try {
    return await withTimeout(reverify(job), callTimeoutMs ?? PLAY_ACK_CALL_TIMEOUT_MS);
  } catch {
    return { status: 'error', reason: 'provider_unavailable' };
  }
}

/** One acknowledge under a held lease. Never writes an entitlement. */
async function attemptAck(
  outbox: PremiumAckOutbox,
  claimed: AckLease,
  acknowledge: ((request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>) | undefined,
  request: BillingVerifyRequest,
  nowMs: number,
  limits: AckAttemptContext,
  signals: AckSignals,
): Promise<AckAttempt> {
  const { job, lease } = claimed;
  if (!acknowledge) {
    const applied = await recordFailureAndWake(outbox, limits, signals, {
      id: job.id,
      reason: 'ack_unavailable',
      nextAttemptAtMs: nextAckAttemptAfterSlotMs(job, nowMs, limits.slotMs),
      lease,
    });
    if (applied) signals.config += 1;
    return applied ? 'config' : 'lost';
  }
  // D-205 — acknowledge only a purchase whose delivery is proven by its
  // committed binding. A failed read is transient: the existing fenced
  // failure + backoff (budget end → stall). No / conflicting binding: no
  // acknowledge, closed as stalled (recoverable, visible), no auto refund.
  const delivery = await checkDelivery(outbox, job);
  if (delivery === 'unavailable') {
    const applied = await recordFailureAndWake(outbox, limits, signals, {
      id: job.id,
      reason: 'delivery_check_unavailable',
      nextAttemptAtMs: nextAckAttemptAfterSlotMs(job, nowMs, limits.slotMs),
      lease,
    });
    return applied ? 'retry' : 'lost';
  }
  // D-207 — every other evidence (missing, conflict, missing_status, revoked,
  // not_entitled, delivery_unproven) is "no acknowledge": closed as stalled,
  // recoverable, `lastFailure` names the evidence. Only proven delivery
  // (or the dev-only unchecked outbox) reaches the Play call below.
  if (delivery !== 'delivered' && delivery !== 'unchecked') {
    const closed = await outbox.close(job.id, 'delivery_unproven', lease, {
      recoverable: true,
      lastFailure: `delivery_${delivery}`,
    });
    return closed ? 'undelivered' : 'lost';
  }
  const ack = await boundedAck(acknowledge, request, limits.callTimeoutMs);
  if (ack.ok || ack.already) {
    return (await outbox.markDone(job.id, lease)) ? 'acknowledged' : 'lost';
  }
  const reason = ackFailureReason(ack);
  const auth = ack.failure === 'auth' || ack.httpStatus === 401 || ack.httpStatus === 403;
  // Play refused the request (other 4xx): no early stall. The next sweep
  // reverifies first — a definitive Play state closes it, an active pending
  // purchase is retried inside the time budget, flagged; the budget end stalls it.
  const applied = await recordFailureAndWake(outbox, limits, signals, {
    id: job.id,
    reason,
    nextAttemptAtMs: nextAckAttemptAfterSlotMs(job, nowMs, limits.slotMs),
    lease,
  });
  if (!applied) return 'lost';
  if (auth) {
    signals.config += 1;
    return 'config';
  }
  return ack.permanent ? 'rejected' : 'retry';
}

/** Attention flag only: many attempts, or the last 12 h before the Play deadline (from the budget start). */
function nearDeadline(job: AckJob, nowMs: number): boolean {
  const start = ackBudgetStartMs(job);
  return job.attempts >= 4 || nowMs - start > PLAY_ACK_DEADLINE_MS - 12 * 60 * 60 * 1000;
}

type AckSweepInput = {
  outbox: PremiumAckOutbox;
  nowMs: number;
  reverify: (job: AckJob) => Promise<BillingVerifyResult>;
  acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
  /** G10B — called once after a committed definitive (non-recoverable) close. */
  onTerminal?: AckTerminalHook;
} & AckRunLimits & {
  /** G10C — no new job is taken after this much wall-clock time. */
  budgetMs?: number;
  /** G10C — wall clock for the budget (test seam). */
  clock?: () => number;
  /**
   * G10C — due cut-off of an early-delivered wake task (its atMs). Used ONLY
   * to select due jobs; lease, budget end and backoff use `nowMs` (real).
   */
  dueAtMs?: number;
};

type AckSweepTally = { done: number; closed: number; pending: number; attention: number };

export async function runPremiumAckSweep(input: AckSweepInput): Promise<AckSweepTally> {
  return (await runPremiumAckSweepDetailed(input)).tally;
}

/** Same sweep; also returns the G10C severity signals (counts only). */
export async function runPremiumAckSweepDetailed(
  input: AckSweepInput,
): Promise<{ tally: AckSweepTally; signals: AckSignals }> {
  const clock = input.clock ?? Date.now;
  const startedAt = clock();
  const budgetMs = input.budgetMs ?? PLAY_ACK_SWEEP_BUDGET_MS;
  const dueAtMs = Math.max(input.nowMs, input.dueAtMs ?? input.nowMs);
  const spent = () => clock() - startedAt >= budgetMs;
  // G10C P1-1 — a failure while processing this slot schedules strictly later.
  const context: AckAttemptContext = { schedule: input.schedule, callTimeoutMs: input.callTimeoutMs, slotMs: dueAtMs };
  const tally = { done: 0, closed: 0, pending: 0, attention: 0 };
  const signals = emptySignals();
  let after: AckCursor | undefined;
  // G10C-INDEX — paged listing inside the time budget. The first page is
  // always read (bounded), so a spent budget still reports what it deferred.
  for (let pageNo = 0; ; pageNo += 1) {
    if (pageNo > 0 && spent()) {
      signals.deferred += 1;
      break;
    }
    let page: AckPage;
    try {
      page = await readDuePage(input.outbox, dueAtMs, {
        limit: PLAY_ACK_LIST_PAGE_SIZE,
        ...(after ? { after } : {}),
        deadlineMs: startedAt + budgetMs,
        clock,
      });
    } catch (error) {
      if (!(error instanceof PremiumAckIndexMissing)) throw error;
      // D-216 C1 — ERROR signal, nothing processed, redelivery (deferred).
      signals.indexFallback += 1;
      signals.deferred += 1;
      break;
    }
    noteListing(signals, page);
    let stopped = false;
    for (let index = 0; index < page.jobs.length; index += 1) {
      // G10C — time budget: remaining jobs stay pending for the next delivery.
      if (spent()) {
        signals.deferred = page.jobs.length - index + (page.hasMore ? 1 : 0);
        stopped = true;
        break;
      }
      try {
        await sweepOneJob(input, page.jobs[index], dueAtMs, context, tally, signals);
      } catch {
        // G10C-INDEX — per-job isolation: an outbox step threw. Its lease (if
        // taken) simply expires; fencing is unchanged. Counted, never logged
        // with a token or id; the sweep goes on with the next job.
        signals.failedJobs += 1;
      }
    }
    if (stopped || !page.hasMore || !page.next || sameCursor(after, page.next)) break;
    after = page.next;
  }
  return { tally, signals };
}

/** One listed job of a sweep (unchanged G10/G10A/G10B/G10C flow). */
async function sweepOneJob(
  input: AckSweepInput,
  job: AckJob,
  dueAtMs: number,
  context: AckAttemptContext,
  tally: AckSweepTally,
  signals: AckSignals,
): Promise<void> {
  // Another worker holds it, or it changed since listing: skip.
  const claimed = await input.outbox.claim(job.id, { nowMs: input.nowMs, mode: 'due', dueAtMs });
  if (!claimed) return;
  const { job: current, lease } = claimed;
  if (input.nowMs >= ackBudgetEndMs(current)) {
    // Automatic budget spent: stalled, kept, visible, recoverable.
    if (await input.outbox.close(current.id, 'deadline', lease, { recoverable: true, lastFailure: current.lastReason })) {
      tally.closed += 1;
      tally.attention += 1;
      await scheduleRecovery(input.schedule, signals, current, input.nowMs);
    }
    return;
  }
  // G10B — when the definitive answer below was asked for (snapshot time).
  const readStartedAtMs = Date.now();
  const verified = await boundedReverify(input.reverify, current, input.callTimeoutMs);
  if (verified.status !== 'active') {
    const outcome = classifyReverify(verified);
    if (outcome === 'terminal') {
      if (await input.outbox.close(current.id, verified.status, lease, { recoverable: false })) {
        tally.closed += 1;
        // G10B P2-1 — the same definitive answer is reflected; a failed
        // reflection is counted as attention (counts only, no token).
        if (!(await notifyTerminal(input.onTerminal, current, verified, readStartedAtMs))) {
          tally.attention += 1;
          signals.reflectFailed += 1;
        }
      }
      return;
    }
    // Transient or configuration: keep the job on the time budget.
    // Never acknowledge without an active re-verification.
    const applied = await recordFailureAndWake(input.outbox, context, signals, {
      id: current.id,
      reason: `reverify_${verified.reason ?? verified.status}`,
      nextAttemptAtMs: nextAckAttemptAfterSlotMs(current, input.nowMs, dueAtMs),
      lease,
    });
    if (!applied) return;
    tally.pending += 1;
    if (outcome === 'config') signals.config += 1;
    if (outcome === 'config' || nearDeadline(current, input.nowMs)) tally.attention += 1;
    return;
  }
  if (verified.acknowledgementPending === false) {
    if (await input.outbox.markDone(current.id, lease)) tally.done += 1;
    return;
  }
  const attempt = await attemptAck(
    input.outbox,
    claimed,
    input.acknowledge,
    {
      platform: 'android',
      productId: current.productId,
      purchaseToken: current.purchaseToken,
    },
    input.nowMs,
    context,
    signals,
  );
  if (attempt === 'acknowledged') tally.done += 1;
  else if (attempt === 'undelivered') {
    // D-205 — closed as stalled without acknowledge: operator attention.
    tally.closed += 1;
    tally.attention += 1;
  } else if (attempt !== 'lost') {
    tally.pending += 1;
    if (attempt === 'config' || attempt === 'rejected' || nearDeadline(current, input.nowMs)) tally.attention += 1;
  }
}

/**
 * G10C — exactly two recover tasks for a job that just stalled: (1) now, a
 * last acknowledge chance inside the Play window; (2) after the Play window
 * closed, a final reverify (an auto-refund closes the job and is reflected).
 * Deterministic names: a repeated stall never adds more tasks.
 */
async function scheduleRecovery(
  schedule: PremiumAckTaskScheduler | undefined,
  signals: AckSignals,
  job: AckJob,
  nowMs: number,
): Promise<void> {
  if (!schedule) return;
  // The Play window starts at PURCHASED, which is no later than the first
  // server verify that saw `active` (createdAtMs); an old pending purchase
  // time would move this check inside the real window.
  const windowFloor = Math.max(job.createdAtMs, ackBudgetStartMs(job));
  const finalAt = Math.max(nowMs, windowFloor + PLAY_ACK_FINAL_RECOVER_AFTER_MS);
  for (const [n, atMs] of [[1, nowMs], [2, finalAt]] as const) {
    try {
      const result = await schedule.recover(job.id, n, atMs);
      if (result === 'failed' || result === 'invalid') signals.scheduleFailed += 1;
    } catch {
      signals.scheduleFailed += 1;
    }
  }
}

export type AckRecovery = 'done' | 'terminal' | 'stalled' | 'skipped';

type AckRecoverInput = {
  outbox: PremiumAckOutbox;
  id: string;
  nowMs: number;
  reverify: (job: AckJob) => Promise<BillingVerifyResult>;
  acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
  /** G10B — called once after a committed terminal close. */
  onTerminal?: AckTerminalHook;
  /** G10C — outer bound of one reverify / acknowledge call. */
  callTimeoutMs?: number;
};

/**
 * Finishes one stalled job (closed + recoverable). Reverify first:
 * definitive Play end → terminal close (recoverable: false); active and
 * already acknowledged → done; active and pending → one ack. Anything else
 * leaves it stalled (no automatic retry loop). Never writes an entitlement
 * itself; G10B's optional `onTerminal` hook (premium-status-reflect) runs
 * only after the terminal close committed, with its own fresh Play read.
 * G10C: never schedules a task (no self-rescheduling).
 */
export async function recoverPremiumAck(input: AckRecoverInput): Promise<AckRecovery> {
  return (await recoverPremiumAckDetailed(input)).outcome;
}

/** Same recovery; also reports a failed G10B reflection and config outcomes (RISK-ACK-RECOVER-REFLECT-SILENT). */
export async function recoverPremiumAckDetailed(
  input: AckRecoverInput,
): Promise<{ outcome: AckRecovery; reflectFailed: boolean; config: boolean }> {
  const result = (outcome: AckRecovery, extra: { reflectFailed?: boolean; config?: boolean } = {}) => ({
    outcome,
    reflectFailed: extra.reflectFailed === true,
    config: extra.config === true,
  });
  const claimed = await input.outbox.claim(input.id, { nowMs: input.nowMs, mode: 'recover' });
  if (!claimed) return result('skipped');
  const { job, lease } = claimed;
  const readStartedAtMs = Date.now();
  const verified = await boundedReverify(input.reverify, job, input.callTimeoutMs);
  if (verified.status !== 'active') {
    const outcome = classifyReverify(verified);
    if (outcome === 'terminal') {
      if (!(await input.outbox.close(job.id, verified.status, lease, { recoverable: false }))) return result('skipped');
      const reflected = await notifyTerminal(input.onTerminal, job, verified, readStartedAtMs);
      return result('terminal', { reflectFailed: !reflected });
    }
    await input.outbox.release(job.id, lease, `recover_reverify_${verified.reason ?? verified.status}`);
    return result('stalled', { config: outcome === 'config' });
  }
  if (verified.acknowledgementPending === false) {
    return result((await input.outbox.markDone(job.id, lease)) ? 'done' : 'skipped');
  }
  if (!input.acknowledge) {
    await input.outbox.release(job.id, lease, 'recover_ack_unavailable');
    return result('stalled', { config: true });
  }
  // D-205 — same delivery gate; recovery has no retry loop, so any outcome
  // without proof leaves the job stalled (released, still recoverable).
  const delivery = await checkDelivery(input.outbox, job);
  if (delivery !== 'delivered' && delivery !== 'unchecked') {
    await input.outbox.release(job.id, lease, `recover_delivery_${delivery}`);
    return result('stalled');
  }
  const ack = await boundedAck(
    input.acknowledge,
    { platform: 'android', productId: job.productId, purchaseToken: job.purchaseToken },
    input.callTimeoutMs,
  );
  if (ack.ok || ack.already) {
    return result((await input.outbox.markDone(job.id, lease)) ? 'done' : 'skipped');
  }
  await input.outbox.release(job.id, lease, `recover_${ackFailureReason(ack)}`);
  return result('stalled', { config: ack.failure === 'auth' });
}

type AckRecoveryInput = Omit<AckRecoverInput, 'id'> & {
  /** G10C — only these jobs (a recover task names exactly one). Absent → every stalled job. */
  ids?: string[];
  budgetMs?: number;
  clock?: () => number;
};

type AckRecoveryTally = { done: number; terminal: number; stalled: number; skipped: number };

export async function runPremiumAckRecovery(input: AckRecoveryInput): Promise<AckRecoveryTally> {
  return (await runPremiumAckRecoveryDetailed(input)).tally;
}

export async function runPremiumAckRecoveryDetailed(
  input: AckRecoveryInput,
): Promise<{ tally: AckRecoveryTally; signals: AckSignals }> {
  const tally = { done: 0, terminal: 0, stalled: 0, skipped: 0 };
  const signals = emptySignals();
  const clock = input.clock ?? Date.now;
  const startedAt = clock();
  const budgetMs = input.budgetMs ?? PLAY_ACK_SWEEP_BUDGET_MS;
  const spent = () => clock() - startedAt >= budgetMs;
  const recoverOne = async (id: string) => {
    const detailed = await recoverPremiumAckDetailed({ ...input, id });
    tally[detailed.outcome] += 1;
    if (detailed.reflectFailed) signals.reflectFailed += 1;
    if (detailed.config) signals.config += 1;
  };
  if (input.ids) {
    // G10C — a recover task names exactly one job: unchanged.
    const ids = input.ids;
    for (let index = 0; index < ids.length; index += 1) {
      if (spent()) {
        signals.deferred = ids.length - index;
        break;
      }
      await recoverOne(ids[index]);
    }
    return { tally, signals };
  }
  // G10C-INDEX — every stalled job (manual trigger): paged, inside the budget;
  // the first page is always read.
  let after: AckCursor | undefined;
  for (let pageNo = 0; ; pageNo += 1) {
    if (pageNo > 0 && spent()) {
      signals.deferred += 1;
      break;
    }
    let page: AckPage;
    try {
      page = await readRecoverablePage(input.outbox, {
        limit: PLAY_ACK_LIST_PAGE_SIZE,
        ...(after ? { after } : {}),
        deadlineMs: startedAt + budgetMs,
        clock,
      });
    } catch (error) {
      if (!(error instanceof PremiumAckIndexMissing)) throw error;
      // D-216 C1 — ERROR signal, nothing recovered.
      signals.indexFallback += 1;
      signals.deferred += 1;
      break;
    }
    noteListing(signals, page);
    let stopped = false;
    for (let index = 0; index < page.jobs.length; index += 1) {
      if (spent()) {
        signals.deferred = page.jobs.length - index + (page.hasMore ? 1 : 0);
        stopped = true;
        break;
      }
      await recoverOne(page.jobs[index].id);
    }
    if (stopped || !page.hasMore || !page.next || sameCursor(after, page.next)) break;
    after = page.next;
  }
  return { tally, signals };
}

/**
 * D-216 (P-3) — visible tracking of the mandatory operator reviews: every
 * stalled job (closed + recoverable) is an open review. `overdue`: its
 * 24 h target (`reviewDueAtMs`) has passed, or it was stalled before D-216
 * and has no review time (counted conservatively as overdue). Read only:
 * counts, no id, token, identity or hash. A passed target grants NO write
 * (no delete, consume, refund or close).
 */
export type AckReviewSummary = { open: number; overdue: number; complete: boolean };

export async function summarizePremiumAckReviews(
  outbox: PremiumAckOutbox,
  nowMs: number,
  maxPages: number = 50,
): Promise<AckReviewSummary> {
  let open = 0;
  let overdue = 0;
  let after: AckCursor | undefined;
  for (let pageNo = 0; pageNo < maxPages; pageNo += 1) {
    const page = await readRecoverablePage(outbox, { limit: PLAY_ACK_LIST_PAGE_SIZE, ...(after ? { after } : {}) });
    for (const job of page.jobs) {
      if (!isStalledJob(job)) continue;
      open += 1;
      if (reviewOverdue(job, nowMs)) overdue += 1;
    }
    if (!page.hasMore || !page.next || sameCursor(after, page.next)) return { open, overdue, complete: true };
    after = page.next;
  }
  return { open, overdue, complete: false };
}

/** D-216 (P-3) — review target passed, or a pre-D-216 stall without one (conservative). */
function reviewOverdue(job: AckJob, nowMs: number): boolean {
  const due = job.reviewDueAtMs;
  return typeof due !== 'number' || !Number.isFinite(due) || due <= nowMs;
}

/**
 * D-217 (P-3) — an open job (pending, or stalled closed + recoverable) still
 * unresolved this long after its first creation (`createdAtMs`; a reopen
 * keeps the oldest) has outlived every automatic and operator step: the
 * automatic budget ends before 72 h (PLAY_ACK_DEADLINE_MS − safety), the
 * operator review target is +24 h, and the final recover reverify runs
 * after the Play window (72 h + 1 h, when Play's own auto-refund is already
 * visible). 7 days leaves a margin of about three days beyond all of them,
 * so a job seen here is stuck, not slow. A job without a valid creation
 * time is counted too (conservative).
 */
export const PLAY_ACK_LONG_UNRESOLVED_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * D-217 — wall-clock bound of the read-only health scan that follows a
 * sweep run. Fits inside the route limit together with the sweep budget
 * and the two bounded calls a job may still be running.
 */
export const PLAY_ACK_HEALTH_BUDGET_MS = 10 * 1000;
/** D-217 — at most this many listing pages per kind (pending, stalled) per scan. */
export const PLAY_ACK_HEALTH_MAX_PAGES = 10;
if (PLAY_ACK_SWEEP_BUDGET_MS + 2 * PLAY_ACK_CALL_TIMEOUT_MS + PLAY_ACK_HEALTH_BUDGET_MS >= PLAY_ACK_ROUTE_LIMIT_MS) {
  throw new Error('play_ack_health_budget_exceeds_route_limit');
}

/**
 * D-217 (P-3) — technical health of the open Play acknowledge jobs. Counts
 * only: never a token, job id, identity, owner hash or uid.
 *  - budgetExhausted: stalled jobs (closed + recoverable: automatic retry
 *    budget spent, operator review open);
 *  - reviewOverdue: stalled jobs whose 24 h review target passed (or that
 *    have none: pre-D-216 stall);
 *  - indexMissing: D-218 — distinct listings (pending / stalled) whose index
 *    is missing (FAILED_PRECONDITION) in this run: one missing index = one
 *    count, however many queries / pages hit it (sweep listing included);
 *  - ownerIneligible: open jobs without a usable owner proof
 *    (ackJobOwnerHash null): the delivery gate can never let them be
 *    acknowledged;
 *  - longUnresolved: open jobs older than PLAY_ACK_LONG_UNRESOLVED_MS;
 *  - openPending: pending jobs seen (context only, never an alert);
 *  - complete: false when a listing was cut (page / time limit, missing index).
 */
export type AckHealth = {
  budgetExhausted: number;
  reviewOverdue: number;
  indexMissing: number;
  ownerIneligible: number;
  longUnresolved: number;
  openPending: number;
  complete: boolean;
};

/** D-217 — fixed alert codes, in report order. */
export type AckHealthCode =
  | 'budget_exhausted'
  | 'review_overdue'
  | 'index_missing'
  | 'owner_ineligible'
  | 'long_unresolved'
  | 'health_incomplete';

/**
 * D-217 — local alert contract: a count at or above its threshold raises
 * ERROR. Every category alerts on its first job: each one means a purchase
 * that is not acknowledged and needs a person (no automatic step remains).
 */
export const PREMIUM_ACK_HEALTH_ERROR_AT = {
  budgetExhausted: 1,
  reviewOverdue: 1,
  indexMissing: 1,
  ownerIneligible: 1,
  longUnresolved: 1,
} as const;

/** Codes over threshold; an incomplete scan cannot prove health (fail closed). */
export function premiumAckHealthCodes(health: AckHealth): AckHealthCode[] {
  const codes: AckHealthCode[] = [];
  if (health.budgetExhausted >= PREMIUM_ACK_HEALTH_ERROR_AT.budgetExhausted) codes.push('budget_exhausted');
  if (health.reviewOverdue >= PREMIUM_ACK_HEALTH_ERROR_AT.reviewOverdue) codes.push('review_overdue');
  if (health.indexMissing >= PREMIUM_ACK_HEALTH_ERROR_AT.indexMissing) codes.push('index_missing');
  if (health.ownerIneligible >= PREMIUM_ACK_HEALTH_ERROR_AT.ownerIneligible) codes.push('owner_ineligible');
  if (health.longUnresolved >= PREMIUM_ACK_HEALTH_ERROR_AT.longUnresolved) codes.push('long_unresolved');
  if (!health.complete) codes.push('health_incomplete');
  return codes;
}

export function premiumAckHealthSeverity(health: AckHealth): 'ERROR' | 'INFO' {
  return premiumAckHealthCodes(health).length > 0 ? 'ERROR' : 'INFO';
}

function longUnresolved(job: AckJob, nowMs: number): boolean {
  const created = job.createdAtMs;
  if (typeof created !== 'number' || !Number.isFinite(created) || created <= 0) return true;
  return nowMs - created > PLAY_ACK_LONG_UNRESOLVED_MS;
}

type AckHealthOptions = {
  /**
   * Listing failures of the sweep run that precedes this scan. D-218: the
   * sweep's due listing uses the same composite index as this scan's
   * pending listing, so > 0 means that index is already known missing in
   * this run: it is counted once and not queried again.
   */
  priorIndexMissing?: number;
  maxPages?: number;
  budgetMs?: number;
  clock?: () => number;
};

/**
 * D-217 (P-3) — READ ONLY: lists the pending and the stalled jobs (paged,
 * bounded by pages and wall clock) and counts them. Never claims, writes,
 * deletes, acknowledges, consumes or refunds anything; a passed threshold
 * grants no action. A missing composite index is counted (no fallback);
 * any other listing error is thrown to the caller.
 * D-218 — one missing index = one count (per listing kind, per run). When
 * the preceding sweep already hit the missing due index (fail-closed C1),
 * the pending listing is not re-queried (it would fail on the same index):
 * counted once, scan incomplete; the stalled listing still runs.
 */
export async function summarizePremiumAckHealth(
  outbox: PremiumAckOutbox,
  nowMs: number,
  options: AckHealthOptions = {},
): Promise<AckHealth> {
  const clock = options.clock ?? Date.now;
  const startedAt = clock();
  const budgetMs = options.budgetMs ?? PLAY_ACK_HEALTH_BUDGET_MS;
  const maxPages = Math.max(1, Math.trunc(options.maxPages ?? PLAY_ACK_HEALTH_MAX_PAGES));
  const priorIndexMissing = Math.trunc(options.priorIndexMissing ?? 0) > 0;
  const health: AckHealth = {
    budgetExhausted: 0,
    reviewOverdue: 0,
    indexMissing: 0,
    ownerIneligible: 0,
    longUnresolved: 0,
    openPending: 0,
    complete: true,
  };
  // D-218 — per listing kind: the index is known missing in this run.
  const missing = { pending: priorIndexMissing, stalled: false };
  const scan = async (
    kind: keyof typeof missing,
    read: (after?: AckCursor) => Promise<AckPage>,
    count: (job: AckJob) => void,
  ) => {
    let after: AckCursor | undefined;
    for (let pageNo = 0; ; pageNo += 1) {
      if (pageNo >= maxPages || (pageNo > 0 && clock() - startedAt >= budgetMs)) {
        health.complete = false;
        return;
      }
      let page: AckPage;
      try {
        page = await read(after);
      } catch (error) {
        if (!(error instanceof PremiumAckIndexMissing)) throw error;
        missing[kind] = true;
        health.complete = false;
        return;
      }
      if (page.fallback) missing[kind] = true;
      for (const job of page.jobs) count(job);
      if (!page.hasMore || !page.next || sameCursor(after, page.next)) return;
      after = page.next;
    }
  };
  const listing = (after?: AckCursor): AckPageRequest => ({
    limit: PLAY_ACK_LIST_PAGE_SIZE,
    ...(after ? { after } : {}),
    deadlineMs: startedAt + budgetMs,
    clock,
  });
  if (priorIndexMissing && !PREMIUM_ACK_MISSING_INDEX_FALLBACK) {
    // D-218 — the sweep's due query just failed on this index (no fallback):
    // not re-queried; pending counts are unknown, so the scan is incomplete.
    health.complete = false;
  } else {
    await scan(
      'pending',
      (after) => readDuePage(outbox, Number.MAX_SAFE_INTEGER, listing(after)),
      (job) => {
        if (job.status !== 'pending') return;
        health.openPending += 1;
        if (ackJobOwnerHash(job) == null) health.ownerIneligible += 1;
        if (longUnresolved(job, nowMs)) health.longUnresolved += 1;
      },
    );
  }
  await scan(
    'stalled',
    (after) => readRecoverablePage(outbox, listing(after)),
    (job) => {
      if (!isStalledJob(job)) return;
      health.budgetExhausted += 1;
      if (reviewOverdue(job, nowMs)) health.reviewOverdue += 1;
      if (ackJobOwnerHash(job) == null) health.ownerIneligible += 1;
      if (longUnresolved(job, nowMs)) health.longUnresolved += 1;
    },
  );
  health.indexMissing = (missing.pending ? 1 : 0) + (missing.stalled ? 1 : 0);
  return health;
}

/** Play states that mean the purchase can never be acknowledged. */
const TERMINAL_INACTIVE_REASONS = new Set([
  'not_found',
  'product_canceled',
  'subscription_state_pending_purchase_canceled',
]);
/** Deterministic request/catalog mismatches: a retry gives the same answer. */
const TERMINAL_UNVERIFIED_REASONS = new Set([
  'unknown_product',
  'platform_product_mismatch',
  'product_mismatch',
]);
/**
 * Our credentials/permissions or Play target toward Play: never a purchase
 * state. D-209 (ACK R1): `play_application_not_found` (Play 404 with the
 * `applicationNotFound` error reason — wrong package / application) is
 * configuration, like 401 / 403.
 */
const AUTH_ERROR_REASONS = new Set(['play_http_401', 'play_http_403', 'play_application_not_found']);
/**
 * D-209 (ACK R1): a Play 404 that is not a parsed configuration answer
 * (google-play.ts notFoundResult). Never terminal: it can come from a wrong
 * package / target as well as from the token. Retried with the existing
 * backoff; stalls (recoverable) at the end of the existing budget.
 */
const UNCONFIRMED_NOT_FOUND_REASONS = new Set(['play_not_found_unconfirmed']);

/**
 * terminal: Play definitively said canceled / refunded / expired, or the
 * request can never match. config: verifier not configured, our Play
 * credentials were refused (401/403) or Play named our application unknown
 * (D-209) — kept, flagged. retry: provider, network, quota, token errors,
 * an unconfirmed Play 404 (D-209) and non-final states.
 */
export function classifyReverify(verified: BillingVerifyResult): 'terminal' | 'retry' | 'config' {
  const reason = verified.reason ?? '';
  // D-209 (ACK R1) — fail-closed first: whatever status carries it, an
  // unconfirmed not-found is never terminal.
  if (UNCONFIRMED_NOT_FOUND_REASONS.has(reason)) return 'retry';
  if (verified.status === 'expired') return 'terminal';
  if (verified.status === 'inactive') {
    return TERMINAL_INACTIVE_REASONS.has(reason) ? 'terminal' : 'retry';
  }
  if (verified.status === 'unverified') {
    if (reason === 'provider_not_configured') return 'config';
    if (TERMINAL_UNVERIFIED_REASONS.has(reason)) return 'terminal';
  }
  if (AUTH_ERROR_REASONS.has(reason)) return 'config';
  return 'retry';
}

/**
 * G10B — Play states that are a definitive "no access now" answer but not
 * the end of the purchase (account hold, pause, pending payment). They
 * block acknowledgement retries from closing (classifyReverify: retry) yet
 * are safe to reflect onto the entitlement: Play itself grants no access.
 */
const NO_ACCESS_STATE_REASONS = new Set([
  'subscription_state_on_hold',
  'subscription_state_paused',
  'subscription_pending',
  'product_pending',
]);

/**
 * G10B — whether a fresh Play read may be written onto an existing
 * entitlement snapshot. `write`: Play answered with a real purchase state
 * (active, or classifyReverify `terminal`, or a no-access state above).
 * `retry`: provider/network/quota/auth/config or unknown — the existing
 * snapshot is kept and the caller retries. Built on classifyReverify; no
 * second classification of Play answers.
 */
export function reflectDisposition(verified: BillingVerifyResult): 'write' | 'retry' {
  if (verified.status === 'active') return 'write';
  if (classifyReverify(verified) === 'terminal') return 'write';
  if (
    (verified.status === 'inactive' || verified.status === 'pending')
    && NO_ACCESS_STATE_REASONS.has(verified.reason ?? '')
  ) {
    return 'write';
  }
  return 'retry';
}

/**
 * G10B — optional, after a committed terminal close only. Receives the
 * definitive Play answer the close was based on and when that read started,
 * so no second Play call is needed. Errors are swallowed.
 */
export type AckTerminalHook = (
  job: AckJob,
  verified: BillingVerifyResult,
  readStartedAtMs: number,
) => Promise<unknown>;

/** False when the hook threw or reported `{ result: 'retry' }`. */
async function notifyTerminal(
  hook: AckTerminalHook | undefined,
  job: AckJob,
  verified: BillingVerifyResult,
  readStartedAtMs: number,
): Promise<boolean> {
  if (!hook) return true;
  try {
    const outcome = await hook(job, verified, readStartedAtMs);
    return (outcome as { result?: unknown } | undefined)?.result !== 'retry';
  } catch {
    // The ack job is already closed; reflection is retried by the next notice.
    return false;
  }
}

function backoffMs(attempts: number): number {
  const step = Math.min(attempts, 6);
  return Math.min(6 * 60 * 60 * 1000, 5 * 60 * 1000 * 2 ** step);
}

export async function recoverPremiumAckIfOwned(input: {
  purchaseToken: string;
  peekOwner: (bindingKey: string) => Promise<string | null>;
  sweep: () => Promise<void>;
}): Promise<'unowned' | 'swept'> {
  const owner = await input.peekOwner(purchaseBindingKey('android', input.purchaseToken));
  if (!owner) return 'unowned';
  await input.sweep();
  return 'swept';
}
