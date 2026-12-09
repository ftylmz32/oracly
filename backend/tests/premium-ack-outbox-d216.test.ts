/**
 * D-216 (P1-4) — Premium `billingAckOutbox` security: Faz 0 readers (both
 * schemas), Faz 1 writer gate (default closed), enqueue deletion barrier,
 * terminal cleanup + TTL field, review record, account-deletion sweep,
 * P-5 acknowledge-after-deletion conditions, token leak negatives.
 *
 * Fake store only (this file): Firestore-like documents, queries (`==`,
 * `<=`, orderBy incl. document id, startAfter, limit), serialized
 * transactions (reads before writes, commit at the end), batches.
 * PROVES: local code behaviour on a fake store. DOES NOT PROVE: real
 * Firestore, TTL policy execution, Play, Cloud Tasks or production.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it } from 'vitest';
import { FieldPath, Timestamp, type Firestore } from '@google-cloud/firestore';
import {
  FirestoreEntitlementRepository,
  PREMIUM_ACK_OWNER_HASH_READER,
  ackJobOwnerHash,
  bindingDocumentId,
  classifyPlayAckDelivery,
  purchaseBindingKey,
  reopenedAckJob,
} from '../src/billing/entitlement-repository.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  PLAY_ACK_REVIEW_DUE_MS,
  PLAY_ACK_TERMINAL_RETENTION_MS,
  PREMIUM_ACK_OWNER_HASH_WRITES,
  ackBudgetEndMs,
  ackJobId,
  premiumAckOwnerFields,
  premiumPlayAckWrite,
  recoverPremiumAck,
  runPremiumAckSweepDetailed,
  settlePremiumPlayAckDetailed,
  summarizePremiumAckReviews,
} from '../src/billing/premium-play-ack.js';
import type { AckJob } from '../src/billing/premium-play-ack.js';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { createPremiumAckTaskScheduler } from '../src/billing/premium-ack-wake.js';
import { registerPremiumAckSweepRoute, runPremiumAckTimerSweep } from '../src/routes/premium-ack-sweep.js';
import { productKind } from '../src/billing/catalog.js';
import type { AppConfig } from '../src/config.js';
import type { BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-222 (D-221 Z2 follow-up, same pattern as protected-right-adapters-d208) — the owner-commerce
// sweep takes the review identity doc id from a port bound by the composition root (unbound →
// ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds or asserts reviewer-access
// documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

// ---------------------------------------------------------------------------
// Fake store
// ---------------------------------------------------------------------------

type Doc = Record<string, unknown>;
type Filter = { field: string; op: '==' | '<='; value: unknown };

function clone(data: Doc): Doc {
  const out: Doc = {};
  for (const [k, v] of Object.entries(data)) out[k] = Array.isArray(v) ? [...v] : v;
  return out;
}

function fieldName(field: unknown): string {
  if (typeof field === 'string') return field;
  const fp = field as { isEqual?: (o: FieldPath) => boolean };
  if (fp && typeof fp.isEqual === 'function' && fp.isEqual(FieldPath.documentId())) return '__name__';
  return String(field);
}

function cmp(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = String(a);
  const sb = String(b);
  return sa === sb ? 0 : sa < sb ? -1 : 1;
}

class FakeRef {
  constructor(readonly store: FakeStore, readonly collection: string, readonly id: string) {}
  get path() {
    return `${this.collection}/${this.id}`;
  }
  async get() {
    return this.store.snap(this.path, this.id);
  }
  async set(data: Doc) {
    this.store.docs.set(this.path, clone(data));
  }
  async update(data: Doc) {
    const current = this.store.docs.get(this.path);
    if (!current) throw new Error('fake_update_missing');
    this.store.docs.set(this.path, { ...current, ...clone(data) });
  }
  async delete() {
    this.store.docs.delete(this.path);
  }
}

class FakeQuery {
  constructor(
    private readonly store: FakeStore,
    private readonly collection: string,
    private readonly filters: Filter[] = [],
    private readonly orders: string[] = [],
    private readonly after?: unknown[],
    private readonly max?: number,
  ) {}
  doc(id: string) {
    return new FakeRef(this.store, this.collection, id);
  }
  where(field: unknown, op: '==' | '<=', value: unknown) {
    return new FakeQuery(this.store, this.collection, [...this.filters, { field: fieldName(field), op, value }], this.orders, this.after, this.max);
  }
  orderBy(field: unknown) {
    return new FakeQuery(this.store, this.collection, this.filters, [...this.orders, fieldName(field)], this.after, this.max);
  }
  startAfter(...values: unknown[]) {
    return new FakeQuery(this.store, this.collection, this.filters, this.orders, values, this.max);
  }
  limit(n: number) {
    return new FakeQuery(this.store, this.collection, this.filters, this.orders, this.after, n);
  }
  async get() {
    if (this.store.missingIndex && this.filters.some((f) => f.field === 'status' || f.field === 'recoverable')) {
      throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 });
    }
    const value = (id: string, data: Doc, field: string) => (field === '__name__' ? id : data[field]);
    let rows = this.store.rows(this.collection).filter(([id, data]) =>
      this.filters.every((f) => {
        const actual = value(id, data, f.field);
        if (actual === undefined) return false;
        if (f.op === '==') return actual === f.value;
        return typeof actual === 'number' && typeof f.value === 'number' && actual <= f.value;
      }) && this.orders.every((o) => o === '__name__' || data[o] !== undefined));
    rows.sort((a, b) => {
      for (const o of this.orders) {
        const c = cmp(value(a[0], a[1], o), value(b[0], b[1], o));
        if (c !== 0) return c;
      }
      return 0;
    });
    if (this.after) {
      const after = this.after;
      rows = rows.filter(([id, data]) => {
        for (let i = 0; i < after.length; i += 1) {
          const c = cmp(value(id, data, this.orders[i]), after[i]);
          if (c !== 0) return c > 0;
        }
        return false;
      });
    }
    if (this.max != null) rows = rows.slice(0, this.max);
    const docs = rows.map(([id, data]) => ({ id, ref: new FakeRef(this.store, this.collection, id), data: () => clone(data) }));
    return { docs, empty: docs.length === 0, size: docs.length };
  }
}

class FakeStore {
  readonly docs = new Map<string, Doc>();
  missingIndex = false;
  writes: string[] = [];
  private chain: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    return new FakeQuery(this, name);
  }

  rows(collection: string): Array<[string, Doc]> {
    const out: Array<[string, Doc]> = [];
    for (const [path, data] of this.docs) {
      const slash = path.indexOf('/');
      if (path.slice(0, slash) === collection && !path.slice(slash + 1).includes('/')) out.push([path.slice(slash + 1), data]);
    }
    return out;
  }

  snap(path: string, id: string) {
    const data = this.docs.get(path);
    return { exists: data !== undefined, id, data: () => (data ? clone(data) : undefined) };
  }

  seed(collection: string, id: string, data: Doc) {
    this.docs.set(`${collection}/${id}`, clone(data));
  }

  raw(collection: string, id: string): Doc | undefined {
    const data = this.docs.get(`${collection}/${id}`);
    return data ? clone(data) : undefined;
  }

  batch() {
    const staged: Array<() => void> = [];
    return {
      set: (ref: FakeRef, data: Doc) => staged.push(() => this.docs.set(ref.path, clone(data))),
      delete: (ref: FakeRef) => staged.push(() => this.docs.delete(ref.path)),
      update: (ref: FakeRef, data: Doc) => staged.push(() => this.docs.set(ref.path, { ...(this.docs.get(ref.path) ?? {}), ...clone(data) })),
      commit: async () => {
        for (const apply of staged) apply();
      },
    };
  }

  runTransaction<T>(fn: (tx: never) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const staged: Array<{ path: string; kind: 'set' | 'update' | 'delete'; data?: Doc }> = [];
      const tx = {
        get: async (ref: FakeRef) => {
          if (staged.length > 0) throw new Error('fake_tx_read_after_write');
          return this.snap(ref.path, ref.id);
        },
        set: (ref: FakeRef, data: Doc) => {
          staged.push({ path: ref.path, kind: 'set', data: clone(data) });
        },
        update: (ref: FakeRef, data: Doc) => {
          staged.push({ path: ref.path, kind: 'update', data: clone(data) });
        },
        delete: (ref: FakeRef) => {
          staged.push({ path: ref.path, kind: 'delete' });
        },
      };
      const result = await fn(tx as never);
      for (const w of staged) {
        if (w.kind === 'update' && !this.docs.has(w.path)) throw Object.assign(new Error('5 NOT_FOUND'), { code: 5 });
      }
      for (const w of staged) {
        if (w.kind === 'delete') this.docs.delete(w.path);
        else if (w.kind === 'set') this.docs.set(w.path, w.data!);
        else this.docs.set(w.path, { ...this.docs.get(w.path)!, ...w.data! });
        this.writes.push(w.path);
      }
      return result;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

const asStore = (s: FakeStore) => s as unknown as FirestoreLike;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const OUTBOX = 'billingAckOutbox';
const BINDINGS = 'purchaseBindings';
const MONTHLY = 'app.oracly.premium.monthly';
const KIND = productKind(MONTHLY);
const SUB_A = 'sub:0123456789abcdef01234567';
const SUB_B = 'sub:fedcba9876543210fedcba98';
const T0 = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const HASH_A = sha(SUB_A);
const HASH_B = sha(SUB_B);

function legacyJob(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: SUB_A,
    platform: 'android',
    productId: MONTHLY,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: T0,
    nextAttemptAtMs: T0,
    status: 'pending',
    lastReason: 'awaiting_ack',
    ...overrides,
  };
}

function newJob(token: string, overrides: Partial<AckJob> = {}): AckJob {
  const { identityKey: _drop, ...rest } = legacyJob(token, overrides);
  return { ...rest, ownerHash: HASH_A, ...overrides } as AckJob;
}

function seedDeliveredBinding(store: FakeStore, token: string, owner: string = SUB_A, extra: Doc = {}) {
  store.seed(BINDINGS, bindingDocumentId('android', token), {
    identityKey: owner,
    platform: 'android',
    productId: MONTHLY,
    kind: KIND,
    status: 'active',
    deliveredAtMs: T0 - 1000,
    deliveredIdentityHashes: [sha(owner)],
    ...extra,
  });
}

function barrier(store: FakeStore, identity: string) {
  store.seed(ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId(identity), { status: 'deleting' });
}

function gatedOutbox(store: FakeStore) {
  return new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query', delivery: { bindingCollection: BINDINGS } });
}

const activePending = async (): Promise<BillingVerifyResult> => ({ status: 'active', reason: 'subscription_active', acknowledgementPending: true });

function ackRecorder(result: PlayAcknowledgeResult = { ok: true, permanent: false, already: false }) {
  const tokens: string[] = [];
  return {
    tokens,
    acknowledge: async (request: { purchaseToken: string }): Promise<PlayAcknowledgeResult> => {
      tokens.push(request.purchaseToken);
      return result;
    },
  };
}

function captureLog() {
  const entries: Array<{ level: string; msg: string; fields: Record<string, unknown> }> = [];
  const at = (level: string) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, msg, fields });
  };
  const log = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug'), trace: at('trace'), fatal: at('fatal'), child: () => log };
  return { entries, log: log as unknown as FastifyBaseLogger };
}

function deletion(store: FakeStore) {
  return new FirestoreAccountDeletionRepository(store as unknown as Firestore, null, null);
}

function expireMs(doc: Doc | undefined): number {
  return (doc?.expireAt as Timestamp).toMillis();
}

// ---------------------------------------------------------------------------
// T1 / gate
// ---------------------------------------------------------------------------

describe('D-216 Faz 1 gate and T1 (new pending job schema)', () => {
  it('gate is closed by default and the Faz 0 reader is present', () => {
    expect(PREMIUM_ACK_OWNER_HASH_WRITES).toBe(false);
    expect(PREMIUM_ACK_OWNER_HASH_READER).toBe(true);
    expect(premiumAckOwnerFields(SUB_A)).toEqual({ identityKey: SUB_A });
    const legacy = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'gate-tok', nowMs: T0 });
    expect(legacy).toMatchObject({ identityKey: SUB_A, id: ackJobId('android', 'gate-tok') });
    expect(legacy).not.toHaveProperty('ownerHash');
  });

  it('T1: gate open → the new pending job has ownerHash = sha256Hex(identityKey) and no identityKey', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const fail = ackRecorder({ ok: false, permanent: false, already: false });
    const settled = await settlePremiumPlayAckDetailed({
      request: { platform: 'android', productId: MONTHLY, purchaseToken: 't1-token' },
      result: { status: 'active', acknowledgementPending: true },
      identityKey: SUB_A,
      outbox,
      acknowledge: fail.acknowledge,
      nowMs: T0,
      ownerHashWrites: true,
    });
    expect(settled.outcome).toBe('pending');
    const doc = store.raw(OUTBOX, ackJobId('android', 't1-token'))!;
    expect(doc.status).toBe('pending');
    expect(doc.ownerHash).toBe(HASH_A);
    expect(doc).not.toHaveProperty('identityKey');
    expect(doc.purchaseToken).toBe('t1-token');
    expect(doc).not.toHaveProperty('expireAt');
  });

  it('P-6: gate open → ip: / tok: / malformed identities get no job (fail closed), the outbox stays empty', async () => {
    for (const identity of ['ip:0123456789abcdef01234567', 'tok:0123456789abcdef01234567', 'sub:XYZ', 'sub:0123', '']) {
      expect(premiumAckOwnerFields(identity, true)).toBeNull();
      const store = new FakeStore();
      const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
      const ack = ackRecorder();
      const settled = await settlePremiumPlayAckDetailed({
        request: { platform: 'android', productId: MONTHLY, purchaseToken: 'p6-token' },
        result: { status: 'active', acknowledgementPending: true },
        identityKey: identity,
        outbox,
        acknowledge: ack.acknowledge,
        nowMs: T0,
        ownerHashWrites: true,
      });
      expect(settled).toMatchObject({ outcome: 'pending', errorCode: 'owner_ineligible', attention: 1 });
      expect(ack.tokens).toEqual([]);
      expect(store.rows(OUTBOX)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// T2 — classification: legacy and new schema identical
// ---------------------------------------------------------------------------

describe('D-216 T2: classifyPlayAckDelivery legacy == new schema (D-205 / D-207 table)', () => {
  const delivered = { platform: 'android', productId: MONTHLY, kind: KIND, status: 'active', deliveredAtMs: T0, deliveredIdentityHashes: [HASH_A] };
  const rows: Array<[string, Doc | undefined]> = [
    ['missing', undefined],
    ['owner, delivered', { ...delivered, identityKey: SUB_A }],
    ['other owner', { ...delivered, identityKey: SUB_B, deliveredIdentityHashes: [HASH_B] }],
    ['other owner, history has A', { ...delivered, identityKey: SUB_B, ownerHistoryHashes: [HASH_A] }],
    ['anonymized + rebindEligible', { ...delivered, identityKey: null, rebindEligible: true, previousOwnerHash: HASH_A }],
    ['anonymized, not rebindEligible', { ...delivered, identityKey: null, previousOwnerHash: HASH_A }],
    ['ios platform', { ...delivered, identityKey: SUB_A, platform: 'ios' }],
    ['other product', { ...delivered, identityKey: SUB_A, productId: 'app.oracly.premium.lifetime' }],
    ['missing status', { ...delivered, identityKey: SUB_A, status: undefined }],
    ['inactive', { ...delivered, identityKey: SUB_A, status: 'inactive' }],
    ['expired', { ...delivered, identityKey: SUB_A, status: 'expired' }],
    ['pending', { ...delivered, identityKey: SUB_A, status: 'pending' }],
    ['no delivery proof', { ...delivered, identityKey: SUB_A, deliveredAtMs: undefined }],
    ['proof for another identity', { ...delivered, identityKey: SUB_A, deliveredIdentityHashes: [HASH_B] }],
  ];
  for (const [name, data] of rows) {
    it(`${name}: same evidence for { identityKey } and { ownerHash }`, () => {
      const legacy = classifyPlayAckDelivery(data, { identityKey: SUB_A, productId: MONTHLY });
      const hashed = classifyPlayAckDelivery(data, { ownerHash: HASH_A, productId: MONTHLY });
      expect(hashed).toBe(legacy);
    });
  }

  it('fake / broken owner data is a conflict (never delivered)', () => {
    const data = { ...delivered, identityKey: SUB_A };
    expect(classifyPlayAckDelivery(data, { ownerHash: HASH_B, productId: MONTHLY })).toBe('conflict');
    expect(classifyPlayAckDelivery(data, { ownerHash: 'not-a-hash', productId: MONTHLY })).toBe('conflict');
    expect(classifyPlayAckDelivery(data, { ownerHash: HASH_A.toUpperCase(), productId: MONTHLY })).toBe('conflict');
    expect(classifyPlayAckDelivery(data, { identityKey: SUB_A, ownerHash: HASH_B, productId: MONTHLY })).toBe('conflict');
    expect(classifyPlayAckDelivery(data, { productId: MONTHLY })).toBe('conflict');
    expect(ackJobOwnerHash({ identityKey: SUB_A, ownerHash: HASH_A })).toBe(HASH_A);
    expect(ackJobOwnerHash({ identityKey: SUB_A, ownerHash: HASH_B })).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// T3 / T4 / T5 — terminal cleanup, TTL field, review
// ---------------------------------------------------------------------------

describe('D-216 T3–T5: terminal cleanup, expireAt only on definitive close, review record', () => {
  it('T3: done → no token / identity / hash / lastFailure / lease; expireAt = terminalAt + 7 days', async () => {
    for (const job of [legacyJob('t3-legacy', { lastFailure: 'ack_server_503', attempts: 2 }), newJob('t3-new')]) {
      const store = new FakeStore();
      seedDeliveredBinding(store, job.purchaseToken);
      const outbox = gatedOutbox(store);
      expect(await outbox.enqueue(job, SUB_A)).toBe('enqueued');
      store.seed(OUTBOX, job.id, { ...store.raw(OUTBOX, job.id)!, lastFailure: 'ack_server_503' });
      const before = Date.now();
      const { tally } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ackRecorder().acknowledge });
      const after = Date.now();
      expect(tally.done).toBe(1);
      const doc = store.raw(OUTBOX, job.id)!;
      expect(doc).toMatchObject({ status: 'done', recoverable: false, lastReason: 'acknowledged', productId: MONTHLY });
      for (const field of ['purchaseToken', 'identityKey', 'ownerHash', 'lastFailure', 'leaseOwner', 'leaseUntilMs']) {
        expect(doc, field).not.toHaveProperty(field);
      }
      expect(doc.terminalAtMs as number).toBeGreaterThanOrEqual(before);
      expect(doc.terminalAtMs as number).toBeLessThanOrEqual(after);
      expect(expireMs(doc)).toBe((doc.terminalAtMs as number) + PLAY_ACK_TERMINAL_RETENTION_MS);
      expect(PLAY_ACK_TERMINAL_RETENTION_MS).toBe(7 * DAY);
    }
  });

  it('T3: closed recoverable:false (definitive Play end) → same cleanup and expireAt', async () => {
    const store = new FakeStore();
    const job = legacyJob('t3-closed');
    const outbox = gatedOutbox(store);
    await outbox.enqueue(job);
    const { tally } = await runPremiumAckSweepDetailed({
      outbox,
      nowMs: T0 + 1000,
      reverify: async () => ({ status: 'expired', reason: 'subscription_expired' }),
      acknowledge: ackRecorder().acknowledge,
    });
    expect(tally.closed).toBe(1);
    const doc = store.raw(OUTBOX, job.id)!;
    expect(doc).toMatchObject({ status: 'closed', recoverable: false });
    expect(doc).not.toHaveProperty('purchaseToken');
    expect(doc).not.toHaveProperty('identityKey');
    expect(doc).not.toHaveProperty('leaseOwner');
    expect(expireMs(doc)).toBe((doc.terminalAtMs as number) + 7 * DAY);
  });

  it('T4 + 71 h budget: closed recoverable:true keeps token and owner, never expireAt; review due +24 h; nothing lost later', async () => {
    const store = new FakeStore();
    const job = legacyJob('t4-stall');
    const outbox = gatedOutbox(store);
    await outbox.enqueue(job);
    const end = ackBudgetEndMs(job);
    expect(end - T0).toBe(71 * HOUR);
    const { tally } = await runPremiumAckSweepDetailed({ outbox, nowMs: end, reverify: activePending, acknowledge: ackRecorder().acknowledge });
    expect(tally.closed).toBe(1);
    const doc = store.raw(OUTBOX, job.id)!;
    expect(doc).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline', purchaseToken: 't4-stall', identityKey: SUB_A });
    expect(doc).not.toHaveProperty('expireAt');
    expect(doc).not.toHaveProperty('terminalAtMs');
    const required = doc.reviewRequiredAtMs as number;
    expect(doc.reviewDueAtMs).toBe(required + PLAY_ACK_REVIEW_DUE_MS);
    expect(PLAY_ACK_REVIEW_DUE_MS).toBe(DAY);
    // Visible: counted as an open review; overdue only after the 24 h target.
    expect(await summarizePremiumAckReviews(outbox, required + 1)).toEqual({ open: 1, overdue: 0, complete: true });
    expect(await summarizePremiumAckReviews(outbox, required + DAY + 1)).toEqual({ open: 1, overdue: 1, complete: true });
    // Time passing grants nothing: a much later sweep / summary changes nothing.
    const snapshot = store.raw(OUTBOX, job.id);
    await runPremiumAckSweepDetailed({ outbox, nowMs: end + 30 * DAY, reverify: activePending, acknowledge: ackRecorder().acknowledge });
    await summarizePremiumAckReviews(outbox, end + 30 * DAY);
    expect(store.raw(OUTBOX, job.id)).toEqual(snapshot);
  });

  it('T4: a second stall keeps the first review time (no reset by repetition)', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const job = legacyJob('t4-repeat');
    await outbox.enqueue(job);
    const lease1 = (await outbox.claim(job.id, { nowMs: T0, mode: 'due' }))!.lease;
    await outbox.close(job.id, 'deadline', lease1, { recoverable: true });
    const first = store.raw(OUTBOX, job.id)!.reviewRequiredAtMs;
    const lease2 = (await outbox.claim(job.id, { nowMs: T0 + 1, mode: 'recover' }))!.lease;
    await outbox.close(job.id, 'delivery_unproven', lease2, { recoverable: true, lastFailure: 'delivery_missing' });
    expect(store.raw(OUTBOX, job.id)!.reviewRequiredAtMs).toBe(first);
  });

  it('T5: pending after a failure and a reopened job never carry expireAt / terminalAtMs / review fields', async () => {
    const store = new FakeStore();
    const outbox = gatedOutbox(store);
    const job = legacyJob('t5-reopen');
    await outbox.enqueue(job);
    const failed = await runPremiumAckSweepDetailed({
      outbox,
      nowMs: T0 + 1000,
      reverify: async () => ({ status: 'error', reason: 'provider_unavailable' }),
      acknowledge: ackRecorder().acknowledge,
    });
    expect(failed.tally.pending).toBe(1);
    expect(store.raw(OUTBOX, job.id)).not.toHaveProperty('expireAt');
    // terminal close, then a fresh verify reopens it
    const lease = (await outbox.claim(job.id, { nowMs: T0 + DAY, mode: 'pending' }))!.lease;
    expect(await outbox.close(job.id, 'expired', lease, { recoverable: false })).toBe(true);
    expect(store.raw(OUTBOX, job.id)).toHaveProperty('expireAt');
    expect(await outbox.enqueue(legacyJob('t5-reopen', { createdAtMs: T0 + 2 * DAY, nextAttemptAtMs: T0 + 2 * DAY }))).toBe('enqueued');
    const reopened = store.raw(OUTBOX, job.id)!;
    expect(reopened).toMatchObject({ status: 'pending', reopenCount: 1, createdAtMs: T0, purchaseToken: 't5-reopen' });
    for (const field of ['expireAt', 'terminalAtMs', 'reviewRequiredAtMs', 'reviewDueAtMs', 'ownerDeleted']) expect(reopened).not.toHaveProperty(field);
    // reopenedAckJob drops them explicitly even when they were present
    const stale = reopenedAckJob(
      { createdAtMs: T0, expireAt: Timestamp.fromMillis(T0), terminalAtMs: T0, reviewRequiredAtMs: T0, reviewDueAtMs: T0, ownerDeleted: true },
      { ...legacyJob('x'), expireAt: Timestamp.fromMillis(T0) } as never,
      T0,
    );
    for (const field of ['expireAt', 'terminalAtMs', 'reviewRequiredAtMs', 'reviewDueAtMs', 'ownerDeleted']) expect(stale).not.toHaveProperty(field);
  });

  it('reopen of a stalled (recoverable) job: pending again, review cleared, budget start kept', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const job = legacyJob('reopen-stall');
    await outbox.enqueue(job);
    const lease = (await outbox.claim(job.id, { nowMs: T0, mode: 'due' }))!.lease;
    await outbox.close(job.id, 'deadline', lease, { recoverable: true });
    expect(await outbox.enqueue(legacyJob('reopen-stall', { createdAtMs: T0 + DAY }))).toBe('enqueued');
    const doc = store.raw(OUTBOX, job.id)!;
    expect(doc).toMatchObject({ status: 'pending', createdAtMs: T0, reopenCount: 1 });
    expect(doc).not.toHaveProperty('reviewRequiredAtMs');
    expect(doc).not.toHaveProperty('expireAt');
  });

  it('memory outbox applies the same cleanup', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const job = legacyJob('mem');
    await outbox.enqueue(job);
    const lease = (await outbox.claim(job.id, { nowMs: T0, mode: 'due' }))!.lease;
    expect(await outbox.markDone(job.id, lease)).toBe(true);
    const doc = await outbox.get(job.id);
    expect(doc?.purchaseToken).toBeUndefined();
    expect(doc?.identityKey).toBeUndefined();
    expect(doc?.leaseOwner).toBeUndefined();
    expect(doc?.expireAt).toBeInstanceOf(Timestamp);
  });
});

// ---------------------------------------------------------------------------
// T6 / T7 — barriers
// ---------------------------------------------------------------------------

describe('D-216 T6 / T7: deletion barrier on enqueue and claim', () => {
  it('T6: enqueue after the barrier → account_deleted, nothing written (legacy and new schema)', async () => {
    for (const job of [legacyJob('t6-a'), newJob('t6-b')]) {
      const store = new FakeStore();
      barrier(store, SUB_A);
      const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
      expect(await outbox.enqueue(job, SUB_A)).toBe('account_deleted');
      expect(store.raw(OUTBOX, job.id)).toBeUndefined();
    }
  });

  it('T6: a closed job is not reopened for a deleted owner', async () => {
    const store = new FakeStore();
    const job = legacyJob('t6-closed', { status: 'closed', recoverable: true, lastReason: 'deadline' });
    store.seed(OUTBOX, job.id, job as unknown as Doc);
    barrier(store, SUB_A);
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const snapshot = store.raw(OUTBOX, job.id);
    expect(await outbox.enqueue(legacyJob('t6-closed'))).toBe('account_deleted');
    expect(store.raw(OUTBOX, job.id)).toEqual(snapshot);
  });

  it('T6: settle after the barrier writes no job and acknowledges nothing', async () => {
    const store = new FakeStore();
    barrier(store, SUB_A);
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const ack = ackRecorder();
    const settled = await settlePremiumPlayAckDetailed({
      request: { platform: 'android', productId: MONTHLY, purchaseToken: 't6-settle' },
      result: { status: 'active', acknowledgementPending: true },
      identityKey: SUB_A,
      outbox,
      acknowledge: ack.acknowledge,
      nowMs: T0,
    });
    expect(settled.outcome).toBe('not_required');
    expect(ack.tokens).toEqual([]);
    expect(store.rows(OUTBOX)).toEqual([]);
  });

  it('enqueue refuses a job whose owner is not the barrier identity (fixed message, no token / identity / hash)', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const error = await outbox.enqueue(newJob('mismatch-token'), SUB_B).catch((e: Error) => e);
    expect((error as Error).message).toBe('premium_ack_owner_mismatch');
    const missing = await outbox.enqueue({ ...newJob('mismatch-token') }).catch((e: Error) => e);
    expect((missing as Error).message).toBe('premium_ack_owner_required');
    for (const e of [error, missing]) {
      const text = `${(e as Error).message} ${(e as Error).stack ?? ''}`;
      expect(text).not.toContain('mismatch-token');
      expect(text).not.toContain(SUB_A);
      expect(text).not.toContain(HASH_A);
    }
    expect(store.rows(OUTBOX)).toEqual([]);
  });

  it('T7: claimWithPlayAck after the barrier → account_deleted; no binding, no job (both schemas)', async () => {
    for (const ownerHashWrites of [false, true]) {
      const store = new FakeStore();
      barrier(store, SUB_A);
      const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
      const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 't7-token', nowMs: T0, ownerHashWrites })!;
      const outcome = await repo.claimWithPlayAck(purchaseBindingKey('android', 't7-token'), SUB_A, { platform: 'android', productId: MONTHLY }, ack);
      expect(outcome).toBe('account_deleted');
      expect(store.rows(BINDINGS)).toEqual([]);
      expect(store.rows(OUTBOX)).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// T8 / T9 — account deletion sweep
// ---------------------------------------------------------------------------

describe('D-216 T8 / T9: account deletion sweep of ack jobs (P-5 A)', () => {
  function seedMixed(store: FakeStore) {
    const jobs = {
      legacyPending: legacyJob('del-lp', { leaseOwner: 'lease-held', leaseUntilMs: T0 + 1000, attempts: 3 }),
      newPending: newJob('del-np'),
      legacyStalled: legacyJob('del-ls', { status: 'closed', recoverable: true, lastReason: 'deadline' }),
      legacyDone: legacyJob('del-ld', { status: 'done', recoverable: false, lastReason: 'acknowledged' }),
      legacyTerminal: legacyJob('del-lt', { status: 'closed', recoverable: false, lastReason: 'expired' }),
      otherPending: { ...legacyJob('del-other'), identityKey: SUB_B },
    };
    for (const job of Object.values(jobs)) store.seed(OUTBOX, job.id, job as unknown as Doc);
    return jobs;
  }

  it('T8: done / definitive deleted; pending / recoverable anonymized (identityKey removed, ownerHash + ownerDeleted), lease / token kept; other owner untouched', async () => {
    const store = new FakeStore();
    const jobs = seedMixed(store);
    const receipt = await deletion(store).deleteForIdentity(SUB_A);
    expect(receipt.status).toBe('accepted');
    expect(store.raw(OUTBOX, jobs.legacyDone.id)).toBeUndefined();
    expect(store.raw(OUTBOX, jobs.legacyTerminal.id)).toBeUndefined();
    for (const job of [jobs.legacyPending, jobs.newPending, jobs.legacyStalled]) {
      const doc = store.raw(OUTBOX, job.id)!;
      expect(doc).not.toHaveProperty('identityKey');
      expect(doc).toMatchObject({ ownerHash: HASH_A, ownerDeleted: true, purchaseToken: job.purchaseToken, status: job.status });
    }
    expect(store.raw(OUTBOX, jobs.legacyPending.id)).toMatchObject({ leaseOwner: 'lease-held', leaseUntilMs: T0 + 1000, attempts: 3 });
    expect(store.raw(OUTBOX, jobs.otherPending.id)).toEqual(jobs.otherPending);
    // no entitlement / binding / profile / user document was written
    expect(store.rows(BINDINGS)).toEqual([]);
    expect(store.rows('userProfiles')).toEqual([]);
    // idempotent: a second run changes nothing
    const before = new Map(store.rows(OUTBOX));
    await deletion(store).deleteForIdentity(SUB_A);
    expect(new Map(store.rows(OUTBOX))).toEqual(before);
  });

  it('T8 (P-6): a non-sub identity loses its identityKey but never gets an ownerHash', async () => {
    const store = new FakeStore();
    const tokIdentity = 'tok:0123456789abcdef01234567';
    const job = { ...legacyJob('del-tok'), identityKey: tokIdentity };
    store.seed(OUTBOX, job.id, job as unknown as Doc);
    await deletion(store).deleteForIdentity(tokIdentity);
    const doc = store.raw(OUTBOX, job.id)!;
    expect(doc).not.toHaveProperty('identityKey');
    expect(doc).not.toHaveProperty('ownerHash');
    expect(doc.ownerDeleted).toBe(true);
    // without any owner the delivery gate fails closed (no acknowledge)
    expect(classifyPlayAckDelivery({ platform: 'android', productId: MONTHLY, kind: KIND, status: 'active' }, doc as never)).toBe('conflict');
  });

  it('T9: after the sweep deleted a (pre-D-216) done job, a late markDone / close / failure returns false and never re-creates it', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const job = legacyJob('t9-late', { status: 'done', recoverable: false, lastReason: 'acknowledged', leaseOwner: 'late-lease', leaseUntilMs: T0 + DAY });
    store.seed(OUTBOX, job.id, job as unknown as Doc);
    await deletion(store).deleteForIdentity(SUB_A);
    expect(store.raw(OUTBOX, job.id)).toBeUndefined();
    expect(await outbox.markDone(job.id, 'late-lease')).toBe(false);
    expect(await outbox.close(job.id, 'expired', 'late-lease', { recoverable: false })).toBe(false);
    expect(await outbox.recordFailure(job.id, 'x', T0 + DAY, 'late-lease')).toBe(false);
    expect(await outbox.release(job.id, 'late-lease')).toBe(false);
    expect(store.raw(OUTBOX, job.id)).toBeUndefined();
  });

  it('T9: a D-216 done job holds no identity, so the owner sweep cannot even find it (nothing to clean)', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const job = legacyJob('t9-new-done');
    await outbox.enqueue(job);
    const lease = (await outbox.claim(job.id, { nowMs: T0, mode: 'due' }))!.lease;
    expect(await outbox.markDone(job.id, lease)).toBe(true);
    const done = store.raw(OUTBOX, job.id);
    await deletion(store).deleteForIdentity(SUB_A);
    expect(store.raw(OUTBOX, job.id)).toEqual(done);
    expect(JSON.stringify(done)).not.toContain(SUB_A);
  });

  it('T9: a lease held across the sweep still finishes the anonymized job (fenced, no identity written back)', async () => {
    const store = new FakeStore();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const job = legacyJob('t9-held');
    await outbox.enqueue(job);
    const lease = (await outbox.claim(job.id, { nowMs: T0, mode: 'due' }))!.lease;
    await deletion(store).deleteForIdentity(SUB_A);
    expect(store.raw(OUTBOX, job.id)).toMatchObject({ leaseOwner: lease, ownerDeleted: true, ownerHash: HASH_A });
    expect(await outbox.markDone(job.id, lease)).toBe(true);
    const doc = store.raw(OUTBOX, job.id)!;
    expect(doc.status).toBe('done');
    for (const field of ['identityKey', 'ownerHash', 'ownerDeleted', 'purchaseToken']) expect(doc).not.toHaveProperty(field);
  });
});

// ---------------------------------------------------------------------------
// P-5 — acknowledge after deletion
// ---------------------------------------------------------------------------

describe('D-216 P-5: acknowledge after account deletion only with every condition', () => {
  async function deletedOwnerFixture(bindingExtra: Doc = {}) {
    const store = new FakeStore();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const token = 'p5-token';
    // purchase delivered + job persisted BEFORE the barrier (claim transaction)
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: token, nowMs: T0 })!;
    const outcome = await repo.claimWithPlayAck(purchaseBindingKey('android', token), SUB_A, {
      platform: 'android',
      productId: MONTHLY,
      entitlement: { status: 'active', expiryAtMs: null, verifiedAtMs: T0, kind: KIND! },
    }, ack);
    expect(outcome).toBe('claimed');
    if (Object.keys(bindingExtra).length > 0) {
      const id = bindingDocumentId('android', token);
      store.seed(BINDINGS, id, { ...store.raw(BINDINGS, id)!, ...bindingExtra });
    }
    await deletion(store).deleteForIdentity(SUB_A);
    return { store, token, id: ack.id };
  }

  it('job before barrier + delivery proof + owner hash match + Play active/pending → acknowledged; no binding / user write', async () => {
    const { store, token, id } = await deletedOwnerFixture();
    const binding = store.raw(BINDINGS, id);
    expect(binding).toMatchObject({ identityKey: null, rebindEligible: true, previousOwnerHash: HASH_A });
    const outbox = gatedOutbox(store);
    const ack = ackRecorder();
    const writesBefore = store.writes.length;
    const { tally } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ack.acknowledge });
    expect(tally.done).toBe(1);
    expect(ack.tokens).toEqual([token]);
    expect(store.raw(BINDINGS, id)).toEqual(binding);
    expect(store.writes.slice(writesBefore).every((path) => path.startsWith(`${OUTBOX}/`))).toBe(true);
    expect(store.rows('userProfiles')).toEqual([]);
    expect(store.raw(ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId(SUB_A))?.status).toBe('accepted');
  });

  it('no delivery proof → fail closed: no acknowledge, job stays recoverable', async () => {
    const { store, id } = await deletedOwnerFixture({ deliveredIdentityHashes: [] });
    const outbox = gatedOutbox(store);
    const ack = ackRecorder();
    const { tally } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ack.acknowledge });
    expect(ack.tokens).toEqual([]);
    expect(tally.closed).toBe(1);
    expect(store.raw(OUTBOX, id)).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'delivery_delivery_unproven' });
  });

  it('Play not active / not pending → no acknowledge (reverify first)', async () => {
    const { store } = await deletedOwnerFixture();
    const outbox = gatedOutbox(store);
    const ack = ackRecorder();
    await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: async () => ({ status: 'error', reason: 'provider_unavailable' }), acknowledge: ack.acknowledge });
    expect(ack.tokens).toEqual([]);
  });

  it('owner hash of another account (fake ownership) → conflict, never acknowledged', async () => {
    const store = new FakeStore();
    seedDeliveredBinding(store, 'p5-fake');
    const outbox = gatedOutbox(store);
    const job = { ...newJob('p5-fake'), ownerHash: HASH_B };
    store.seed(OUTBOX, job.id, job as unknown as Doc);
    const ack = ackRecorder();
    await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ack.acknowledge });
    expect(ack.tokens).toEqual([]);
    expect(store.raw(OUTBOX, job.id)).toMatchObject({ status: 'closed', recoverable: true, lastFailure: 'delivery_conflict' });
    const broken = { ...newJob('p5-broken'), ownerHash: 'zz' };
    seedDeliveredBinding(store, 'p5-broken');
    store.seed(OUTBOX, broken.id, broken as unknown as Doc);
    await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 2000, reverify: activePending, acknowledge: ack.acknowledge });
    expect(ack.tokens).toEqual([]);
  });

  it('no new ack job after the barrier: a later verify / recovery claim of the deleted owner writes nothing', async () => {
    const { store, token, id } = await deletedOwnerFixture();
    const before = store.raw(OUTBOX, id);
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: token, nowMs: T0 + DAY })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', token), SUB_A, { platform: 'android', productId: MONTHLY }, ack)).toBe('account_deleted');
    expect(await new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' }).enqueue(legacyJob(token))).toBe('duplicate');
    expect(store.raw(OUTBOX, id)).toEqual(before);
  });
});

// ---------------------------------------------------------------------------
// Races, restart, mixed schema, Premium kept on failure, T12, T13
// ---------------------------------------------------------------------------

describe('D-216 races, restart, mixed schema, entitlement unchanged', () => {
  it('deletion ↔ enqueue: whichever commits first, no job ever names the deleted identity afterwards', async () => {
    for (const order of ['enqueue-first', 'delete-first'] as const) {
      const store = new FakeStore();
      const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
      const job = legacyJob(`race-${order}`);
      if (order === 'enqueue-first') {
        await Promise.all([outbox.enqueue(job), deletion(store).deleteForIdentity(SUB_A)]);
      } else {
        barrier(store, SUB_A);
        await Promise.all([deletion(store).deleteForIdentity(SUB_A), outbox.enqueue(job)]);
      }
      // a re-sweep (reconcile of the accepted receipt) also runs, as in production
      await deletion(store).deleteForIdentity(SUB_A);
      const doc = store.raw(OUTBOX, job.id);
      if (order === 'delete-first') expect(doc).toBeUndefined();
      if (doc) {
        expect(doc).not.toHaveProperty('identityKey');
        expect(doc).toMatchObject({ ownerDeleted: true, ownerHash: HASH_A });
      }
      expect(JSON.stringify(store.rows(OUTBOX))).not.toContain(SUB_A);
    }
  });

  it('deletion ↔ worker: a sweep running during deletion keeps its fence and writes no identity', async () => {
    const store = new FakeStore();
    seedDeliveredBinding(store, 'race-worker');
    const outbox = gatedOutbox(store);
    await outbox.enqueue(legacyJob('race-worker'));
    const ack = ackRecorder();
    await Promise.all([
      runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ack.acknowledge }),
      deletion(store).deleteForIdentity(SUB_A),
    ]);
    expect(ack.tokens.length).toBeLessThanOrEqual(1);
    expect(JSON.stringify(store.rows(OUTBOX))).not.toContain(SUB_A);
  });

  it('ack failure keeps Premium; repeated ack + restart finishes once', async () => {
    const store = new FakeStore();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const token = 'keep-premium';
    const key = purchaseBindingKey('android', token);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: token, nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(key, SUB_A, {
      platform: 'android',
      productId: MONTHLY,
      entitlement: { status: 'active', expiryAtMs: null, verifiedAtMs: T0, kind: KIND! },
    }, ack)).toBe('claimed');
    const first = gatedOutbox(store);
    const failing = ackRecorder({ ok: false, permanent: false, already: false });
    for (let i = 0; i < 3; i += 1) {
      const job = store.raw(OUTBOX, ack.id)!;
      await runPremiumAckSweepDetailed({ outbox: first, nowMs: job.nextAttemptAtMs as number, reverify: activePending, acknowledge: failing.acknowledge });
    }
    expect(failing.tokens).toHaveLength(3);
    expect(await repo.peekOwner(key)).toBe(SUB_A);
    expect(store.raw(BINDINGS, ack.id)).toMatchObject({ status: 'active', identityKey: SUB_A });
    // restart: a new outbox instance; Play answers "already acknowledged"
    const second = gatedOutbox(store);
    const already = ackRecorder({ ok: false, permanent: false, already: true });
    const next = store.raw(OUTBOX, ack.id)!.nextAttemptAtMs as number;
    const { tally } = await runPremiumAckSweepDetailed({ outbox: second, nowMs: next, reverify: activePending, acknowledge: already.acknowledge });
    expect(tally.done).toBe(1);
    const again = await runPremiumAckSweepDetailed({ outbox: second, nowMs: next + DAY, reverify: activePending, acknowledge: already.acknowledge });
    expect(again.tally.done).toBe(0);
    expect(already.tokens).toHaveLength(1);
    expect(store.raw(BINDINGS, ack.id)).toMatchObject({ status: 'active', identityKey: SUB_A });
  });

  it('T13 + mixed schema: legacy and new pending jobs are both acknowledged and both cleaned', async () => {
    const store = new FakeStore();
    const legacy = legacyJob('mix-legacy', { leaseOwner: null as never, leaseUntilMs: 0 });
    const hashed = newJob('mix-new');
    for (const job of [legacy, hashed]) {
      store.seed(OUTBOX, job.id, job as unknown as Doc);
      seedDeliveredBinding(store, job.purchaseToken);
    }
    const outbox = gatedOutbox(store);
    const ack = ackRecorder();
    const { tally } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ack.acknowledge });
    expect(tally.done).toBe(2);
    expect(ack.tokens.sort()).toEqual(['mix-legacy', 'mix-new']);
    for (const job of [legacy, hashed]) {
      const doc = store.raw(OUTBOX, job.id)!;
      expect(doc.status).toBe('done');
      for (const field of ['purchaseToken', 'identityKey', 'ownerHash', 'leaseOwner', 'leaseUntilMs']) expect(doc).not.toHaveProperty(field);
    }
  });

  it('T12: binding / entitlement document identical with the gate closed or open; the ack path never writes bindings', async () => {
    const shapes: Doc[] = [];
    for (const ownerHashWrites of [false, true]) {
      const store = new FakeStore();
      const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
      const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 't12', nowMs: T0, ownerHashWrites })!;
      expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 't12'), SUB_A, {
        platform: 'android',
        productId: MONTHLY,
        entitlement: { status: 'active', expiryAtMs: null, verifiedAtMs: T0, kind: KIND! },
      }, ack)).toBe('claimed');
      const binding = store.raw(BINDINGS, ack.id)!;
      const { createdAt: _c, updatedAt: _u, deliveredAtMs: _d, ...stable } = binding;
      shapes.push(stable);
      const job = store.raw(OUTBOX, ack.id)!;
      if (ownerHashWrites) {
        expect(job.ownerHash).toBe(HASH_A);
        expect(job).not.toHaveProperty('identityKey');
      } else {
        expect(job.identityKey).toBe(SUB_A);
        expect(job).not.toHaveProperty('ownerHash');
      }
      const outbox = gatedOutbox(store);
      const writesBefore = store.writes.length;
      await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ackRecorder().acknowledge });
      expect(store.writes.slice(writesBefore).every((path) => path.startsWith(`${OUTBOX}/`))).toBe(true);
      expect(store.raw(BINDINGS, ack.id)).toEqual(binding);
    }
    expect(shapes[1]).toEqual(shapes[0]);
  });

  it('recovery of a stalled new-schema job (reverify first) finishes and cleans it', async () => {
    const store = new FakeStore();
    const job = newJob('rec-new', { status: 'closed', recoverable: true, lastReason: 'deadline' });
    store.seed(OUTBOX, job.id, job as unknown as Doc);
    seedDeliveredBinding(store, 'rec-new');
    const outbox = gatedOutbox(store);
    const ack = ackRecorder();
    expect(await recoverPremiumAck({ outbox, id: job.id, nowMs: T0, reverify: activePending, acknowledge: ack.acknowledge })).toBe('done');
    expect(ack.tokens).toEqual(['rec-new']);
    expect(store.raw(OUTBOX, job.id)).not.toHaveProperty('purchaseToken');
  });
});

// ---------------------------------------------------------------------------
// T11 — no token / id / hash in logs, errors, task bodies, responses
// ---------------------------------------------------------------------------

describe('D-216 T11: token / id / hash never leave the store', () => {
  const TOKEN = 'leak-check-token-T11';
  const ID = ackJobId('android', TOKEN);

  function seeded() {
    const store = new FakeStore();
    store.seed(OUTBOX, ID, newJob(TOKEN, { createdAtMs: Date.now(), nextAttemptAtMs: Date.now() - 1000 }) as unknown as Doc);
    return store;
  }

  it('timer sweep logs (success, delivery refusal, missing index): no token, id, identity or hash', async () => {
    const texts: string[] = [];
    for (const variant of ['ok', 'undelivered', 'index'] as const) {
      const store = seeded();
      if (variant === 'ok') seedDeliveredBinding(store, TOKEN);
      if (variant === 'index') store.missingIndex = true;
      const { entries, log } = captureLog();
      await runPremiumAckTimerSweep(log, { outbox: gatedOutbox(store), reverify: activePending, acknowledge: ackRecorder().acknowledge }, Date.now());
      texts.push(JSON.stringify(entries));
    }
    const text = texts.join('\n');
    for (const secret of [TOKEN, ID, SUB_A, HASH_A]) expect(text).not.toContain(secret);
    expect(text).toContain('index_missing');
  });

  it('sweep / recover HTTP responses and request logs: no token, id, identity or hash', async () => {
    const store = seeded();
    seedDeliveredBinding(store, TOKEN);
    const lines: string[] = [];
    const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
    await registerPremiumAckSweepRoute(app, {} as AppConfig, { outbox: gatedOutbox(store), reverify: activePending, acknowledge: ackRecorder().acknowledge }, async () => true);
    await app.ready();
    const sweep = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    const recover = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: {} });
    await app.close();
    const text = [sweep.body, recover.body, ...lines].join('\n');
    expect(sweep.statusCode).toBe(200);
    for (const secret of [TOKEN, ID, SUB_A, HASH_A]) expect(text).not.toContain(secret);
  });

  it('Cloud Tasks bodies: wake carries only atMs; no raw token / identity / ownerHash in any task request (recover jobId: existing G10C contract)', async () => {
    const requests: unknown[] = [];
    const auth = { request: async (input: unknown) => { requests.push(input); return {} as never; } };
    const config = {
      firebaseProjectId: 'p',
      readingTaskQueue: 'q',
      readingTaskLocation: 'l',
      readingTaskTargetUrl: 'https://target.example/x',
      readingTaskAudience: 'aud',
      readingTaskServiceAccount: 'sa@example.test',
    } as AppConfig;
    const scheduler = createPremiumAckTaskScheduler(config, undefined, auth as never);
    await scheduler.wake(ID, T0);
    await scheduler.recover(ID, 1, T0);
    const bodies = requests.map((r) => {
      const task = (r as { data: { task: { httpRequest: { body: string } } } }).data.task;
      return JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString('utf8')) as Record<string, unknown>;
    });
    expect(bodies[0]).toEqual({ atMs: T0 });
    expect(Object.keys(bodies[1])).toEqual(['jobId']);
    const text = JSON.stringify(requests) + JSON.stringify(bodies);
    for (const secret of [TOKEN, SUB_A, HASH_A]) expect(text).not.toContain(secret);
  });
});
