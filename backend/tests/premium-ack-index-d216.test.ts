/**
 * D-216 (C1 / C2) — Premium ack outbox index capacity.
 *  (0) ackJobId === binding document id (source + runtime).
 *  C1  FAILED_PRECONDITION never falls back to `billingAckOutbox/index`.
 *  C2  a store with queries never reads / writes the `index` document;
 *      ownership, purchase replay protection and entitlement delivery are
 *      unchanged without it. Ordering gate: C2 only with C1.
 *
 * Fake store only: Firestore-like documents, queries, serialized
 * transactions; an optional per-document size limit applied to the `index`
 * document (estimate). PROVES local behaviour; DOES NOT PROVE real
 * Firestore limits, cost, latency or index builds.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FieldPath } from '@google-cloud/firestore';
import {
  FirestoreEntitlementRepository,
  PREMIUM_ACK_INDEX_WRITES_ON_QUERY_STORE,
  PREMIUM_ACK_MISSING_INDEX_FALLBACK,
  PREMIUM_ACK_OWNER_HASH_READER,
  bindingDocumentId,
  premiumAckIndexWrites,
  purchaseBindingKey,
} from '../src/billing/entitlement-repository.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import {
  FirestorePlayAckOutbox,
  PREMIUM_ACK_OWNER_HASH_WRITES,
  PremiumAckIndexMissing,
  ackJobId,
  premiumPlayAckWrite,
  runPremiumAckRecoveryDetailed,
  runPremiumAckSweepDetailed,
} from '../src/billing/premium-play-ack.js';
import type { AckJob } from '../src/billing/premium-play-ack.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { productKind } from '../src/billing/catalog.js';
import type { BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';

type Doc = Record<string, unknown>;
type Filter = { field: string; op: '==' | '<='; value: unknown };

const INDEX_ID = 'index';
const DOC_LIMIT_BYTES = 1_048_576;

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

/** Storage size estimate of an `index` document (ids string array). */
function indexBytes(data: Doc | undefined): number {
  const ids = Array.isArray(data?.ids) ? (data!.ids as unknown[]) : [];
  let bytes = 64;
  for (const id of ids) bytes += String(id).length + 1;
  return bytes;
}

class Ref {
  constructor(readonly store: Store, readonly collection: string, readonly id: string) {}
  get path() {
    return `${this.collection}/${this.id}`;
  }
  async get() {
    if (this.id === INDEX_ID) this.store.indexReads += 1;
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
    for (const [id] of rows) if (id === INDEX_ID) this.store.indexReads += 1;
    return { docs: rows.map(([id, data]) => ({ id, ref: new Ref(this.store, this.collection, id), data: () => clone(data) })) };
  }
}

class Store {
  readonly docs = new Map<string, Doc>();
  /** false: collections without `where` (development / test double without queries). */
  queries = true;
  missingIndex = false;
  /** Firestore-like 1 MiB document limit, enforced on the `index` document only. */
  enforceDocLimit = false;
  indexReads = 0;
  indexWrites = 0;
  private chain: Promise<unknown> = Promise.resolve();

  collection(name: string) {
    const query = new Query(this, name);
    if (this.queries) return query;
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

  runTransaction<T>(fn: (tx: never) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const staged: Array<{ path: string; id: string; kind: 'set' | 'update' | 'delete'; data?: Doc }> = [];
      const tx = {
        get: async (ref: Ref) => {
          if (staged.length > 0) throw new Error('fake_tx_read_after_write');
          if (ref.id === INDEX_ID) this.indexReads += 1;
          return this.snap(ref.path, ref.id);
        },
        set: (ref: Ref, data: Doc) => staged.push({ path: ref.path, id: ref.id, kind: 'set', data: clone(data) }),
        update: (ref: Ref, data: Doc) => staged.push({ path: ref.path, id: ref.id, kind: 'update', data: clone(data) }),
        delete: (ref: Ref) => staged.push({ path: ref.path, id: ref.id, kind: 'delete' }),
      };
      const result = await fn(tx as never);
      for (const w of staged) {
        if (w.kind === 'update' && !this.docs.has(w.path)) throw Object.assign(new Error('5 NOT_FOUND'), { code: 5 });
        if (this.enforceDocLimit && w.id === INDEX_ID && w.data && indexBytes(w.data) > DOC_LIMIT_BYTES) {
          throw Object.assign(new Error('3 INVALID_ARGUMENT: document exceeds the maximum size'), { code: 3 });
        }
      }
      for (const w of staged) {
        if (w.kind === 'delete') this.docs.delete(w.path);
        else if (w.kind === 'set') this.docs.set(w.path, w.data!);
        else this.docs.set(w.path, { ...this.docs.get(w.path)!, ...w.data! });
        if (w.id === INDEX_ID) this.indexWrites += 1;
      }
      return result;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

const asStore = (s: Store) => s as unknown as FirestoreLike;

const OUTBOX = 'billingAckOutbox';
const BINDINGS = 'purchaseBindings';
const MONTHLY = 'app.oracly.premium.monthly';
const KIND = productKind(MONTHLY)!;
const SUB_A = 'sub:0123456789abcdef01234567';
const SUB_B = 'sub:fedcba9876543210fedcba98';
const T0 = 1_800_000_000_000;
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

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

function entitlementMeta() {
  return { platform: 'android' as const, productId: MONTHLY, entitlement: { status: 'active' as const, expiryAtMs: null, verifiedAtMs: T0, kind: KIND } };
}

/** A synthetic `index` document with `n` ids (64-hex each). */
function bigIndex(n: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < n; i += 1) ids.push(sha(`synthetic-${i}`));
  return ids;
}

const SRC = (path: string) => readFileSync(new URL(`../src/${path}`, import.meta.url), 'utf8');

// ---------------------------------------------------------------------------
// (0) ackJobId === binding id
// ---------------------------------------------------------------------------

describe('D-216 (0) ackJobId === binding document id', () => {
  it('runtime: equal for short, long (~64 KB), unicode and special-character tokens', () => {
    const tokens = ['a', 'tok:with:colons', 'ünïcødé-ğüşıöç', 'x'.repeat(65_000), ' leading-space', 'a/b\\c'];
    for (const token of tokens) {
      expect(ackJobId('android', token)).toBe(bindingDocumentId('android', token));
      expect(ackJobId('android', token)).toBe(sha(`android:${token}`));
      expect(ackJobId('android', token)).toMatch(/^[0-9a-f]{64}$/);
    }
    expect(ackJobId('android', 't')).not.toBe(bindingDocumentId('ios', 't'));
  });

  it('source: both are sha256 of `${platform}:${token}`', () => {
    const play = SRC('billing/premium-play-ack.ts');
    const repo = SRC('billing/entitlement-repository.ts');
    expect(play).toMatch(/export function ackJobId\(platform: string, purchaseToken: string\): string \{\s*return createHash\('sha256'\)\.update\(`\$\{platform\}:\$\{purchaseToken\}`\)\.digest\('hex'\);/);
    expect(repo).toMatch(/return platform \+ ':' \+ purchaseToken;/);
    expect(repo).toMatch(/function documentIdFor\(bindingKey: string\): string \{\s*return createHash\('sha256'\)\.update\(bindingKey\)\.digest\('hex'\);/);
  });

  it('a claim writes the job at the binding document id; a job id that is not the binding id is refused (nothing written)', async () => {
    const store = new Store();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'zero-tok', nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'zero-tok'), SUB_A, entitlementMeta(), ack)).toBe('claimed');
    expect(store.raw(BINDINGS, ack.id)).toBeDefined();
    expect(store.raw(OUTBOX, ack.id)).toBeDefined();
    const other = new Store();
    const otherRepo = new FirestoreEntitlementRepository(asStore(other), BINDINGS);
    const wrong = { ...premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'zero-tok', nowMs: T0 })!, id: ackJobId('android', 'other-tok') };
    expect(await otherRepo.claimWithPlayAck(purchaseBindingKey('android', 'zero-tok'), SUB_A, entitlementMeta(), wrong)).toBe('error');
    expect(other.rows(BINDINGS)).toEqual([]);
    expect(other.rows(OUTBOX)).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// C1 / C2 ordering gate
// ---------------------------------------------------------------------------

describe('D-216 C1 / C2 ordering gate and Faz 1 gate (static + runtime)', () => {
  it('C1 is on (no fallback) and C2 is on (no index writes on a query store); C2 cannot load without C1', () => {
    expect(PREMIUM_ACK_MISSING_INDEX_FALLBACK).toBe(false);
    expect(PREMIUM_ACK_INDEX_WRITES_ON_QUERY_STORE).toBe(false);
    const repo = SRC('billing/entitlement-repository.ts');
    expect(repo).toMatch(/if \(!PREMIUM_ACK_INDEX_WRITES_ON_QUERY_STORE && PREMIUM_ACK_MISSING_INDEX_FALLBACK\) \{\s*throw new Error\('premium_ack_c2_requires_c1'\);/);
    // index writes are decided by premiumAckIndexWrites in BOTH writers
    expect(repo).toMatch(/const indexRef = ack && premiumAckIndexWrites\(this\.firestore\)/);
    const play = SRC('billing/premium-play-ack.ts');
    expect(play).toMatch(/const indexWrites = premiumAckIndexWrites\(this\.firestore\);/);
    // both listings fail closed on FAILED_PRECONDITION before any legacy fallback
    const failClosed = play.match(/if \(!isMissingIndexError\(error\)\) throw error;\s*\/\/[^\n]*\n\s*if \(!PREMIUM_ACK_MISSING_INDEX_FALLBACK\) throw new PremiumAckIndexMissing\(\);/g) ?? [];
    expect(failClosed).toHaveLength(2);
    expect(play).not.toMatch(/if \(!isMissingIndexError\(error\)\) throw error;\s*return this\.legacyPage/);
  });

  it('runtime: a query store never writes the index; a store without queries (non-production double) keeps it', () => {
    const q = new Store();
    const n = new Store();
    n.queries = false;
    expect(premiumAckIndexWrites(asStore(q))).toBe(false);
    expect(premiumAckIndexWrites(asStore(n))).toBe(true);
  });

  it('Faz 1 gate: closed by default, opens only with the Faz 0 reader; production callers never pass the test seam', () => {
    expect(PREMIUM_ACK_OWNER_HASH_WRITES).toBe(false);
    expect(PREMIUM_ACK_OWNER_HASH_READER).toBe(true);
    const play = SRC('billing/premium-play-ack.ts');
    expect(play).toMatch(/if \(PREMIUM_ACK_OWNER_HASH_WRITES && PREMIUM_ACK_OWNER_HASH_READER !== true\) \{\s*throw new Error\('premium_ack_owner_hash_writes_without_reader'\);/);
    const repo = SRC('billing/entitlement-repository.ts');
    expect(repo).toMatch(/export function classifyPlayAckDelivery[\s\S]{0,600}const hash = ackJobOwnerHash\(job\);/);
    for (const caller of ['routes/billing.ts', 'billing/premium-purchase-recovery.ts']) {
      const text = SRC(caller);
      expect(text, caller).toContain('premiumPlayAckWrite(');
      expect(text, caller).not.toContain('ownerHashWrites');
    }
  });
});

// ---------------------------------------------------------------------------
// T10 — no index writes; index_missing ERROR fail-closed
// ---------------------------------------------------------------------------

describe('D-216 T10: no index document on a query store; missing composite index fails closed', () => {
  it('claimWithPlayAck and enqueue never read or write the index document', async () => {
    const store = new Store();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 't10-a', nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 't10-a'), SUB_A, entitlementMeta(), ack)).toBe('claimed');
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const job = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 't10-b', nowMs: T0 })! as AckJob;
    expect(await outbox.enqueue(job)).toBe('enqueued');
    expect(store.indexReads).toBe(0);
    expect(store.indexWrites).toBe(0);
    expect(store.raw(OUTBOX, INDEX_ID)).toBeUndefined();
    // both jobs are still listed (by query) and acknowledged
    const ackRec = ackRecorder();
    const { tally } = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ackRec.acknowledge });
    expect(tally.done).toBe(2);
    expect(ackRec.tokens.sort()).toEqual(['t10-a', 't10-b']);
    expect(store.indexReads).toBe(0);
  });

  it('index_missing: sweep and recover-all signal ERROR, process nothing, never read the index; jobs unchanged', async () => {
    const store = new Store();
    const outbox = new FirestorePlayAckOutbox(asStore(store), OUTBOX, { mode: 'query' });
    const pending = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 't10-p', nowMs: T0 })! as AckJob;
    await outbox.enqueue(pending);
    store.seed(OUTBOX, ackJobId('android', 't10-s'), { ...pending, id: ackJobId('android', 't10-s'), purchaseToken: 't10-s', status: 'closed', recoverable: true });
    store.seed(OUTBOX, INDEX_ID, { ids: [pending.id, ackJobId('android', 't10-s')] });
    const before = new Map(store.rows(OUTBOX));
    store.missingIndex = true;
    store.indexReads = 0;
    await expect(outbox.listDuePage(T0, { limit: 10 })).rejects.toBeInstanceOf(PremiumAckIndexMissing);
    await expect(outbox.listRecoverablePage({ limit: 10 })).rejects.toBeInstanceOf(PremiumAckIndexMissing);
    const ackRec = ackRecorder();
    const sweep = await runPremiumAckSweepDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ackRec.acknowledge });
    expect(sweep.signals).toMatchObject({ indexFallback: 1, deferred: 1, legacyIndex: 0 });
    expect(sweep.tally).toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
    const recovery = await runPremiumAckRecoveryDetailed({ outbox, nowMs: T0 + 1000, reverify: activePending, acknowledge: ackRec.acknowledge });
    expect(recovery.signals.indexFallback).toBe(1);
    expect(recovery.tally).toEqual({ done: 0, terminal: 0, stalled: 0, skipped: 0 });
    expect(ackRec.tokens).toEqual([]);
    expect(store.indexReads).toBe(0);
    expect(new Map(store.rows(OUTBOX))).toEqual(before);
    expect(new PremiumAckIndexMissing().message).toBe('premium_ack_index_missing');
  });
});

// ---------------------------------------------------------------------------
// Large index (16,131 ids)
// ---------------------------------------------------------------------------

describe('D-216 C2: a 16,131-id index document no longer blocks a claim', () => {
  const N = 16_131;

  it('query store (C2): claim succeeds, the large index is neither read nor written', async () => {
    const store = new Store();
    store.enforceDocLimit = true;
    const ids = bigIndex(N);
    store.seed(OUTBOX, INDEX_ID, { ids });
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'big-tok', nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'big-tok'), SUB_A, entitlementMeta(), ack)).toBe('claimed');
    expect(store.raw(OUTBOX, ack.id)?.status).toBe('pending');
    expect(store.indexReads).toBe(0);
    expect(store.indexWrites).toBe(0);
    expect((store.raw(OUTBOX, INDEX_ID)!.ids as string[]).length).toBe(N);
    console.log(`D216_MEASURE index_ids=${N} index_bytes_estimate=${indexBytes(store.raw(OUTBOX, INDEX_ID))} limit=${DOC_LIMIT_BYTES}`);
  });

  it('comparison — the pre-C2 writer path (index maintained, here: a store without queries) fails at the document limit; nothing is granted', async () => {
    const store = new Store();
    store.queries = false;
    store.enforceDocLimit = true;
    store.seed(OUTBOX, INDEX_ID, { ids: bigIndex(N) });
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'big-tok', nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'big-tok'), SUB_A, entitlementMeta(), ack)).toBe('error');
    expect(store.rows(BINDINGS)).toEqual([]);
    expect(store.raw(OUTBOX, ack.id)).toBeUndefined();
    expect(store.indexReads).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// Ownership and idempotency without the index
// ---------------------------------------------------------------------------

describe('D-216 C2: ownership and idempotency without the index', () => {
  it('same token, same owner twice → one job; another owner → owned_by_other, job unchanged; deleted owner → account_deleted, no job', async () => {
    const store = new Store();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const key = purchaseBindingKey('android', 'own-tok');
    const first = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'own-tok', nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(key, SUB_A, entitlementMeta(), first)).toBe('claimed');
    const job1 = store.raw(OUTBOX, first.id);
    const second = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'own-tok', nowMs: T0 + 5000 })!;
    expect(await repo.claimWithPlayAck(key, SUB_A, entitlementMeta(), second)).toBe('already_owned');
    expect(store.raw(OUTBOX, first.id)).toEqual(job1);
    expect(store.rows(OUTBOX).map(([id]) => id)).toEqual([first.id]);

    const foreign = premiumPlayAckWrite({ identityKey: SUB_B, productId: MONTHLY, purchaseToken: 'own-tok', nowMs: T0 + 6000 })!;
    expect(await repo.claimWithPlayAck(key, SUB_B, entitlementMeta(), foreign)).toBe('owned_by_other');
    expect(store.raw(OUTBOX, first.id)).toEqual(job1);
    expect(store.raw(BINDINGS, first.id)?.identityKey).toBe(SUB_A);

    store.seed(ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId(SUB_B), { status: 'deleting' });
    const deleted = premiumPlayAckWrite({ identityKey: SUB_B, productId: MONTHLY, purchaseToken: 'del-tok', nowMs: T0 })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'del-tok'), SUB_B, entitlementMeta(), deleted)).toBe('account_deleted');
    expect(store.raw(OUTBOX, deleted.id)).toBeUndefined();
    expect(store.raw(BINDINGS, deleted.id)).toBeUndefined();
    expect(store.indexReads + store.indexWrites).toBe(0);
  });

  it('two concurrent claims of the same token by the same owner → one job; a job owner that is not the claimer is refused', async () => {
    const store = new Store();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const key = purchaseBindingKey('android', 'conc-tok');
    const a = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'conc-tok', nowMs: T0 })!;
    const outcomes = await Promise.all([
      repo.claimWithPlayAck(key, SUB_A, entitlementMeta(), a),
      repo.claimWithPlayAck(key, SUB_A, entitlementMeta(), { ...a, createdAtMs: T0 + 1 }),
    ]);
    expect(outcomes.sort()).toEqual(['already_owned', 'claimed']);
    expect(store.rows(OUTBOX)).toHaveLength(1);
    expect(store.raw(OUTBOX, a.id)?.createdAtMs).toBe(T0);
    const other = new Store();
    const otherRepo = new FirestoreEntitlementRepository(asStore(other), BINDINGS);
    expect(await otherRepo.claimWithPlayAck(key, SUB_B, entitlementMeta(), a)).toBe('error');
    expect(other.rows(BINDINGS)).toEqual([]);
  });

  it('gate open (test seam): new-schema job written without the index, owner hash = sha256(claimer)', async () => {
    const store = new Store();
    const repo = new FirestoreEntitlementRepository(asStore(store), BINDINGS);
    const ack = premiumPlayAckWrite({ identityKey: SUB_A, productId: MONTHLY, purchaseToken: 'gate-tok', nowMs: T0, ownerHashWrites: true })!;
    expect(await repo.claimWithPlayAck(purchaseBindingKey('android', 'gate-tok'), SUB_A, entitlementMeta(), ack)).toBe('claimed');
    const job = store.raw(OUTBOX, ack.id)!;
    expect(job.ownerHash).toBe(sha(SUB_A));
    expect(job).not.toHaveProperty('identityKey');
    expect(store.indexReads + store.indexWrites).toBe(0);
  });
});
