/**
 * D-217 (P-3) — Premium acknowledge operator visibility + targeted fixes.
 *  (1) `premium_ack_health` after an authorized sweep run: counts and fixed
 *      codes only; ERROR at threshold, INFO otherwise; read only.
 *  (2) locked environment (production / staging): `mode: 'query'` — a store
 *      without queries fails closed at construction.
 *  (3) recover-all on a missing composite index → 503 (sweep contract).
 *  Regressions: P-1 (open / recoverable jobs are never deleted or given a
 *  TTL field) and P2-A (ip: / tok: → no ack job, no owner hash).
 *
 * Fake store and in-process Fastify only. PROVES local behaviour; DOES NOT
 * PROVE real Firestore indexes, Cloud Logging alert policies or production.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyBaseLogger } from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { FieldPath } from '@google-cloud/firestore';
import {
  FirestoreEntitlementRepository,
  PREMIUM_ACK_OWNER_HASH_READER,
} from '../src/billing/entitlement-repository.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import {
  FailClosedPremiumAckOutbox,
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  PLAY_ACK_HEALTH_BUDGET_MS,
  PLAY_ACK_LONG_UNRESOLVED_MS,
  PLAY_ACK_REVIEW_DUE_MS,
  PLAY_ACK_ROUTE_LIMIT_MS,
  PLAY_ACK_CALL_TIMEOUT_MS,
  PLAY_ACK_SWEEP_BUDGET_MS,
  PREMIUM_ACK_HEALTH_ERROR_AT,
  PREMIUM_ACK_OUTBOX_UNAVAILABLE,
  ackJobId,
  createPremiumAckOutbox,
  premiumAckHealthCodes,
  premiumAckHealthSeverity,
  premiumAckQueryModeRequired,
  premiumPlayAckWrite,
  runPremiumAckSweepDetailed,
  settlePremiumPlayAckDetailed,
  summarizePremiumAckHealth,
} from '../src/billing/premium-play-ack.js';
import type { AckPage, PremiumAckOutbox } from '../src/billing/premium-play-ack.js';
import {
  PREMIUM_ACK_HEALTH_UNAVAILABLE,
  registerPremiumAckSweepRoute,
  reportPremiumAckHealth,
} from '../src/routes/premium-ack-sweep.js';
import type { AppConfig } from '../src/config.js';
import type { BillingVerifyResult, PlayAcknowledgeResult, StoreVerifier } from '../src/billing/types.js';
import { billingResult } from '../src/billing/types.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import type { PremiumAckTaskScheduler } from '../src/billing/premium-ack-wake.js';
import { InMemoryEntitlementRepository } from '../src/billing/entitlement-repository.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { signHs256, testConfig } from './helpers-core.js';

/**
 * D-217 — test seam for the verify-route settle only: while `force` is set,
 * the REAL settle runs with the Faz 1 gate open (`ownerHashWrites: true`)
 * for an `ip:` ack owner, so it returns its real `owner_ineligible`
 * outcome. Off (default): the real settle, unchanged. Production code is
 * not changed by this seam.
 */
const settleSeam = vi.hoisted(() => ({ force: false }));
vi.mock('../src/billing/premium-play-ack.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/billing/premium-play-ack.js')>();
  return {
    ...actual,
    settlePremiumPlayAckDetailed: (input: Parameters<typeof actual.settlePremiumPlayAckDetailed>[0]) => (settleSeam.force
      ? actual.settlePremiumPlayAckDetailed({ ...input, identityKey: 'ip:203.0.113.9', ownerHashWrites: true })
      : actual.settlePremiumPlayAckDetailed(input)),
  };
});

type Doc = Record<string, unknown>;
type Filter = { field: string; op: '==' | '<='; value: unknown };

const OUTBOX = 'billingAckOutbox';
const MONTHLY = 'app.oracly.premium.monthly';
const SUB_A = 'sub:0123456789abcdef01234567';
const DAY = 24 * 60 * 60 * 1000;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');
const HASH_A = sha(SUB_A);

function clone(data: Doc): Doc {
  return JSON.parse(JSON.stringify(data)) as Doc;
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

class Ref {
  constructor(readonly store: Store, readonly collection: string, readonly id: string) {}
  get path() {
    return `${this.collection}/${this.id}`;
  }
  async get() {
    this.store.reads += 1;
    return this.store.snap(this.path, this.id);
  }
}

class Query {
  constructor(
    private readonly store: Store,
    private readonly collection: string,
    private readonly filters: Filter[] = [],
    private readonly orders: string[] = [],
    private readonly after?: unknown[],
    private readonly max?: number,
  ) {}
  doc(id: string) {
    return new Ref(this.store, this.collection, id);
  }
  where(field: unknown, op: '==' | '<=', value: unknown) {
    return new Query(this.store, this.collection, [...this.filters, { field: fieldName(field), op, value }], this.orders, this.after, this.max);
  }
  orderBy(field: unknown) {
    return new Query(this.store, this.collection, this.filters, [...this.orders, fieldName(field)], this.after, this.max);
  }
  startAfter(...values: unknown[]) {
    return new Query(this.store, this.collection, this.filters, this.orders, values, this.max);
  }
  limit(n: number) {
    return new Query(this.store, this.collection, this.filters, this.orders, this.after, n);
  }
  async get() {
    this.store.queries += 1;
    if (this.store.missingIndex) throw Object.assign(new Error('9 FAILED_PRECONDITION: The query requires an index.'), { code: 9 });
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
    return { docs: rows.map(([id, data]) => ({ id, ref: new Ref(this.store, this.collection, id), data: () => clone(data) })) };
  }
}

class Store {
  readonly docs = new Map<string, Doc>();
  /** false: collections without `where` (store double without queries). */
  offersQueries = true;
  missingIndex = false;
  reads = 0;
  queries = 0;
  transactions = 0;
  writes = 0;
  private chain: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    const query = new Query(this, name);
    if (this.offersQueries) return query;
    return { doc: (id: string) => query.doc(id) };
  }

  rows(collection: string): Array<[string, Doc]> {
    const out: Array<[string, Doc]> = [];
    for (const [path, data] of this.docs) {
      const slash = path.indexOf('/');
      if (path.slice(0, slash) === collection) out.push([path.slice(slash + 1), data]);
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

  raw(collection: string, id: string) {
    const data = this.docs.get(`${collection}/${id}`);
    return data ? clone(data) : undefined;
  }

  snapshot(): string {
    return JSON.stringify([...this.docs.entries()].sort((a, b) => cmp(a[0], b[0])));
  }

  runTransaction<T>(fn: (tx: never) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const run = async (): Promise<T> => {
      const staged: Array<{ path: string; kind: 'set' | 'update' | 'delete'; data?: Doc }> = [];
      const tx = {
        get: async (ref: Ref) => this.snap(ref.path, ref.id),
        set: (ref: Ref, data: Doc) => staged.push({ path: ref.path, kind: 'set', data }),
        update: (ref: Ref, data: Doc) => staged.push({ path: ref.path, kind: 'update', data }),
        delete: (ref: Ref) => staged.push({ path: ref.path, kind: 'delete' }),
      };
      const result = await fn(tx as never);
      for (const w of staged) {
        this.writes += 1;
        if (w.kind === 'delete') this.docs.delete(w.path);
        else if (w.kind === 'set') this.docs.set(w.path, { ...w.data! });
        else this.docs.set(w.path, { ...this.docs.get(w.path)!, ...w.data! });
      }
      return result;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

const asStore = (s: Store) => s as unknown as FirestoreLike;

function job(token: string, overrides: Doc = {}): Doc {
  return {
    id: ackJobId('android', token),
    identityKey: SUB_A,
    platform: 'android',
    productId: MONTHLY,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: Date.now(),
    nextAttemptAtMs: Date.now() + DAY,
    status: 'pending',
    lastReason: 'awaiting_ack',
    ...overrides,
  };
}

function seedJob(store: Store, token: string, overrides: Doc = {}): string {
  const doc = job(token, overrides);
  store.seed(OUTBOX, String(doc.id), doc);
  return String(doc.id);
}

function stalled(nowMs: number, overrides: Doc = {}): Doc {
  return {
    status: 'closed',
    recoverable: true,
    lastReason: 'deadline',
    lastFailure: 'transient',
    createdAtMs: nowMs - 3 * DAY,
    reviewRequiredAtMs: nowMs - 1000,
    reviewDueAtMs: nowMs - 1000 + PLAY_ACK_REVIEW_DUE_MS,
    ...overrides,
  };
}

function queryOutbox(store: Store): FirestorePlayAckOutbox {
  return new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
}

type LogEntry = { level: string; msg: string; fields: Record<string, unknown> };

function captureLog(): { log: FastifyBaseLogger; entries: LogEntry[] } {
  const entries: LogEntry[] = [];
  const at = (level: string) => (fields: Record<string, unknown>, msg: string) => {
    entries.push({ level, msg, fields: JSON.parse(JSON.stringify(fields)) as Record<string, unknown> });
  };
  const log = { info: at('info'), warn: at('warn'), error: at('error'), debug: at('debug'), trace: at('trace'), fatal: at('fatal'), child: () => log } as unknown as FastifyBaseLogger;
  return { log, entries };
}

const activePending = async (): Promise<BillingVerifyResult> => ({ status: 'active', reason: 'subscription_active', acknowledgementPending: true });

function ackRecorder() {
  const tokens: string[] = [];
  return {
    tokens,
    acknowledge: async (r: { purchaseToken: string }): Promise<PlayAcknowledgeResult> => {
      tokens.push(r.purchaseToken);
      return { ok: true, permanent: false, already: false };
    },
  };
}

function expectNoSecrets(text: string, tokens: string[], ids: string[]) {
  for (const t of tokens) expect(text).not.toContain(t);
  for (const id of ids) expect(text).not.toContain(id);
  expect(text).not.toContain(SUB_A);
  expect(text).not.toContain(HASH_A);
  expect(text).not.toMatch(/purchaseToken|identityKey|ownerHash"|"uid"|"jobId"/);
}

// ---------------------------------------------------------------------------
// (1) health contract: every category positive + negative, threshold → severity
// ---------------------------------------------------------------------------

describe('D-217 (1) premium_ack_health signal contract', () => {
  const NOW = Date.now();

  it('constants: thresholds are 1 for every category; 7 day long-unresolved; health budget fits the route limit', () => {
    expect(PREMIUM_ACK_HEALTH_ERROR_AT).toEqual({ budgetExhausted: 1, reviewOverdue: 1, indexMissing: 1, ownerIneligible: 1, longUnresolved: 1 });
    expect(PLAY_ACK_LONG_UNRESOLVED_MS).toBe(7 * DAY);
    expect(PLAY_ACK_HEALTH_BUDGET_MS).toBe(10_000);
    expect(PLAY_ACK_SWEEP_BUDGET_MS + 2 * PLAY_ACK_CALL_TIMEOUT_MS + PLAY_ACK_HEALTH_BUDGET_MS).toBeLessThan(PLAY_ACK_ROUTE_LIMIT_MS);
  });

  it('healthy (empty, or only fresh pending / terminal jobs): all zero, complete, INFO, no code', async () => {
    const store = new Store();
    expect(await summarizePremiumAckHealth(queryOutbox(store), NOW)).toEqual({
      budgetExhausted: 0, reviewOverdue: 0, indexMissing: 0, ownerIneligible: 0, longUnresolved: 0, openPending: 0, complete: true,
    });
    seedJob(store, 'h-fresh', { createdAtMs: NOW - DAY });
    seedJob(store, 'h-done', { status: 'done', recoverable: false, createdAtMs: NOW - 30 * DAY });
    seedJob(store, 'h-terminal', { status: 'closed', recoverable: false, createdAtMs: NOW - 30 * DAY });
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(health).toEqual({ budgetExhausted: 0, reviewOverdue: 0, indexMissing: 0, ownerIneligible: 0, longUnresolved: 0, openPending: 1, complete: true });
    expect(premiumAckHealthCodes(health)).toEqual([]);
    expect(premiumAckHealthSeverity(health)).toBe('INFO');
  });

  it('budgetExhausted: a stalled job (closed + recoverable) counts → ERROR budget_exhausted; a terminal close does not', async () => {
    const store = new Store();
    seedJob(store, 'b-stalled', stalled(NOW));
    seedJob(store, 'b-terminal', { status: 'closed', recoverable: false, lastReason: 'expired' });
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(health).toMatchObject({ budgetExhausted: 1, reviewOverdue: 0, longUnresolved: 0, ownerIneligible: 0, complete: true });
    expect(premiumAckHealthCodes(health)).toEqual(['budget_exhausted']);
    expect(premiumAckHealthSeverity(health)).toBe('ERROR');
  });

  it('reviewOverdue: passed target and legacy stall without a target count; a future target does not', async () => {
    const store = new Store();
    seedJob(store, 'r-future', stalled(NOW));
    const fresh = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(fresh.reviewOverdue).toBe(0);
    seedJob(store, 'r-passed', stalled(NOW, { reviewRequiredAtMs: NOW - 2 * DAY, reviewDueAtMs: NOW - DAY }));
    seedJob(store, 'r-legacy', stalled(NOW, { reviewRequiredAtMs: undefined, reviewDueAtMs: undefined }));
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(health).toMatchObject({ budgetExhausted: 3, reviewOverdue: 2 });
    expect(premiumAckHealthCodes(health)).toEqual(['budget_exhausted', 'review_overdue']);
  });

  it('indexMissing: FAILED_PRECONDITION on both listings counts (plus the sweep run), incomplete → ERROR; a healthy index counts 0', async () => {
    const store = new Store();
    seedJob(store, 'i-pending', { createdAtMs: NOW });
    const healthy = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(healthy.indexMissing).toBe(0);
    store.missingIndex = true;
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW, { priorIndexMissing: 1 });
    // D-219 D (D-218 current count): one missing index = 1 per listing kind (pending incl. the sweep run, stalled) → 2.
    expect(health).toMatchObject({ indexMissing: 2, complete: false, openPending: 0 });
    expect(premiumAckHealthCodes(health)).toEqual(['index_missing', 'health_incomplete']);
    expect(premiumAckHealthSeverity(health)).toBe('ERROR');
  });

  it('ownerIneligible: open jobs without a usable owner proof count; legacy identity and a deleted owner with its hash do not', async () => {
    const store = new Store();
    seedJob(store, 'o-legacy');
    seedJob(store, 'o-deleted', { identityKey: undefined, ownerHash: HASH_A, ownerDeleted: true });
    const ok = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(ok.ownerIneligible).toBe(0);
    seedJob(store, 'o-none', { identityKey: undefined });
    seedJob(store, 'o-bad-hash', { identityKey: undefined, ownerHash: 'not-a-hash' });
    seedJob(store, 'o-mismatch', stalled(NOW, { ownerHash: sha('sub:ffffffffffffffffffffffff') }));
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(health.ownerIneligible).toBe(3);
    expect(premiumAckHealthCodes(health)).toContain('owner_ineligible');
  });

  it('longUnresolved: open > 7 days since creation counts (pending and stalled); exactly 7 days and fresh do not', async () => {
    const store = new Store();
    seedJob(store, 'l-edge', { createdAtMs: NOW - PLAY_ACK_LONG_UNRESOLVED_MS });
    seedJob(store, 'l-fresh', { createdAtMs: NOW - DAY });
    const ok = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(ok.longUnresolved).toBe(0);
    seedJob(store, 'l-old', { createdAtMs: NOW - PLAY_ACK_LONG_UNRESOLVED_MS - 1 });
    seedJob(store, 'l-old-stalled', stalled(NOW, { createdAtMs: NOW - 8 * DAY }));
    seedJob(store, 'l-old-done', { status: 'done', createdAtMs: NOW - 30 * DAY });
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(health.longUnresolved).toBe(2);
    expect(premiumAckHealthCodes(health)).toContain('long_unresolved');
  });

  it('a scan cut by the page limit is incomplete → ERROR health_incomplete (cannot prove health)', async () => {
    const store = new Store();
    for (let i = 0; i < 101; i += 1) seedJob(store, `p-${i}`, { createdAtMs: NOW });
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW, { maxPages: 1 });
    expect(health.complete).toBe(false);
    expect(premiumAckHealthCodes(health)).toEqual(['health_incomplete']);
    const full = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(full).toMatchObject({ openPending: 101, complete: true });
  });

  it('memory outbox (development) is scanned through its whole lists', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const write = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'm-1', nowMs: NOW - 8 * DAY })!;
    await outbox.enqueue({ ...write });
    expect(await summarizePremiumAckHealth(outbox, NOW)).toMatchObject({ openPending: 1, longUnresolved: 1, complete: true });
  });

  it('read only: the scan never opens a transaction, writes, deletes, claims or acknowledges', async () => {
    const store = new Store();
    seedJob(store, 'w-pending', { createdAtMs: NOW - 9 * DAY, nextAttemptAtMs: NOW - DAY });
    seedJob(store, 'w-stalled', stalled(NOW, { reviewDueAtMs: NOW - DAY }));
    seedJob(store, 'w-owner', { identityKey: undefined });
    const before = store.snapshot();
    const health = await summarizePremiumAckHealth(queryOutbox(store), NOW);
    expect(premiumAckHealthSeverity(health)).toBe('ERROR');
    expect(store.transactions).toBe(0);
    expect(store.writes).toBe(0);
    expect(store.snapshot()).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// (1) health log line: levels, fixed shape, no secrets, failure / timeout
// ---------------------------------------------------------------------------

describe('D-217 (1) reportPremiumAckHealth log line', () => {
  it('INFO when healthy; ERROR with fixed codes at threshold; numbers only; no token / id / identity / hash', async () => {
    const store = new Store();
    const ok = captureLog();
    const infoLine = await reportPremiumAckHealth(ok.log, 'req-1', queryOutbox(store), 0);
    expect(ok.entries).toHaveLength(1);
    expect(ok.entries[0]).toMatchObject({ level: 'info', msg: 'premium_ack_health' });
    expect(infoLine).toMatchObject({ severity: 'INFO', healthComplete: true, ackBudgetExhausted: 0 });
    expect(infoLine.errorCode).toBeUndefined();

    const tokens = ['log-stalled', 'log-old', 'log-owner'];
    const ids = [
      seedJob(store, tokens[0], stalled(Date.now(), { reviewDueAtMs: Date.now() - 1 })),
      seedJob(store, tokens[1], { createdAtMs: Date.now() - 8 * DAY }),
      seedJob(store, tokens[2], { identityKey: undefined }),
    ];
    const bad = captureLog();
    const line = await reportPremiumAckHealth(bad.log, 'req-2', queryOutbox(store), 0);
    expect(bad.entries).toHaveLength(1);
    expect(bad.entries[0].level).toBe('error');
    expect(bad.entries[0].fields).toEqual({
      requestId: 'req-2',
      operation: 'premium_ack_health',
      severity: 'ERROR',
      errorCode: 'budget_exhausted',
      healthCodes: ['budget_exhausted', 'review_overdue', 'owner_ineligible', 'long_unresolved'],
      ackBudgetExhausted: 1,
      ackReviewOverdue: 1,
      ackIndexMissing: 0,
      ackOwnerIneligible: 1,
      ackLongUnresolved: 1,
      ackOpenPending: 2,
      healthComplete: true,
    });
    expect(line.severity).toBe('ERROR');
    for (const value of Object.values(bad.entries[0].fields)) {
      expect(['string', 'number', 'boolean', 'object']).toContain(typeof value);
    }
    expectNoSecrets(JSON.stringify(bad.entries), tokens, ids);
  });

  it('a failing listing → one ERROR health_unavailable (error class only, no message); never throws', async () => {
    // D-220 C (D-218 data contract): with the sweep's own missing index (2 → known missing) the
    // pending listing is NOT re-queried (premium-play-ack.ts summarizePremiumAckHealth); the
    // stalled listing still runs. The failing listing is therefore the stalled one — the only
    // listing the health scan really reads in this run. Assertions unchanged.
    const failing = {
      listDuePage: async (): Promise<AckPage> => ({ jobs: [], hasMore: false, source: 'list' }),
      listRecoverablePage: async (): Promise<AckPage> => { throw new Error(`boom ${SUB_A} ${HASH_A}`); },
    } as unknown as PremiumAckOutbox;
    const { log, entries } = captureLog();
    const line = await reportPremiumAckHealth(log, 'req-3', failing, 2);
    expect(entries).toHaveLength(1);
    expect(entries[0].level).toBe('error');
    // D-219 D (D-218): the sweep's own missing-index event counts once (1), not the raw count (2).
    expect(line).toMatchObject({ severity: 'ERROR', errorCode: PREMIUM_ACK_HEALTH_UNAVAILABLE, ackIndexMissing: 1, healthComplete: false, errorName: 'Error' });
    expectNoSecrets(JSON.stringify(entries), [], []);
    expect(JSON.stringify(entries)).not.toContain('boom');
  });

  it('a scan that never answers is bounded by the health budget → ERROR health_unavailable (TimeoutError)', async () => {
    const hanging = {
      listDuePage: () => new Promise<AckPage>(() => undefined),
      listRecoverablePage: () => new Promise<AckPage>(() => undefined),
    } as unknown as PremiumAckOutbox;
    const { log, entries } = captureLog();
    const line = await reportPremiumAckHealth(log, 'req-4', hanging, 0, { budgetMs: 20 });
    expect(entries).toHaveLength(1);
    expect(line).toMatchObject({ severity: 'ERROR', errorCode: PREMIUM_ACK_HEALTH_UNAVAILABLE, errorName: 'TimeoutError' });
  });
});

// ---------------------------------------------------------------------------
// (1)+(3) routes: health after an authorized sweep; recover-all index_missing → 503
// ---------------------------------------------------------------------------

async function routeApp(outbox: PremiumAckOutbox, allow = true) {
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
  const ack = ackRecorder();
  await registerPremiumAckSweepRoute(app, {} as AppConfig, { outbox, reverify: activePending, acknowledge: ack.acknowledge }, async () => allow);
  await app.ready();
  return { app, lines, ack, logs: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>) };
}

describe('D-217 routes', () => {
  it('sweep: one premium_ack_health ERROR line after the run; status / body unchanged (200 ok); no secrets in body or logs', async () => {
    const store = new Store();
    const tokens = ['rt-stalled', 'rt-future'];
    const ids = [
      seedJob(store, tokens[0], stalled(Date.now())),
      seedJob(store, tokens[1], { nextAttemptAtMs: Date.now() + DAY }),
    ];
    const before = store.snapshot();
    const { app, lines, ack, logs } = await routeApp(queryOutbox(store));
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    await app.close();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok', done: 0, closed: 0, pending: 0, attention: 0 });
    const health = logs().filter((l) => l.msg === 'premium_ack_health');
    expect(health).toHaveLength(1);
    expect(health[0]).toMatchObject({ level: 50, severity: 'ERROR', errorCode: 'budget_exhausted', ackBudgetExhausted: 1, ackOpenPending: 1 });
    expect(ack.tokens).toEqual([]);
    expect(store.snapshot()).toBe(before);
    expectNoSecrets([response.body, ...lines].join('\n'), tokens, ids);
  });

  it('sweep: healthy store → health INFO (level 30), status 200', async () => {
    const store = new Store();
    const { app, logs } = await routeApp(queryOutbox(store));
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    await app.close();
    expect(response.statusCode).toBe(200);
    const health = logs().filter((l) => l.msg === 'premium_ack_health');
    expect(health).toHaveLength(1);
    // D-219 D (D-218 logSafe health line contract): an INFO line carries no `severity` key.
    expect(health[0]).toMatchObject({ level: 30, healthComplete: true });
    expect(health[0]).not.toHaveProperty('severity');
    expect(health[0].errorCode).toBeUndefined();
  });

  it('sweep on a missing index: 503 deferred (unchanged); health ERROR index_missing counts the sweep listing too', async () => {
    const store = new Store();
    seedJob(store, 'mi-1', { nextAttemptAtMs: Date.now() - 1000 });
    store.missingIndex = true;
    const { app, logs } = await routeApp(queryOutbox(store));
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    await app.close();
    expect(response.statusCode).toBe(503);
    const health = logs().filter((l) => l.msg === 'premium_ack_health');
    // D-219 D (D-218 current count): pending (sweep listing, counted once) + stalled = 2.
    expect(health[0]).toMatchObject({ severity: 'ERROR', errorCode: 'index_missing', ackIndexMissing: 2, healthComplete: false });
  });

  it('unauthorized sweep / recover: 401, no health line, storage never read', async () => {
    const store = new Store();
    seedJob(store, 'ua-1', stalled(Date.now()));
    const { app, logs } = await routeApp(queryOutbox(store), false);
    const sweep = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/sweep', payload: {} });
    const recover = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: {} });
    await app.close();
    expect(sweep.statusCode).toBe(401);
    expect(recover.statusCode).toBe(401);
    expect(logs().filter((l) => l.msg === 'premium_ack_health')).toHaveLength(0);
    expect(store.queries + store.reads + store.transactions).toBe(0);
  });

  it('recover-all on a missing index: 503 deferred (was 200), ERROR logs with status 503, nothing recovered, jobs unchanged', async () => {
    const store = new Store();
    const tokens = ['rc-1'];
    const ids = [seedJob(store, tokens[0], stalled(Date.now()))];
    store.missingIndex = true;
    const before = store.snapshot();
    const { app, lines, ack, logs } = await routeApp(queryOutbox(store));
    const response = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: {} });
    await app.close();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'deferred', done: 0, terminal: 0, stalled: 0, skipped: 0, deferred: 1 });
    const recovery = logs().find((l) => l.msg === 'premium_ack_recovery');
    expect(recovery).toMatchObject({ severity: 'ERROR', status: 503, ackIndexFallback: 1 });
    const fallback = logs().find((l) => l.msg === 'premium_ack_index_fallback');
    expect(fallback).toMatchObject({ errorCode: 'index_missing', status: 503 });
    expect(ack.tokens).toEqual([]);
    expect(store.snapshot()).toBe(before);
    expectNoSecrets([response.body, ...lines].join('\n'), tokens, ids);
  });

  it('recover-all with a healthy index still answers 200 ok; a malformed jobId is still 400', async () => {
    const store = new Store();
    const { app } = await routeApp(queryOutbox(store));
    const ok = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: {} });
    const bad = await app.inject({ method: 'POST', url: '/v1/billing/premium-ack/recover', payload: { jobId: 'not-an-id' } });
    await app.close();
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ status: 'ok' });
    expect(bad.statusCode).toBe(400);
  });
});

// ---------------------------------------------------------------------------
// (2) mode 'query' in a locked environment
// ---------------------------------------------------------------------------

describe("D-217 (2) locked environment forces mode 'query'", () => {
  const config = (appEnv: AppConfig['appEnv']) => ({ entitlementDurableRequired: true, firebaseProjectId: 'd217-project', appEnv }) as AppConfig;

  it('premiumAckQueryModeRequired: production and staging only', () => {
    expect(premiumAckQueryModeRequired({ appEnv: 'production' })).toBe(true);
    expect(premiumAckQueryModeRequired({ appEnv: 'staging' })).toBe(true);
    expect(premiumAckQueryModeRequired({ appEnv: 'development' })).toBe(false);
  });

  for (const env of ['production', 'staging'] as const) {
    it(`${env}: a store without queries → fail-closed outbox + one ERROR query_unavailable (no project, no id)`, async () => {
      const store = new Store();
      store.offersQueries = false;
      const { log, entries } = captureLog();
      const outbox = createPremiumAckOutbox(config(env), { repository: new FirestoreEntitlementRepository(asStore(store)), log });
      expect(outbox).toBeInstanceOf(FailClosedPremiumAckOutbox);
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ level: 'error', msg: PREMIUM_ACK_OUTBOX_UNAVAILABLE, fields: { severity: 'ERROR', diagnosticStage: 'query_unavailable' } });
      expect(JSON.stringify(entries)).not.toContain('d217-project');
      await expect(outbox.listDue(Date.now())).rejects.toThrow('premium_ack_storage_unavailable');
      expect(store.reads + store.queries + store.transactions).toBe(0);
    });

    it(`${env}: a store with queries → query-mode durable outbox`, () => {
      const store = new Store();
      const outbox = createPremiumAckOutbox(config(env), { repository: new FirestoreEntitlementRepository(asStore(store)) });
      expect(outbox).toBeInstanceOf(FirestorePlayAckOutbox);
      expect((outbox as FirestorePlayAckOutbox).listMode).toBe('query');
      expect(typeof outbox.deliveryEvidence).toBe('function');
    });
  }

  it('development (tests / doubles): a store without queries keeps the detected legacy listing (unchanged)', () => {
    const store = new Store();
    store.offersQueries = false;
    const { log, entries } = captureLog();
    const outbox = createPremiumAckOutbox(config('development'), { repository: new FirestoreEntitlementRepository(asStore(store)), log });
    expect(outbox).toBeInstanceOf(FirestorePlayAckOutbox);
    expect((outbox as FirestorePlayAckOutbox).listMode).toBe('legacy-index');
    expect(entries).toHaveLength(0);
  });

  it("direct construction with mode 'query' on a store without queries throws", () => {
    const store = new Store();
    store.offersQueries = false;
    expect(() => new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' })).toThrow('ack_outbox_query_unavailable');
    expect(FirestorePlayAckOutbox.storeOffersQueries(asStore(store))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Regressions: P-1 (no expiry of open / recoverable jobs) · P2-A (ip: / tok:)
// ---------------------------------------------------------------------------

describe('D-217 regressions', () => {
  it('P-1: health scans and sweeps far in the future never delete an open / recoverable job nor give it a TTL field', async () => {
    const store = new Store();
    const base = Date.now();
    const stalledId = seedJob(store, 'p1-stalled', stalled(base, { createdAtMs: base - 60 * DAY, reviewDueAtMs: base - 30 * DAY }));
    const pendingId = seedJob(store, 'p1-pending', { createdAtMs: base - 60 * DAY, nextAttemptAtMs: base - 59 * DAY });
    const outbox = queryOutbox(store);
    const far = base + 365 * DAY;
    const health = await summarizePremiumAckHealth(outbox, far);
    expect(health).toMatchObject({ budgetExhausted: 1, reviewOverdue: 1, longUnresolved: 2 });
    const sweep = await runPremiumAckSweepDetailed({ outbox, nowMs: far, reverify: activePending, acknowledge: ackRecorder().acknowledge });
    expect(sweep.tally.closed).toBe(1);
    const stalledDoc = store.raw(OUTBOX, stalledId);
    const pendingDoc = store.raw(OUTBOX, pendingId);
    expect(stalledDoc).toMatchObject({ status: 'closed', recoverable: true, purchaseToken: 'p1-stalled' });
    expect(pendingDoc).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline', purchaseToken: 'p1-pending' });
    for (const doc of [stalledDoc, pendingDoc]) {
      expect(doc).not.toHaveProperty('expireAt');
      expect(doc).not.toHaveProperty('terminalAtMs');
    }
    expect([...store.docs.values()].filter((d) => d.status !== 'done')).toHaveLength(2);
  });

  it('P2-A: ip: / tok: identities never get an ack job or an owner hash (gate open); settle → owner_ineligible, no ack, no job', async () => {
    for (const identityKey of ['ip:203.0.113.7', 'tok:abcdef0123456789']) {
      expect(premiumPlayAckWrite({ identityKey, productId: MONTHLY, purchaseToken: 'p2a', nowMs: 1, ownerHashWrites: true })).toBeNull();
      const outbox = new MemoryPlayAckOutbox();
      const ack = ackRecorder();
      const settled = await settlePremiumPlayAckDetailed({
        request: { platform: 'android', productId: MONTHLY, purchaseToken: `p2a-${identityKey}` },
        result: { status: 'active', acknowledgementPending: true } as BillingVerifyResult,
        identityKey,
        outbox,
        acknowledge: ack.acknowledge,
        nowMs: Date.now(),
        ownerHashWrites: true,
      });
      expect(settled).toMatchObject({ outcome: 'pending', attention: 1, errorCode: 'owner_ineligible' });
      expect(ack.tokens).toEqual([]);
      expect(await outbox.get(ackJobId('android', `p2a-${identityKey}`))).toBeNull();
      expect(await outbox.listDue(Number.MAX_SAFE_INTEGER)).toEqual([]);
    }
    const sub = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'p2a-sub', nowMs: 1, ownerHashWrites: true });
    expect(settleSeam.force).toBe(false);
    if (PREMIUM_ACK_OWNER_HASH_READER === true) {
      expect(sub).toMatchObject({ ownerHash: HASH_A });
      expect(sub).not.toHaveProperty('identityKey');
    } else {
      expect(sub).toBeNull();
    }
  });
});

// ---------------------------------------------------------------------------
// owner_ineligible settle on the verify route → ERROR (routes/billing.ts)
// ---------------------------------------------------------------------------

describe('D-217 verify route: settle owner_ineligible → ERROR premium_ack_settle (code only)', () => {
  const VERIFY_TOKEN = 'verify-token-SECRET-d217';
  const authed = () => ({
    ...testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: 'billing-test-secret',
      AI_JWT_ISSUER: 'https://issuer.example',
      AI_JWT_AUDIENCE: 'oracly-ai',
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
    }),
    billingRateLimitMax: 1000,
  } as AppConfig);

  async function verifyOnce(force: boolean) {
    const lines: string[] = [];
    const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
    const acks: string[] = [];
    const google: StoreVerifier = {
      get configured() { return true; },
      verify: async () => ({ ...billingResult('active', 'subscription_active'), acknowledgementPending: true }),
      acknowledge: async (r: { purchaseToken: string }) => {
        acks.push(r.purchaseToken);
        return { ok: true, permanent: false, already: false };
      },
    };
    const wakes: string[] = [];
    const ackTasks = {
      wake: async (id: string) => { wakes.push(id); return 'scheduled'; },
      recover: async (id: string) => { wakes.push(id); return 'scheduled'; },
    } as unknown as PremiumAckTaskScheduler;
    const ackOutbox = new MemoryPlayAckOutbox();
    await registerBillingRoutes(app, authed(), { google }, new InMemoryEntitlementRepository(), new MemorySharedWindowStore(), undefined, { ackTasks, ackOutbox });
    await app.ready();
    settleSeam.force = force;
    let response;
    try {
      response = await app.inject({
        method: 'POST',
        url: '/v1/billing/verify',
        headers: { authorization: `Bearer ${signHs256('billing-test-secret', { sub: 'user-d217', iss: 'https://issuer.example', aud: 'oracly-ai' })}` },
        payload: { platform: 'android', productId: MONTHLY, purchaseToken: VERIFY_TOKEN },
      });
    } finally {
      settleSeam.force = false;
      await app.close();
    }
    const settleLogs = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.operation === 'premium_ack_settle');
    return { response, lines, settleLogs, acks, wakes, ackOutbox };
  }

  it('owner_ineligible: one ERROR settle log (level 50, errorCode owner_ineligible, ackConfig NOT inflated); entitlement answer unchanged; no ack, no job, no task; no identity / token / id / hash in logs', async () => {
    const { response, lines, settleLogs, acks, wakes, ackOutbox } = await verifyOnce(true);
    expect(response.json()).toMatchObject({ status: 'active' });
    expect(settleLogs).toHaveLength(1);
    expect(settleLogs[0]).toMatchObject({ level: 50, severity: 'ERROR', errorCode: 'owner_ineligible', ackAttention: 1 });
    expect(settleLogs[0].ackConfig).toBeUndefined();
    expect(settleLogs[0].ackScheduleFailed).toBeUndefined();
    expect(acks).toEqual([]);
    expect(wakes).toEqual([]);
    expect(await ackOutbox.get(ackJobId('android', VERIFY_TOKEN))).toBeNull();
    const identity = identityKeyFromSubject('user-d217');
    const text = [response.body, ...lines].join('\n');
    for (const secret of [VERIFY_TOKEN, ackJobId('android', VERIFY_TOKEN), identity, sha(identity), 'user-d217', 'ip:203.0.113.9', sha('ip:203.0.113.9')]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toMatch(/purchaseToken|identityKey|ownerHash/);
  });

  it('control: the same verify without the seam acknowledges at once and writes no settle log', async () => {
    const { response, settleLogs, acks } = await verifyOnce(false);
    expect(response.json()).toMatchObject({ status: 'active' });
    expect(settleLogs).toEqual([]);
    expect(acks).toEqual([VERIFY_TOKEN]);
  });
});
