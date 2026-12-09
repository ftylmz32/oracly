/**
 * G10C-INDEX Faz 1 — paged Premium acknowledge outbox listing (unit level).
 *
 * A counting fake Firestore (this file) with Firestore query semantics:
 * `where ==` / `<=` with type semantics (a document WITHOUT the field never
 * matches), `orderBy(field)` (documents without the field are excluded) and
 * `orderBy(FieldPath.documentId())`, `startAfter(values)`, `limit`, `get()`.
 * Composite indexes are enforced only when the fake is given index
 * definitions (FAILED_PRECONDITION, gRPC 9, otherwise). Transactions are
 * serialized, reads must precede writes, and commit happens at the end.
 *
 * PROVES (fake store only): listing reads are independent of the history
 * size in `query` mode and proportional to it in `legacy-index` mode; paging
 * order, cursor, budget/deferred, FAILED_PRECONDITION fallback, per-job
 * isolation, paged recovery and the index-document micro optimisation.
 * DOES NOT PROVE: real Firestore cost, latency, index build or limits.
 * Measured numbers are local fake-store numbers, never production numbers.
 * Every measurement is printed as `G10CI_MEASURE ...`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { FieldPath } from '@google-cloud/firestore';
import type { FastifyBaseLogger } from 'fastify';
import { FirestoreEntitlementRepository, purchaseBindingKey } from '../src/billing/entitlement-repository.js';
import type { FirestoreLike, FirestoreQueryStoreLike } from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  PLAY_ACK_LEASE_MS,
  PLAY_ACK_LIST_PAGE_SIZE,
  PremiumAckIndexMissing,
  ackJobId,
  runPremiumAckRecoveryDetailed,
  runPremiumAckSweepDetailed,
} from '../src/billing/premium-play-ack.js';
import type {
  AckClaimInput,
  AckCursor,
  AckJob,
  AckLease,
  AckPage,
  AckPageRequest,
  PremiumAckOutbox,
} from '../src/billing/premium-play-ack.js';
import Fastify from 'fastify';
import type { AppConfig } from '../src/config.js';
import { registerPremiumAckSweepRoute, runPremiumAckTimerSweep } from '../src/routes/premium-ack-sweep.js';
import type { BillingVerifyRequest, BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';

// ---------------------------------------------------------------------------
// Counting fake Firestore
// ---------------------------------------------------------------------------

type DocData = Record<string, unknown>;
type Filter = { field: string; op: '==' | '<='; value: unknown };
type QueryDesc = { collection: string; filters: Filter[]; orders: string[]; after?: unknown[]; limit?: number };
type IndexDef = { collectionGroup: string; fields: Array<{ fieldPath: string }> };

type Counters = {
  /** document reads inside transactions */
  txGets: number;
  /** document reads outside transactions */
  docGets: number;
  /** query executions */
  queryGets: number;
  /** documents returned by queries */
  docsReturned: number;
  /** reads (tx or not) of the `index` document */
  indexReads: number;
  /** committed writes of the `index` document */
  indexWrites: number;
  /** committed document writes (set/update/delete) */
  writes: number;
  /** committed transactions */
  txCommitted: number;
  /** failed transactions (callback threw or commit failed) */
  txFailed: number;
};

function zeroCounters(): Counters {
  return { txGets: 0, docGets: 0, queryGets: 0, docsReturned: 0, indexReads: 0, indexWrites: 0, writes: 0, txCommitted: 0, txFailed: 0 };
}

const INDEX_ID = 'index';
const DOC_LIMIT_BYTES = 1_048_576;

/** Firestore storage size estimate of a document (name + `ids` string array); an estimate only. */
function indexDocBytes(collection: string, data: DocData | undefined): number {
  const ids = Array.isArray(data?.ids) ? (data!.ids as unknown[]) : [];
  let bytes = 16 + collection.length + 1 + INDEX_ID.length + 1 + 32 + 'ids'.length + 1;
  for (const id of ids) bytes += String(id).length + 1;
  return bytes;
}

function clone(data: DocData): DocData {
  const out: DocData = {};
  for (const [key, value] of Object.entries(data)) out[key] = Array.isArray(value) ? [...value] : value;
  return out;
}

function fieldName(field: unknown): string {
  if (typeof field === 'string') return field;
  const fp = field as { isEqual?: (other: FieldPath) => boolean };
  if (fp && typeof fp.isEqual === 'function' && fp.isEqual(FieldPath.documentId())) return '__name__';
  return String(field);
}

function matches(actual: unknown, filter: Filter): boolean {
  if (actual === undefined) return false;
  if (filter.op === '==') return typeof actual === typeof filter.value && actual === filter.value;
  return typeof actual === 'number' && typeof filter.value === 'number' && actual <= filter.value;
}

function compareValues(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  const sa = String(a);
  const sb = String(b);
  if (sa === sb) return 0;
  return sa < sb ? -1 : 1;
}

class FakeRef {
  constructor(
    readonly store: CountingFirestore,
    readonly collection: string,
    readonly id: string,
  ) {}

  async get() {
    this.store.counters.docGets += 1;
    if (this.id === INDEX_ID) this.store.counters.indexReads += 1;
    return this.store.snapshot(this.collection, this.id);
  }
}

class FakeQuery {
  constructor(
    private readonly store: CountingFirestore,
    private readonly desc: QueryDesc,
  ) {}

  doc(id: string) {
    return new FakeRef(this.store, this.desc.collection, id);
  }

  where(field: string, op: '==' | '<=', value: unknown) {
    return new FakeQuery(this.store, { ...this.desc, filters: [...this.desc.filters, { field: fieldName(field), op, value }] });
  }

  orderBy(field: unknown) {
    return new FakeQuery(this.store, { ...this.desc, orders: [...this.desc.orders, fieldName(field)] });
  }

  startAfter(...values: unknown[]) {
    return new FakeQuery(this.store, { ...this.desc, after: values });
  }

  limit(count: number) {
    return new FakeQuery(this.store, { ...this.desc, limit: count });
  }

  async get() {
    return this.store.runQuery(this.desc);
  }
}

class CountingFirestore {
  readonly docs = new Map<string, Map<string, DocData>>();
  counters = zeroCounters();
  /** false: collections without `where` (a store without queries). */
  queries = true;
  /** null: no composite-index enforcement; else the declared composite indexes. */
  indexes: IndexDef[] | null = null;
  failQuery?: (desc: QueryDesc) => unknown;
  /** Transactional reads of these ids always throw (gRPC 14). */
  readonly failTxGet = new Set<string>();
  failNextCommit = false;
  /** Largest index document size estimate seen (seed or commit). */
  maxIndexBytes = 0;
  readonly queryLog: QueryDesc[] = [];
  private chain: Promise<unknown> = Promise.resolve();

  coll(name: string): Map<string, DocData> {
    let map = this.docs.get(name);
    if (!map) {
      map = new Map();
      this.docs.set(name, map);
    }
    return map;
  }

  collection(name: string) {
    const query = new FakeQuery(this, { collection: name, filters: [], orders: [] });
    if (this.queries) return query;
    return { doc: (id: string) => query.doc(id) };
  }

  seed(collection: string, id: string, data: DocData) {
    this.coll(collection).set(id, clone(data));
    if (id === INDEX_ID) this.maxIndexBytes = Math.max(this.maxIndexBytes, indexDocBytes(collection, data));
  }

  raw(collection: string, id: string): DocData | undefined {
    const data = this.coll(collection).get(id);
    return data ? clone(data) : undefined;
  }

  snapshot(collection: string, id: string) {
    const data = this.coll(collection).get(id);
    return { exists: data !== undefined, id, data: () => (data ? clone(data) : undefined) };
  }

  reset() {
    this.counters = zeroCounters();
    this.queryLog.length = 0;
  }

  private missingIndex(desc: QueryDesc): unknown {
    if (!this.indexes) return null;
    const fields: string[] = [];
    for (const name of [...desc.filters.map((f) => f.field), ...desc.orders]) {
      if (name !== '__name__' && !fields.includes(name)) fields.push(name);
    }
    if (fields.length < 2) return null;
    const ok = this.indexes.some((ix) => {
      if (ix.collectionGroup !== desc.collection) return false;
      const declared = ix.fields.map((f) => f.fieldPath).filter((p) => p !== '__name__');
      return declared.length === fields.length && declared.every((p, i) => p === fields[i]);
    });
    if (ok) return null;
    return Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 });
  }

  async runQuery(desc: QueryDesc) {
    this.counters.queryGets += 1;
    this.queryLog.push(desc);
    const injected = this.failQuery?.(desc);
    if (injected) throw injected;
    const missing = this.missingIndex(desc);
    if (missing) throw missing;
    const value = (id: string, data: DocData, order: string) => (order === '__name__' ? id : data[order]);
    let rows = [...this.coll(desc.collection).entries()].filter(
      ([id, data]) =>
        desc.filters.every((f) => matches(f.field === '__name__' ? id : data[f.field], f)) &&
        desc.orders.every((o) => o === '__name__' || data[o] !== undefined),
    );
    const cmp = (a: [string, DocData], b: [string, DocData]) => {
      for (const order of desc.orders) {
        const c = compareValues(value(a[0], a[1], order), value(b[0], b[1], order));
        if (c !== 0) return c;
      }
      return 0;
    };
    rows.sort(cmp);
    if (desc.after) {
      const after = desc.after;
      rows = rows.filter(([id, data]) => {
        for (let i = 0; i < after.length; i += 1) {
          const c = compareValues(value(id, data, desc.orders[i]), after[i]);
          if (c !== 0) return c > 0;
        }
        return false;
      });
    }
    if (desc.limit != null) rows = rows.slice(0, desc.limit);
    this.counters.docsReturned += rows.length;
    for (const [id] of rows) if (id === INDEX_ID) this.counters.indexReads += 1;
    return { docs: rows.map(([id, data]) => ({ id, data: () => clone(data) })) };
  }

  runTransaction<T>(fn: (tx: never) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      type Staged = { ref: FakeRef; kind: 'set' | 'update' | 'delete'; data?: DocData };
      const staged: Staged[] = [];
      const tx = {
        get: async (ref: FakeRef) => {
          if (staged.length > 0) throw new Error('fake_tx_read_after_write');
          this.counters.txGets += 1;
          if (ref.id === INDEX_ID) this.counters.indexReads += 1;
          if (this.failTxGet.has(ref.id)) {
            throw Object.assign(new Error('14 UNAVAILABLE: injected'), { code: 14 });
          }
          return this.snapshot(ref.collection, ref.id);
        },
        set: (ref: FakeRef, data: DocData) => {
          staged.push({ ref, kind: 'set', data });
        },
        update: (ref: FakeRef, data: DocData) => {
          staged.push({ ref, kind: 'update', data });
        },
        delete: (ref: FakeRef) => {
          staged.push({ ref, kind: 'delete' });
        },
      };
      let result: T;
      try {
        result = await fn(tx as never);
        if (this.failNextCommit) {
          this.failNextCommit = false;
          throw Object.assign(new Error('4 DEADLINE_EXCEEDED: injected commit failure'), { code: 4 });
        }
        for (const write of staged) {
          if (write.kind === 'update' && !this.coll(write.ref.collection).has(write.ref.id)) {
            throw Object.assign(new Error('5 NOT_FOUND: no document to update'), { code: 5 });
          }
        }
      } catch (error) {
        this.counters.txFailed += 1;
        throw error;
      }
      for (const write of staged) {
        const map = this.coll(write.ref.collection);
        if (write.kind === 'delete') map.delete(write.ref.id);
        else if (write.kind === 'set') map.set(write.ref.id, clone(write.data!));
        else map.set(write.ref.id, { ...map.get(write.ref.id)!, ...clone(write.data!) });
        this.counters.writes += 1;
        if (write.ref.id === INDEX_ID) {
          this.counters.indexWrites += 1;
          this.maxIndexBytes = Math.max(this.maxIndexBytes, indexDocBytes(write.ref.collection, map.get(INDEX_ID)));
        }
      }
      this.counters.txCommitted += 1;
      return result;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

const asStore = (store: CountingFirestore) => store as unknown as FirestoreLike;
const asQueryStore = (store: CountingFirestore) => store as unknown as FirestoreQueryStoreLike;

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const COLLECTION = 'billingAckOutbox';
const MONTHLY = 'app.oracly.premium.monthly';
const T0 = 1_800_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: `sub:test-owner-${token.slice(-6)}`,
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

function seedJob(store: CountingFirestore, j: AckJob, ids?: string[]) {
  store.seed(COLLECTION, j.id, j as unknown as DocData);
  ids?.push(j.id);
}

function seedIndex(store: CountingFirestore, ids: string[]) {
  store.seed(COLLECTION, INDEX_ID, { ids: [...ids] });
}

const activePending = async (): Promise<BillingVerifyResult> => ({
  status: 'active',
  reason: 'subscription_active',
  acknowledgementPending: true,
});

function ackRecorder(onCall?: () => void) {
  const tokens: string[] = [];
  const acknowledge = async (request: BillingVerifyRequest): Promise<PlayAcknowledgeResult> => {
    tokens.push(request.purchaseToken);
    onCall?.();
    return { ok: true, permanent: false, already: false };
  };
  return { tokens, acknowledge };
}

type LogEntry = { level: string; msg: string; fields: Record<string, unknown> };
function captureLog() {
  const entries: LogEntry[] = [];
  const at = (level: string) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, msg, fields });
  };
  const log = {
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    debug: at('debug'),
    trace: at('trace'),
    fatal: at('fatal'),
    child: () => log,
  };
  return { entries, log: log as unknown as FastifyBaseLogger };
}

/** Builds a store: `history` done/closed jobs, 20 due pending, 10 future pending, 5 stalled. */
function scaleStore(history: number, queries: boolean) {
  const store = new CountingFirestore();
  store.queries = queries;
  const ids: string[] = [];
  for (let i = 0; i < history; i += 1) {
    const done = i % 2 === 0;
    seedJob(
      store,
      job(`hist-${i}`, {
        status: done ? 'done' : 'closed',
        lastReason: done ? 'acknowledged' : 'expired',
        recoverable: false,
        nextAttemptAtMs: T0 - DAY - i,
      }),
      ids,
    );
  }
  for (let i = 0; i < 20; i += 1) seedJob(store, job(`due-${i}`, { nextAttemptAtMs: T0 - i * 1000 }), ids);
  for (let i = 0; i < 10; i += 1) seedJob(store, job(`future-${i}`, { nextAttemptAtMs: T0 + HOUR + i }), ids);
  for (let i = 0; i < 5; i += 1) {
    seedJob(store, job(`stalled-${i}`, { status: 'closed', recoverable: true, lastReason: 'deadline' }), ids);
  }
  seedIndex(store, ids);
  return { store, totalIds: ids.length };
}

/** Outbox wrapper that throws for one job id on one method (before reaching the store). */
class FaultyOutbox implements PremiumAckOutbox {
  constructor(
    private readonly inner: FirestorePlayAckOutbox,
    private readonly faultId: string,
    private readonly method: 'claim' | 'close' | 'recordFailure' | 'markDone',
  ) {}

  private fault(method: string, id: string) {
    if (method === this.method && id === this.faultId) throw new Error(`injected_${method}_failure`);
  }

  enqueue(j: AckJob) {
    return this.inner.enqueue(j);
  }
  async claim(id: string, input: AckClaimInput): Promise<AckLease | null> {
    this.fault('claim', id);
    return this.inner.claim(id, input);
  }
  async markDone(id: string, lease: string) {
    this.fault('markDone', id);
    return this.inner.markDone(id, lease);
  }
  async close(id: string, reason: string, lease: string, options?: { recoverable?: boolean; lastFailure?: string }) {
    this.fault('close', id);
    return this.inner.close(id, reason, lease, options);
  }
  async recordFailure(id: string, reason: string, nextAttemptAtMs: number, lease: string) {
    this.fault('recordFailure', id);
    return this.inner.recordFailure(id, reason, nextAttemptAtMs, lease);
  }
  release(id: string, lease: string, lastFailure?: string) {
    return this.inner.release(id, lease, lastFailure);
  }
  listDue(nowMs: number) {
    return this.inner.listDue(nowMs);
  }
  listRecoverable() {
    return this.inner.listRecoverable();
  }
  get(id: string) {
    return this.inner.get(id);
  }
  listDuePage(dueAtMs: number, page: AckPageRequest) {
    return this.inner.listDuePage(dueAtMs, page);
  }
  listRecoverablePage(page: AckPageRequest) {
    return this.inner.listRecoverablePage(page);
  }
}

function measureLine(fields: Record<string, number | string>) {
  console.log(`G10CI_MEASURE ${Object.entries(fields).map(([k, v]) => `${k}=${v}`).join(' ')}`);
}

const declaredIndexes = (): IndexDef[] => {
  const raw = readFileSync(new URL('../../firestore.indexes.json', import.meta.url), 'utf8');
  return (JSON.parse(raw) as { indexes: IndexDef[] }).indexes;
};

// ---------------------------------------------------------------------------
// (1) Scale: reads independent of history (query) vs proportional (legacy-index)
// ---------------------------------------------------------------------------

describe('G10CI (1) scale: sweep reads vs history size', () => {
  const sizes = [100, 1_000, 10_000, 100_000];

  async function measure(history: number, queries: boolean) {
    const { store, totalIds } = scaleStore(history, queries);
    const outbox = queries ? new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' }) : new FirestorePlayAckOutbox(asStore(store));
    expect(outbox.listMode).toBe(queries ? 'query' : 'legacy-index');
    const { acknowledge, tokens } = ackRecorder();
    store.reset();
    const heapBefore = process.memoryUsage().heapUsed;
    const started = performance.now();
    const { tally, signals } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
    const sweepMs = performance.now() - started;
    const heapDelta = process.memoryUsage().heapUsed - heapBefore;
    const c = { ...store.counters };
    measureLine({
      mode: queries ? 'query' : 'legacy-index',
      history,
      queryGets: c.queryGets,
      docGetsOutsideTx: c.docGets,
      txGets: c.txGets,
      docsReturned: c.docsReturned,
      indexReads: c.indexReads,
      writes: c.writes,
      txCommitted: c.txCommitted,
      sweepMs: sweepMs.toFixed(1),
      heapDeltaBytes: heapDelta,
      processed: tally.done + tally.closed + tally.pending,
      indexDocBytesEstimate: store.maxIndexBytes,
      indexOverDocLimit: store.maxIndexBytes > DOC_LIMIT_BYTES ? 'yes' : 'no',
    });
    expect(tokens).toHaveLength(20);
    expect(tally).toEqual({ done: 20, closed: 0, pending: 0, attention: 0 });
    return { c, totalIds, signals };
  }

  it('query mode: identical listing/transaction counts for 100 / 1k / 10k / 100k history jobs', async () => {
    const results = [];
    for (const size of sizes) results.push(await measure(size, true));
    for (const { c, signals } of results) {
      expect(c).toEqual({
        txGets: 40,
        docGets: 0,
        queryGets: 1,
        docsReturned: 20,
        indexReads: 0,
        indexWrites: 0,
        writes: 40,
        txCommitted: 40,
        txFailed: 0,
      });
      expect(signals.legacyIndex).toBe(0);
      expect(signals.indexFallback).toBe(0);
    }
  }, 300_000);

  it('legacy-index mode (comparison): document reads grow with the history size', async () => {
    const results = [];
    for (const size of sizes) results.push(await measure(size, false));
    for (const { c, totalIds, signals } of results) {
      // one index read + one read per listed id; 40 transactional reads of the 20 due jobs
      expect(c.docGets).toBe(1 + totalIds);
      expect(c.indexReads).toBe(1);
      expect(c.queryGets).toBe(0);
      expect(c.txGets).toBe(40);
      expect(signals.legacyIndex).toBe(1);
    }
    expect(results[3].c.docGets - results[0].c.docGets).toBe(100_000 - 100);
  }, 300_000);
});

// ---------------------------------------------------------------------------
// (2) Legacy-shaped records; the index document never listed
// ---------------------------------------------------------------------------

describe('G10CI (2) legacy-shaped records and the index document', () => {
  it('records with only status + nextAttemptAtMs are listed; the index document never appears on any page', async () => {
    const store = new CountingFirestore();
    const dueA = ackJobId('android', 'legacy-a');
    const dueB = ackJobId('android', 'legacy-b');
    const stalled = ackJobId('android', 'legacy-s');
    store.seed(COLLECTION, dueA, { status: 'pending', nextAttemptAtMs: T0 - 2 });
    store.seed(COLLECTION, dueB, { status: 'pending', nextAttemptAtMs: T0 - 1 });
    store.seed(COLLECTION, stalled, { status: 'closed', recoverable: true });
    // Firestore type semantics: a string time never matches a numeric range.
    store.seed(COLLECTION, ackJobId('android', 'legacy-str'), { status: 'pending', nextAttemptAtMs: String(T0 - 5) });
    // An adversarial index document carrying matching fields is still never listed.
    store.seed(COLLECTION, INDEX_ID, { ids: [dueA, dueB, stalled, INDEX_ID], status: 'pending', nextAttemptAtMs: 0, recoverable: true });
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const ids: string[] = [];
    let after: AckCursor | undefined;
    for (let n = 0; n < 10; n += 1) {
      const page = await outbox.listDuePage(T0, { limit: 1, ...(after ? { after } : {}) });
      ids.push(...page.jobs.map((j) => j.id));
      if (!page.hasMore || !page.next) break;
      after = page.next;
    }
    expect(ids).toEqual([dueA, dueB]);
    const recoverable = await outbox.listRecoverablePage({ limit: 10 });
    expect(recoverable.jobs.map((j) => j.id)).toEqual([stalled]);
    expect((await outbox.listDue(T0)).map((j) => j.id)).toEqual([dueA, dueB]);
    expect((await outbox.listRecoverable()).map((j) => j.id)).toEqual([stalled]);
  });

  it('legacy-index / fallback listing of records without an `id` field: found, index skipped, and listed with their document id', async () => {
    const dueA = ackJobId('android', 'legacy-a');
    const dueB = ackJobId('android', 'legacy-b');
    const stalled = ackJobId('android', 'legacy-s');
    const legacy = new CountingFirestore();
    legacy.queries = false;
    legacy.seed(COLLECTION, dueA, { status: 'pending', nextAttemptAtMs: T0 - 2 });
    legacy.seed(COLLECTION, dueB, { status: 'pending', nextAttemptAtMs: T0 - 1 });
    legacy.seed(COLLECTION, stalled, { status: 'closed', recoverable: true });
    legacy.seed(COLLECTION, INDEX_ID, { ids: [dueA, dueB, stalled, INDEX_ID], status: 'pending', nextAttemptAtMs: 0, recoverable: true });
    const legacyOutbox = new FirestorePlayAckOutbox(asStore(legacy));
    const due = (await legacyOutbox.listDuePage(T0, { limit: 10 })).jobs;
    const recoverable = (await legacyOutbox.listRecoverablePage({ limit: 10 })).jobs;
    expect(due).toHaveLength(2);
    expect(recoverable).toHaveLength(1);
    expect([...due, ...recoverable].some((j) => j.id === INDEX_ID)).toBe(false);
    // the listed job must carry its document id (the query path takes it from doc.id)
    expect(due.map((j) => j.id)).toEqual([dueA, dueB]);
    expect(recoverable.map((j) => j.id)).toEqual([stalled]);
  });
});

// ---------------------------------------------------------------------------
// (3) 250 due jobs, 3 pages, order and cursor
// ---------------------------------------------------------------------------

function dueStore(count: number) {
  const store = new CountingFirestore();
  const ids: string[] = [];
  const jobs: AckJob[] = [];
  for (let i = 0; i < count; i += 1) {
    // 7 distinct times → ties broken by document id across page boundaries
    const j = job(`page-${i}`, { nextAttemptAtMs: T0 - (i % 7) * 1000 });
    jobs.push(j);
    seedJob(store, j, ids);
  }
  for (let i = 0; i < 50; i += 1) {
    seedJob(store, job(`old-${i}`, { status: 'done', lastReason: 'acknowledged', nextAttemptAtMs: T0 - DAY }), ids);
  }
  seedIndex(store, ids);
  const expected = [...jobs].sort((a, b) => a.nextAttemptAtMs - b.nextAttemptAtMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { store, jobs, expected };
}

describe('G10CI (3) paging: 250 due jobs in 3 pages', () => {
  it('pages follow (nextAttemptAtMs, id), no repeat, no gap; listDue returns the same order', async () => {
    const { store, expected } = dueStore(250);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const pages: AckPage[] = [];
    let after: AckCursor | undefined;
    for (let n = 0; n < 10; n += 1) {
      const page = await outbox.listDuePage(T0, { limit: PLAY_ACK_LIST_PAGE_SIZE, ...(after ? { after } : {}) });
      pages.push(page);
      if (!page.hasMore || !page.next) break;
      after = page.next;
    }
    expect(pages.map((p) => p.jobs.length)).toEqual([100, 100, 50]);
    expect(pages.map((p) => p.hasMore)).toEqual([true, true, false]);
    expect(pages.every((p) => p.source === 'query')).toBe(true);
    const ids = pages.flatMap((p) => p.jobs.map((j) => j.id));
    expect(new Set(ids).size).toBe(250);
    expect(ids).toEqual(expected.map((j) => j.id));
    expect((await outbox.listDue(T0)).map((j) => j.id)).toEqual(expected.map((j) => j.id));
  });

  it('a sweep acknowledges all 250 in listing order with 3 queries', async () => {
    const { store, expected } = dueStore(250);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const { tokens, acknowledge } = ackRecorder();
    store.reset();
    const { tally, signals } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
    expect(tally.done).toBe(250);
    expect(signals.deferred).toBe(0);
    expect(store.counters.queryGets).toBe(3);
    expect(tokens).toEqual(expected.map((j) => j.purchaseToken));
    // each query after the first starts after the previous page's last job
    expect(store.queryLog[0].after).toBeUndefined();
    expect(store.queryLog[1].after).toEqual([expected[99].nextAttemptAtMs, expected[99].id]);
    expect(store.queryLog[2].after).toEqual([expected[199].nextAttemptAtMs, expected[199].id]);
    expect(store.queryLog.every((q) => q.limit === PLAY_ACK_LIST_PAGE_SIZE + 1)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// (4) Budget and deferred
// ---------------------------------------------------------------------------

describe('G10CI (4) time budget and deferred', () => {
  async function budgeted(count: number, budgetMs: number) {
    const { store } = dueStore(count);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    let now = 0;
    const { tokens, acknowledge } = ackRecorder(() => {
      now += 1;
    });
    store.reset();
    const run = await runPremiumAckSweepDetailed({
      outbox,
      nowMs: T0,
      reverify: activePending,
      acknowledge,
      budgetMs,
      clock: () => now,
    });
    return { ...run, tokens, store };
  }

  it('budget spent inside a page with a next page: deferred = remaining + 1', async () => {
    const { tally, signals, store } = await budgeted(250, 50);
    expect(tally.done).toBe(50);
    expect(signals.deferred).toBe(100 - 50 + 1);
    expect(store.counters.queryGets).toBe(1);
  });

  it('budget spent inside the last page: deferred = remaining (no +1)', async () => {
    const { tally, signals } = await budgeted(80, 50);
    expect(tally.done).toBe(50);
    expect(signals.deferred).toBe(30);
  });

  it('budget spent exactly at a page end: the next page is not read, deferred = 1', async () => {
    const { tally, signals, store } = await budgeted(250, 100);
    expect(tally.done).toBe(100);
    expect(signals.deferred).toBe(1);
    expect(store.counters.queryGets).toBe(1);
  });

  it('budgetMs 0: the first page is read, nothing is claimed, deferred = page + 1', async () => {
    const { tally, signals, store, tokens } = await budgeted(250, 0);
    expect(store.counters.queryGets).toBe(1);
    expect(store.counters.txCommitted).toBe(0);
    expect(store.counters.txGets).toBe(0);
    expect(tokens).toHaveLength(0);
    expect(tally).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(signals.deferred).toBe(PLAY_ACK_LIST_PAGE_SIZE + 1);
  });
});

// ---------------------------------------------------------------------------
// (5) FAILED_PRECONDITION fallback
// ---------------------------------------------------------------------------

describe('G10CI (5) missing composite index (FAILED_PRECONDITION)', () => {
  function storeWith(indexes: IndexDef[]) {
    const { store, totalIds } = scaleStore(300, true);
    store.indexes = indexes;
    return { store, totalIds };
  }

  it('the declared firestore.indexes.json index serves the due query (no fallback)', async () => {
    const { store } = storeWith(declaredIndexes());
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const page = await outbox.listDuePage(T0, { limit: PLAY_ACK_LIST_PAGE_SIZE });
    expect(page.source).toBe('query');
    expect(page.fallback).toBeUndefined();
    expect(page.jobs).toHaveLength(20);
  });

  // D-216 C1 — expectation changed (tightened): FAILED_PRECONDITION is no
  // longer served from the legacy `index` document. The listing fails closed
  // (PremiumAckIndexMissing), the sweep processes nothing, every job stays
  // pending, and the same ERROR signal / log is raised.
  it('no composite index (D-216 C1): no legacy fallback, nothing processed, jobs stay pending, one ERROR (no token, no identity)', async () => {
    const { store } = storeWith([]);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    store.reset();
    await expect(outbox.listDuePage(T0, { limit: PLAY_ACK_LIST_PAGE_SIZE })).rejects.toBeInstanceOf(PremiumAckIndexMissing);
    expect(store.counters.indexReads).toBe(0);
    const { tokens: directTokens, acknowledge: directAck } = ackRecorder();
    const direct = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge: directAck });
    expect(directTokens).toHaveLength(0);
    expect(direct.tally).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    expect(direct.signals.indexFallback).toBe(1);
    expect(direct.signals.deferred).toBe(1);
    expect(direct.signals.legacyIndex).toBe(0);
    expect(store.counters.indexReads).toBe(0);
    expect(store.counters.txCommitted).toBe(0);
    for (let i = 0; i < 20; i += 1) expect(store.raw(COLLECTION, ackJobId('android', `due-${i}`))?.status).toBe('pending');

    // timer path (no HTTP): one premium_ack_index_fallback ERROR + an ERROR sweep log
    const { store: store2 } = storeWith([]);
    const outbox2 = new FirestorePlayAckOutbox(asStore(store2), COLLECTION, { mode: 'query' });
    const { entries, log } = captureLog();
    const { tokens, acknowledge } = ackRecorder();
    await runPremiumAckTimerSweep(log, { outbox: outbox2, reverify: activePending, acknowledge }, T0);
    expect(tokens).toHaveLength(0);
    const fallback = entries.filter((e) => e.msg === 'premium_ack_index_fallback');
    expect(fallback).toHaveLength(1);
    expect(fallback[0].level).toBe('error');
    expect(fallback[0].fields).toMatchObject({ severity: 'ERROR', errorCode: 'index_missing', ackIndexFallback: 1, ackDone: 0 });
    const sweep = entries.filter((e) => e.msg === 'premium_ack_sweep');
    expect(sweep).toHaveLength(1);
    expect(sweep[0].level).toBe('error');
    expect(sweep[0].fields).toMatchObject({ severity: 'ERROR', ackIndexFallback: 1 });
    const text = JSON.stringify(entries);
    expect(text).not.toMatch(/due-\d|hist-\d|sub:test-owner|purchaseToken|identityKey/);
    for (let i = 0; i < 20; i += 1) expect(text).not.toContain(ackJobId('android', `due-${i}`));
  });

  // D-216 C1 — expectation changed (tightened): no legacy fallback; the
  // stalled jobs stay stalled and the ERROR signal is raised.
  it('recover-all on FAILED_PRECONDITION (D-216 C1): no legacy fallback, nothing recovered, ERROR signal', async () => {
    const { store } = scaleStore(100, true);
    store.failQuery = (desc) =>
      desc.filters.some((f) => f.field === 'recoverable')
        ? Object.assign(new Error('9 FAILED_PRECONDITION: injected'), { code: 9 })
        : null;
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    store.reset();
    const { tokens, acknowledge } = ackRecorder();
    const { tally, signals } = await runPremiumAckRecoveryDetailed({
      outbox,
      nowMs: T0,
      reverify: activePending,
      acknowledge,
    });
    expect(tally).toEqual({ done: 0, terminal: 0, stalled: 0, skipped: 0 });
    expect(tokens).toHaveLength(0);
    expect(signals.indexFallback).toBe(1);
    expect(store.counters.indexReads).toBe(0);
    for (let i = 0; i < 5; i += 1) {
      expect(store.raw(COLLECTION, ackJobId('android', `stalled-${i}`))).toMatchObject({ status: 'closed', recoverable: true });
    }
  });

  it('any other error code (14 UNAVAILABLE) is not a fallback: the sweep fails and the jobs stay pending', async () => {
    const { store } = scaleStore(100, true);
    store.failQuery = () => Object.assign(new Error('14 UNAVAILABLE: injected'), { code: 14 });
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const { tokens, acknowledge } = ackRecorder();
    await expect(runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge })).rejects.toMatchObject({ code: 14 });
    expect(tokens).toHaveLength(0);
    expect(store.counters.indexReads).toBe(0);
    expect(store.raw(COLLECTION, ackJobId('android', 'due-0'))?.status).toBe('pending');
    const { entries, log } = captureLog();
    await runPremiumAckTimerSweep(log, { outbox, reverify: activePending, acknowledge }, T0);
    expect(entries.map((e) => e.msg)).toEqual(['premium_ack_sweep_failed']);
    expect(entries.some((e) => e.msg === 'premium_ack_index_fallback')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// (6) Per-job isolation; lease and fence kept
// ---------------------------------------------------------------------------

describe('G10CI (6) per-job error isolation', () => {
  function threeJobs() {
    const store = new CountingFirestore();
    const ids: string[] = [];
    const tokens = ['iso-a', 'iso-b', 'iso-c'];
    tokens.forEach((t, i) => seedJob(store, job(t, { nextAttemptAtMs: T0 - 10 + i }), ids));
    seedIndex(store, ids);
    return { store, ids, tokens };
  }

  for (const method of ['claim', 'close', 'recordFailure', 'markDone'] as const) {
    it(`${method} throws for the first job: failedJobs 1, the next jobs are processed, lease and fence kept`, async () => {
      const { store, ids, tokens } = threeJobs();
      const inner = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
      const outbox = new FaultyOutbox(inner, ids[0], method);
      // close needs a terminal reverify, recordFailure a transient one, for the faulted job only
      const reverify = async (j: AckJob): Promise<BillingVerifyResult> => {
        if (j.id === ids[0] && method === 'close') return { status: 'expired', reason: 'expired' };
        if (j.id === ids[0] && method === 'recordFailure') return { status: 'error', reason: 'provider_unavailable' };
        return activePending();
      };
      const { tokens: acked, acknowledge } = ackRecorder();
      const { tally, signals } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify, acknowledge });
      expect(signals.failedJobs).toBe(1);
      expect(tally.done).toBe(2);
      expect(acked.filter((t) => t !== tokens[0])).toEqual([tokens[1], tokens[2]]);
      const faulted = store.raw(COLLECTION, ids[0])!;
      expect(faulted.status).toBe('pending');
      if (method === 'claim') {
        expect(faulted.leaseOwner).toBeUndefined();
        return;
      }
      // the lease taken before the throw is kept until it expires
      const stale = faulted.leaseOwner as string;
      expect(stale).toEqual(expect.any(String));
      expect(faulted.leaseUntilMs).toBe(T0 + PLAY_ACK_LEASE_MS);
      const again = await runPremiumAckSweepDetailed({ outbox: inner, nowMs: T0 + 1, reverify: activePending, acknowledge });
      expect(again.tally.done).toBe(0);
      // after expiry a new worker takes it over; the stale lease is fenced
      const later = await runPremiumAckSweepDetailed({ outbox: inner, nowMs: T0 + PLAY_ACK_LEASE_MS, reverify: activePending, acknowledge });
      expect(later.tally.done).toBe(1);
      expect(store.raw(COLLECTION, ids[0])?.status).toBe('done');
      expect(await inner.markDone(ids[0], stale)).toBe(false);
      expect(await inner.recordFailure(ids[0], 'x', T0 + DAY, stale)).toBe(false);
    });
  }
});

// ---------------------------------------------------------------------------
// (7) Recover-all paged and budgeted; {jobId} path unchanged
// ---------------------------------------------------------------------------

describe('G10CI (7) recovery without a job id: paged and budgeted', () => {
  function stalledStore(count: number) {
    const store = new CountingFirestore();
    const ids: string[] = [];
    for (let i = 0; i < count; i += 1) {
      seedJob(store, job(`rec-${i}`, { status: 'closed', recoverable: true, lastReason: 'deadline' }), ids);
    }
    for (let i = 0; i < 40; i += 1) {
      seedJob(store, job(`rec-hist-${i}`, { status: 'closed', recoverable: false, lastReason: 'expired' }), ids);
    }
    seedIndex(store, ids);
    return { store, ids };
  }

  it('250 stalled jobs: 3 pages, all recovered once', async () => {
    const { store } = stalledStore(250);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const { tokens, acknowledge } = ackRecorder();
    store.reset();
    const { tally, signals } = await runPremiumAckRecoveryDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
    expect(tally).toEqual({ done: 250, terminal: 0, stalled: 0, skipped: 0 });
    expect(new Set(tokens).size).toBe(250);
    expect(store.counters.queryGets).toBe(3);
    expect(signals.deferred).toBe(0);
  });

  it('budget: deferred = remaining + 1 with a next page; budgetMs 0 reads the first page only', async () => {
    const { store } = stalledStore(250);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    let now = 0;
    const { acknowledge } = ackRecorder(() => {
      now += 1;
    });
    const run = await runPremiumAckRecoveryDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge, budgetMs: 30, clock: () => now });
    expect(run.tally.done).toBe(30);
    expect(run.signals.deferred).toBe(100 - 30 + 1);
    const fresh = stalledStore(250);
    const outbox0 = new FirestorePlayAckOutbox(asStore(fresh.store), COLLECTION, { mode: 'query' });
    fresh.store.reset();
    const zero = await runPremiumAckRecoveryDetailed({ outbox: outbox0, nowMs: T0, reverify: activePending, acknowledge, budgetMs: 0, clock: () => 0 });
    expect(fresh.store.counters.queryGets).toBe(1);
    expect(fresh.store.counters.txCommitted).toBe(0);
    expect(zero.tally).toEqual({ done: 0, terminal: 0, stalled: 0, skipped: 0 });
    expect(zero.signals.deferred).toBe(PLAY_ACK_LIST_PAGE_SIZE + 1);
  });

  it('{ ids: [jobId] } recovers exactly that job without any listing', async () => {
    const { store, ids } = stalledStore(10);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const { tokens, acknowledge } = ackRecorder();
    store.reset();
    const { tally } = await runPremiumAckRecoveryDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge, ids: [ids[3]] });
    expect(tally).toEqual({ done: 1, terminal: 0, stalled: 0, skipped: 0 });
    expect(tokens).toEqual(['rec-3']);
    expect(store.counters.queryGets).toBe(0);
    expect(store.counters.indexReads).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// (8) enqueue / claimWithPlayAck and the index document
// ---------------------------------------------------------------------------

describe('G10CI (8) index document reads on enqueue and claimWithPlayAck', () => {
  const states: Array<[string, Partial<AckJob> | null, boolean]> = [
    ['pending', { status: 'pending' }, false],
    ['done', { status: 'done', lastReason: 'acknowledged' }, false],
    ['closed', { status: 'closed', recoverable: true, lastReason: 'deadline' }, true],
    ['new', null, true],
  ];

  // D-216 C2 — expectation changed: on a store WITH queries (the production
  // client shape) neither writer reads or writes the shared `index` document
  // any more; the job itself is still written exactly as before.
  for (const [name, existing, writesJob] of states) {
    it(`enqueue on a ${name} job (D-216 C2): index never read or written; job ${writesJob ? 'written' : 'not touched'}`, async () => {
      const store = new CountingFirestore();
      const other = ackJobId('android', 'other');
      const j = job(`enq-${name}`);
      if (existing) seedJob(store, { ...j, ...existing });
      const seeded = existing ? [other, j.id] : [other];
      seedIndex(store, seeded);
      const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
      store.reset();
      const result = await outbox.enqueue(j);
      expect(result).toBe(writesJob ? 'enqueued' : 'duplicate');
      expect(store.counters.indexReads).toBe(0);
      expect(store.counters.indexWrites).toBe(0);
      expect(store.raw(COLLECTION, INDEX_ID)!.ids).toEqual(seeded);
      if (writesJob) expect(store.raw(COLLECTION, j.id)?.status).toBe('pending');
    });

    it(`claimWithPlayAck on a ${name} job (D-216 C2): index never read or written; job ${writesJob ? 'written' : 'not touched'}`, async () => {
      const store = new CountingFirestore();
      const repo = new FirestoreEntitlementRepository(asStore(store), 'g10ci-entitlements');
      const j = job(`claim-${name}`);
      if (existing) seedJob(store, { ...j, ...existing });
      const seeded = existing ? [j.id] : [];
      seedIndex(store, seeded);
      store.reset();
      // D-216 (P-8) — the job owner must be the claiming identity (fixture aligned).
      const outcome = await repo.claimWithPlayAck(
        purchaseBindingKey('android', j.purchaseToken),
        j.identityKey!,
        { platform: 'android', productId: MONTHLY },
        { ...j, status: 'pending' },
      );
      expect(outcome).toBe('claimed');
      expect(store.counters.indexReads).toBe(0);
      expect(store.counters.indexWrites).toBe(0);
      expect(store.raw(COLLECTION, INDEX_ID)!.ids).toEqual(seeded);
      if (writesJob) expect(store.raw(COLLECTION, j.id)?.status).toBe('pending');
    });
  }

  it('a failed transaction writes neither the entitlement, the job nor the index', async () => {
    const store = new CountingFirestore();
    const repo = new FirestoreEntitlementRepository(asStore(store), 'g10ci-entitlements');
    const j = job('claim-fail');
    seedIndex(store, []);
    store.failNextCommit = true;
    const key = purchaseBindingKey('android', j.purchaseToken);
    expect(await repo.claimWithPlayAck(key, j.identityKey!, { platform: 'android', productId: MONTHLY }, { ...j, status: 'pending' })).toBe('error');
    expect(store.coll('g10ci-entitlements').size).toBe(0);
    expect(store.raw(COLLECTION, j.id)).toBeUndefined();
    expect(store.raw(COLLECTION, INDEX_ID)!.ids).toEqual([]);
    expect(store.counters.txFailed).toBe(1);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    store.failNextCommit = true;
    await expect(outbox.enqueue(j)).rejects.toMatchObject({ code: 4 });
    expect(store.raw(COLLECTION, j.id)).toBeUndefined();
    expect(store.raw(COLLECTION, INDEX_ID)!.ids).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// (9) legacy-index mode signal and warning
// ---------------------------------------------------------------------------

describe('G10CI (9) legacy-index mode', () => {
  it('a store without queries lists through the index document: one WARNING, legacyIndex signal per listing', async () => {
    const { store } = scaleStore(50, false);
    const { entries, log } = captureLog();
    const outbox = FirestorePlayAckOutbox.withQueries(asQueryStore(store), COLLECTION, log);
    expect(outbox.listMode).toBe('legacy-index');
    const { acknowledge } = ackRecorder();
    const first = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
    const second = await runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
    expect(first.tally.done).toBe(20);
    expect(first.signals).toMatchObject({ legacyIndex: 1, indexFallback: 0 });
    expect(second.signals).toMatchObject({ legacyIndex: 1, indexFallback: 0 });
    const warnings = entries.filter((e) => e.msg === 'premium_ack_outbox_legacy_index');
    expect(warnings).toHaveLength(1);
    expect(warnings[0].level).toBe('warn');
    expect(warnings[0].fields).toMatchObject({ severity: 'WARNING', errorCode: 'store_without_queries' });
    expect(() => new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' })).toThrow('ack_outbox_query_unavailable');
  });
});

// ---------------------------------------------------------------------------
// (10) concurrent workers, (11) restart, (12) stalled recovery, (13) blocking job
// ---------------------------------------------------------------------------

describe('G10CI (10)-(13) workers, restart, recovery, a permanently failing job', () => {
  it('(10) two sweeps see the same page: one claim and one ack per job (serial fake transactions)', async () => {
    const store = new CountingFirestore();
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) seedJob(store, job(`conc-${i}`, { nextAttemptAtMs: T0 - i }), ids);
    seedIndex(store, ids);
    const seen: string[][] = [[], []];
    const workers = [0, 1].map((w) => {
      const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
      const listDuePage = outbox.listDuePage.bind(outbox);
      outbox.listDuePage = async (dueAtMs: number, page: AckPageRequest) => {
        const result = await listDuePage(dueAtMs, page);
        seen[w].push(...result.jobs.map((j) => j.id));
        return result;
      };
      return outbox;
    });
    const { tokens, acknowledge } = ackRecorder();
    const tallies = await Promise.all(workers.map((outbox) => runPremiumAckSweepDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge })));
    expect(seen[0].sort()).toEqual([...ids].sort());
    expect(seen[1].sort()).toEqual([...ids].sort());
    expect(tallies[0].tally.done + tallies[1].tally.done).toBe(5);
    expect(tokens.sort()).toEqual(['conc-0', 'conc-1', 'conc-2', 'conc-3', 'conc-4']);
    for (const id of ids) expect(store.raw(COLLECTION, id)).toMatchObject({ status: 'done', attempts: 0 });
  });

  it('(11) restart: a new outbox instance on the same store finds and finishes the jobs', async () => {
    const store = new CountingFirestore();
    const first = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    for (let i = 0; i < 3; i += 1) expect(await first.enqueue(job(`restart-${i}`, { nextAttemptAtMs: T0 - i }))).toBe('enqueued');
    const second = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const { tokens, acknowledge } = ackRecorder();
    const { tally } = await runPremiumAckSweepDetailed({ outbox: second, nowMs: T0, reverify: activePending, acknowledge });
    expect(tally.done).toBe(3);
    expect(tokens.sort()).toEqual(['restart-0', 'restart-1', 'restart-2']);
  });

  it('(12) a stalled job is listed by the paged recovery and finished', async () => {
    const { store } = scaleStore(200, true);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const { tokens, acknowledge } = ackRecorder();
    const { tally } = await runPremiumAckRecoveryDetailed({ outbox, nowMs: T0, reverify: activePending, acknowledge });
    expect(tally).toEqual({ done: 5, terminal: 0, stalled: 0, skipped: 0 });
    expect(tokens.sort()).toEqual(['stalled-0', 'stalled-1', 'stalled-2', 'stalled-3', 'stalled-4']);
    for (let i = 0; i < 5; i += 1) {
      expect(store.raw(COLLECTION, ackJobId('android', `stalled-${i}`))).toMatchObject({ status: 'done', recoverable: false });
    }
  });

  it('(13) a job whose reads always fail is first in order and never blocks the others', async () => {
    const store = new CountingFirestore();
    const ids: string[] = [];
    const blocker = job('blocker', { nextAttemptAtMs: T0 - DAY });
    seedJob(store, blocker, ids);
    for (let i = 0; i < 4; i += 1) seedJob(store, job(`after-${i}`, { nextAttemptAtMs: T0 - i }), ids);
    seedIndex(store, ids);
    store.failTxGet.add(blocker.id);
    const outbox = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const page = await outbox.listDuePage(T0, { limit: 10 });
    expect(page.jobs[0].id).toBe(blocker.id);
    const { tokens, acknowledge } = ackRecorder();
    for (let round = 0; round < 2; round += 1) {
      const { tally, signals } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + round, reverify: activePending, acknowledge });
      expect(signals.failedJobs).toBe(1);
      expect(tally.done).toBe(round === 0 ? 4 : 0);
    }
    expect(tokens.sort()).toEqual(['after-0', 'after-1', 'after-2', 'after-3']);
    expect(store.raw(COLLECTION, blocker.id)?.status).toBe('pending');
  });
});

// ---------------------------------------------------------------------------
// (14) sweep route: a failed job keeps the redelivery contract (503)
// ---------------------------------------------------------------------------

describe('G10CI (14) sweep route: failedJobs → 503 deferred', () => {
  const SWEEP_PATH = '/v1/billing/premium-ack/sweep';

  async function routeWith(faultMethod: 'claim' | 'markDone' | null) {
    const store = new CountingFirestore();
    const ids: string[] = [];
    const wall = Date.now();
    const tokens = ['route-a', 'route-b', 'route-c'];
    // due at the route's real clock; budget far from its end
    tokens.forEach((t, i) => seedJob(store, job(t, { createdAtMs: wall, nextAttemptAtMs: wall - 10_000 + i }), ids));
    seedIndex(store, ids);
    const inner = new FirestorePlayAckOutbox(asStore(store), COLLECTION, { mode: 'query' });
    const outbox = faultMethod ? new FaultyOutbox(inner, ids[0], faultMethod) : inner;
    const lines: string[] = [];
    const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
    const { tokens: acked, acknowledge } = ackRecorder();
    await registerPremiumAckSweepRoute(app, {} as AppConfig, { outbox, reverify: activePending, acknowledge }, async () => true);
    await app.ready();
    const response = await app.inject({ method: 'POST', url: SWEEP_PATH, payload: {} });
    await app.close();
    const logs = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
    return { response, logs, lines, acked, store, ids, tokens };
  }

  for (const method of ['claim', 'markDone'] as const) {
    it(`${method} throws for one job: 503, status deferred, failedJobs 1; the other jobs are done; no token or identity logged`, async () => {
      const { response, logs, lines, acked, store, ids, tokens } = await routeWith(method);
      expect(response.statusCode).toBe(503);
      const body = response.json() as Record<string, unknown>;
      expect(body).toMatchObject({ status: 'deferred', done: 2, failedJobs: 1 });
      expect(body.deferred).toBeUndefined();
      expect(acked.filter((t) => t !== tokens[0])).toEqual([tokens[1], tokens[2]]);
      expect(store.raw(COLLECTION, ids[1])?.status).toBe('done');
      expect(store.raw(COLLECTION, ids[2])?.status).toBe('done');
      expect(store.raw(COLLECTION, ids[0])?.status).toBe('pending');
      const sweepLog = logs.find((l) => l.operation === 'premium_ack_sweep' && l.msg === 'premium_ack_sweep');
      expect(sweepLog).toMatchObject({ severity: 'ERROR', status: 503, ackFailedJobs: 1, ackDone: 2 });
      const text = lines.join('\n');
      for (const t of tokens) expect(text).not.toContain(t);
      for (const id of ids) expect(text).not.toContain(id);
      expect(text).not.toMatch(/sub:test-owner|purchaseToken|identityKey|injected_/);
    });
  }

  it('no failure: 200, status ok, no failedJobs field', async () => {
    const { response, acked, logs } = await routeWith(null);
    expect(response.statusCode).toBe(200);
    const body = response.json() as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'ok', done: 3 });
    expect(body.failedJobs).toBeUndefined();
    expect(acked).toHaveLength(3);
    const sweepLog = logs.find((l) => l.operation === 'premium_ack_sweep' && l.msg === 'premium_ack_sweep');
    expect(sweepLog).toMatchObject({ status: 200 });
    expect(sweepLog?.ackFailedJobs).toBeUndefined();
  });
});
