/**
 * D-209 R5 — ReadingEntitlementLedger `bind` / `restoreHold`: every
 * transactional read before the first write (Firestore rule, SDK
 * `transaction.js` READ_AFTER_WRITE_ERROR_MSG), with the SAME reads and the
 * SAME ordered (path, data) writes as before.
 *
 * LOCAL ONLY: in-memory store, synthetic owners / lots. No Firestore, no
 * emulator, no production data. The StrictStore refuses a transactional read
 * after a write with the SDK's own message; the legacy fixtures below are a
 * verbatim copy of the pre-D-209 method bodies (positive control).
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import {
  addReadingEntitlementBalance,
  READING_ENTITLEMENT_COLLECTIONS as RC,
  ReadingEntitlementLedger,
  readReadingEntitlementBalance,
} from '../src/reading/reading-entitlement-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';
import { giveLot, readLots } from '../src/reading/reading-entitlement-lots.js';

// Deterministic event key suffix (`randomBytes(4)`), identical for the legacy
// fixture and the ledger, so the event path itself is compared.
vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  return { ...actual, randomBytes: (size: number) => Buffer.alloc(size, 0xab) };
});

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:r5-owner-a';
const B = 'sub:r5-owner-b';
const T0 = Date.parse('2026-12-09T09:00:00Z');
const OP = 'a'.repeat(32);

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

// ---------------------------------------------------------------- strict store

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  /** Ordered writes of every committed transaction. */
  readonly commits: Write[][] = [];
  /** Ordered reads of every transaction attempt. */
  readonly reads: string[][] = [];
  private queue: Promise<unknown> = Promise.resolve();

  constructor(readonly strict = true) {}

  ref(path: string) {
    const self = this;
    return {
      path,
      async get() {
        const data = self.docs.get(path);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
    };
  }

  collection(name: string) {
    return { doc: (id: string) => this.ref(`${name}/${id}`) };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const writes: Write[] = [];
    const reads: string[] = [];
    this.reads.push(reads);
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: (ref) => {
        // Same guard and message as @google-cloud/firestore Transaction.get.
        if (this.strict && writes.length > 0) throw new Error(SDK_READ_AFTER_WRITE);
        reads.push(path(ref));
        const data = this.docs.get(path(ref));
        return Promise.resolve({ exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) });
      },
      set: (ref, data) => { writes.push({ op: 'set', path: path(ref), data: structuredClone(data) }); },
      update: (ref, data) => { writes.push({ op: 'update', path: path(ref), data: structuredClone(data) }); },
      delete: (ref) => { writes.push({ op: 'delete', path: path(ref) }); },
    };
    const result = await fn(tx);
    for (const w of writes) {
      if (w.op === 'delete') this.docs.delete(w.path);
      else if (w.op === 'set') this.docs.set(w.path, w.data!);
      else this.docs.set(w.path, { ...(this.docs.get(w.path) ?? {}), ...w.data });
    }
    this.commits.push(writes);
    return result;
  }
}

// ---------------------------------------------------------------- legacy fixture (verbatim pre-D-209 bodies)

type OpenItem = { sourceRequestId: string; feature: 'coffee' | 'palm'; operationId: string; atMs: number };

function legacyReadOpen(data: Record<string, unknown> | undefined): OpenItem[] {
  const items = data?.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((raw) => {
    if (!raw || typeof raw !== 'object') return [];
    const item = raw as Record<string, unknown>;
    if (typeof item.sourceRequestId !== 'string' || typeof item.operationId !== 'string') return [];
    if (item.feature !== 'coffee' && item.feature !== 'palm') return [];
    if (typeof item.atMs !== 'number') return [];
    return [{ sourceRequestId: item.sourceRequestId, feature: item.feature, operationId: item.operationId, atMs: item.atMs }];
  });
}

function legacyWriteEvent(store: FirestoreLike, tx: FirestoreTransactionLike, key: string, event: {
  name: string; feature: 'coffee' | 'palm' | null; productId: string | null; proposedTryMinor: number | null; atMs: number;
}): void {
  tx.set(store.collection(RC.events).doc(readingDocId(key)), {
    name: event.name,
    feature: event.feature,
    productId: event.productId,
    proposedTryMinor: event.proposedTryMinor,
    storeCutKnown: false,
    storeCutMicros: null,
    aiCostMicros: null,
    atMs: event.atMs,
  });
}

async function legacyBind(store: FirestoreLike, holdId: string, operationId: string): Promise<void> {
  await store.runTransaction(async (tx) => {
    const holdRef = store.collection(RC.holds).doc(holdId);
    const hold = await tx.get(holdRef);
    const data = hold.data();
    if (!hold.exists || !data || data.state !== 'held') return;
    tx.set(holdRef, { ...data, operationId });
    tx.set(store.collection(RC.byOperation).doc(operationId), {
      holdId,
      ownerUserId: data.ownerUserId,
    });
    if (typeof data.ownerUserId === 'string' && typeof data.sourceRequestId === 'string') {
      const openRef = store.collection(RC.open).doc(readingDocId(data.ownerUserId));
      const open = legacyReadOpen((await tx.get(openRef)).data());
      tx.set(openRef, {
        items: open.filter((item) => item.sourceRequestId !== data.sourceRequestId),
      });
    }
  });
}

async function legacyRestoreHold(store: FirestoreLike, holdId: string, ownerUserId: string): Promise<boolean> {
  return store.runTransaction(async (tx) => {
    const holdRef = store.collection(RC.holds).doc(holdId);
    const hold = await tx.get(holdRef);
    const data = hold.data();
    if (!hold.exists || !data || data.ownerUserId !== ownerUserId) return false;
    if (data.state === 'restored' || data.state === 'forfeited') return false;
    if (data.state !== 'held' || (data.feature !== 'coffee' && data.feature !== 'palm')) return false;
    const balanceRef = store.collection(RC.balances).doc(readingDocId(ownerUserId));
    const lotsRef = store.collection(RC.lots).doc(readingDocId(ownerUserId));
    const lots = readLots((await tx.get(lotsRef)).data());
    const purchaseId = typeof data.purchaseId === 'string' ? data.purchaseId : '';
    const returned = purchaseId ? giveLot(lots, purchaseId) : { lots, refunded: false };
    if (returned.refunded) {
      tx.set(holdRef, { ...data, state: 'forfeited' });
      const openRef = store.collection(RC.open).doc(readingDocId(ownerUserId));
      const open = legacyReadOpen((await tx.get(openRef)).data());
      tx.set(openRef, {
        items: open.filter((item) => item.sourceRequestId !== data.sourceRequestId),
      });
      return false;
    }
    tx.set(lotsRef, { items: returned.lots });
    const balance = readReadingEntitlementBalance((await tx.get(balanceRef)).data());
    tx.set(balanceRef, addReadingEntitlementBalance(balance, data.feature, 1));
    tx.set(holdRef, { ...data, state: 'restored' });
    const openRef = store.collection(RC.open).doc(readingDocId(ownerUserId));
    const open = legacyReadOpen((await tx.get(openRef)).data());
    tx.set(openRef, {
      items: open.filter((item) => item.sourceRequestId !== data.sourceRequestId),
    });
    legacyWriteEvent(store, tx, `restored:${holdId}:${Buffer.alloc(4, 0xab).toString('hex')}`, {
      name: 'entitlement_restored',
      feature: data.feature,
      productId: null,
      proposedTryMinor: null,
      atMs: Date.now(),
    });
    return true;
  });
}

// ---------------------------------------------------------------- fixtures

const holdIdOf = (owner: string, source: string) => readingDocId(`${owner}\0${source}`);

type Seed = (store: StrictStore) => void;

function seedOpen(store: StrictStore, owner: string, sources: string[]) {
  store.docs.set(`${RC.open}/${readingDocId(owner)}`, {
    items: sources.map((s, i) => ({ sourceRequestId: s, feature: 'coffee', operationId: OP, atMs: T0 - 1_000 + i })),
  });
}

function seedHold(store: StrictStore, owner: string, source: string, extra: Doc = {}) {
  store.docs.set(`${RC.holds}/${holdIdOf(owner, source)}`, {
    ownerUserId: owner, feature: 'coffee', sourceRequestId: source, operationId: OP, atMs: T0 - 5_000,
    state: 'held', purchaseId: 'p1', ...extra,
  });
}

function seedCommerce(store: StrictStore, owner: string, coffee: number, lots: Doc[]) {
  store.docs.set(`${RC.balances}/${readingDocId(owner)}`, { coffee, palm: 0, coffeePurchases: lots.length, palmPurchases: 0 });
  store.docs.set(`${RC.lots}/${readingDocId(owner)}`, { items: lots });
}

const lot = (purchaseId: string, remaining: number, units: number, refunded = false) =>
  ({ purchaseId, feature: 'coffee', remaining, units, refunded });

/** Runs `legacy` on a lenient store and `current` on a strict store from the same seed. */
async function compare<T>(
  seed: Seed,
  legacy: (store: StrictStore) => Promise<T>,
  current: (store: StrictStore) => Promise<T>,
): Promise<{ legacyStore: StrictStore; currentStore: StrictStore; legacyResult: T; currentResult: T }> {
  const legacyStore = new StrictStore(false);
  const currentStore = new StrictStore(true);
  seed(legacyStore);
  seed(currentStore);
  const legacyResult = await legacy(legacyStore);
  const currentResult = await current(currentStore);
  return { legacyStore, currentStore, legacyResult, currentResult };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(Date, 'now').mockReturnValue(T0);
});

// ---------------------------------------------------------------- tests

describe('D-209 R5 — StrictStore models the SDK read-after-write rule', () => {
  it('uses the installed SDK message and refuses tx.get after tx.set (positive check of the mock)', async () => {
    const sdk = readFileSync(
      new URL('../node_modules/@google-cloud/firestore/build/src/transaction.js', import.meta.url), 'utf8');
    expect(sdk).toContain(`const READ_AFTER_WRITE_ERROR_MSG = '${SDK_READ_AFTER_WRITE}'`);
    expect(sdk).toMatch(/get\(refOrQuery\) \{\s+if \(this\._writeBatch && !this\._writeBatch\.isEmpty\) \{\s+throw new Error\(READ_AFTER_WRITE_ERROR_MSG\)/);
    const store = new StrictStore();
    await expect(store.runTransaction(async (tx) => {
      await tx.get(store.ref('x/1'));
      tx.set(store.ref('x/2'), { a: 1 });
      await tx.get(store.ref('x/3'));
    })).rejects.toThrow(SDK_READ_AFTER_WRITE);
    expect(store.commits).toEqual([]); // nothing committed
  });

  it('POSITIVE CONTROL: the verbatim legacy bind / restoreHold fail on the strict store', async () => {
    const holdId = holdIdOf(A, 'src-1');
    const bindStore = new StrictStore();
    seedHold(bindStore, A, 'src-1');
    seedOpen(bindStore, A, ['src-1', 'src-2']);
    await expect(legacyBind(bindStore, holdId, OP)).rejects.toThrow(SDK_READ_AFTER_WRITE);
    expect(bindStore.commits).toEqual([]);

    const restoreStore = new StrictStore();
    seedHold(restoreStore, A, 'src-1');
    seedCommerce(restoreStore, A, 0, [lot('p1', 0, 1)]);
    seedOpen(restoreStore, A, ['src-1']);
    await expect(legacyRestoreHold(restoreStore, holdId, A)).rejects.toThrow(SDK_READ_AFTER_WRITE);
    expect(restoreStore.commits).toEqual([]);

    const forfeitStore = new StrictStore();
    seedHold(forfeitStore, A, 'src-1');
    seedCommerce(forfeitStore, A, 0, [lot('p1', 0, 1, true)]);
    seedOpen(forfeitStore, A, ['src-1']);
    await expect(legacyRestoreHold(forfeitStore, holdId, A)).rejects.toThrow(SDK_READ_AFTER_WRITE);
    expect(forfeitStore.commits).toEqual([]);
  });
});

describe('D-209 R5 — bind: strict PASS + identical reads and ordered writes', () => {
  it('hold with ownerUserId + sourceRequestId: open read before writes; writes hold → BY_OPERATION → open', async () => {
    const holdId = holdIdOf(A, 'src-1');
    const r = await compare(
      (s) => { seedHold(s, A, 'src-1', { operationId: 'pending' }); seedOpen(s, A, ['src-1', 'src-2']); },
      (s) => legacyBind(s, holdId, OP),
      (s) => new ReadingEntitlementLedger(s).bind(holdId, OP),
    );
    expect(r.currentStore.commits).toHaveLength(1);
    expect(r.currentStore.commits).toEqual(r.legacyStore.commits);
    expect(r.currentStore.reads).toEqual(r.legacyStore.reads);
    expect(r.currentStore.commits[0].map((w) => w.path)).toEqual([
      `${RC.holds}/${holdId}`, `${RC.byOperation}/${OP}`, `${RC.open}/${readingDocId(A)}`,
    ]);
    expect(r.currentStore.commits[0][2].data).toEqual({ items: [expect.objectContaining({ sourceRequestId: 'src-2' })] });
    expect([...r.currentStore.docs.entries()].sort()).toEqual([...r.legacyStore.docs.entries()].sort());
  });

  it('hold without sourceRequestId: no open read, writes hold → BY_OPERATION (unchanged)', async () => {
    const holdId = holdIdOf(A, 'src-legacy');
    const r = await compare(
      (s) => { seedHold(s, A, 'src-legacy', { sourceRequestId: undefined }); seedOpen(s, A, ['src-legacy']); },
      (s) => legacyBind(s, holdId, OP),
      (s) => new ReadingEntitlementLedger(s).bind(holdId, OP),
    );
    expect(r.currentStore.commits).toEqual(r.legacyStore.commits);
    expect(r.currentStore.reads).toEqual(r.legacyStore.reads);
    expect(r.currentStore.reads[0]).toEqual([`${RC.holds}/${holdId}`]);
    expect(r.currentStore.commits[0].map((w) => w.path)).toEqual([`${RC.holds}/${holdId}`, `${RC.byOperation}/${OP}`]);
  });

  it('missing / non-held hold: nothing written (unchanged)', async () => {
    for (const state of [null, 'restored', 'forfeited']) {
      const holdId = holdIdOf(A, 'src-1');
      const r = await compare(
        (s) => { if (state) seedHold(s, A, 'src-1', { state }); seedOpen(s, A, ['src-1']); },
        (s) => legacyBind(s, holdId, OP),
        (s) => new ReadingEntitlementLedger(s).bind(holdId, OP),
      );
      expect(r.currentStore.commits).toEqual([[]]);
      expect(r.currentStore.commits).toEqual(r.legacyStore.commits);
      expect(r.currentStore.reads).toEqual(r.legacyStore.reads);
    }
  });
});

describe('D-209 R5 — restoreHold: strict PASS + identical reads and ordered writes', () => {
  const holdId = holdIdOf(A, 'src-1');
  const eventPath = `${RC.events}/${readingDocId(`restored:${holdId}:${'ab'.repeat(4)}`)}`;

  it('restored: lots → balance → hold restored → open → event (same content, event key restored:{holdId}:)', async () => {
    const r = await compare(
      (s) => { seedHold(s, A, 'src-1'); seedCommerce(s, A, 0, [lot('p1', 0, 1)]); seedOpen(s, A, ['src-1', 'src-9']); },
      (s) => legacyRestoreHold(s, holdId, A),
      (s) => new ReadingEntitlementLedger(s).restoreBySource(A, 'src-1'),
    );
    expect(r.legacyResult).toBe(true);
    expect(r.currentResult).toBe(true);
    expect(r.currentStore.commits).toEqual(r.legacyStore.commits);
    expect(r.currentStore.reads).toEqual(r.legacyStore.reads);
    const rid = readingDocId(A);
    expect(r.currentStore.commits[0].map((w) => w.path)).toEqual([
      `${RC.lots}/${rid}`, `${RC.balances}/${rid}`, `${RC.holds}/${holdId}`, `${RC.open}/${rid}`, eventPath,
    ]);
    expect(r.currentStore.commits[0][4].data).toMatchObject({ name: 'entitlement_restored', feature: 'coffee', atMs: T0 });
    expect(r.currentStore.docs.get(`${RC.balances}/${rid}`)?.coffee).toBe(1);
    expect(r.currentStore.docs.get(`${RC.holds}/${holdId}`)?.state).toBe('restored');
  });

  it('restored without purchaseId (legacy hold): same as before', async () => {
    const r = await compare(
      (s) => { seedHold(s, A, 'src-1', { purchaseId: null }); seedCommerce(s, A, 2, []); seedOpen(s, A, ['src-1']); },
      (s) => legacyRestoreHold(s, holdId, A),
      (s) => new ReadingEntitlementLedger(s).restoreBySource(A, 'src-1'),
    );
    expect(r.currentResult).toBe(true);
    expect(r.currentStore.commits).toEqual(r.legacyStore.commits);
    expect(r.currentStore.reads).toEqual(r.legacyStore.reads);
    expect(r.currentStore.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(3);
  });

  it('forfeited (store-refunded lot): hold forfeited → open; balance never read (same read set)', async () => {
    const r = await compare(
      (s) => { seedHold(s, A, 'src-1'); seedCommerce(s, A, 0, [lot('p1', 0, 1, true)]); seedOpen(s, A, ['src-1']); },
      (s) => legacyRestoreHold(s, holdId, A),
      (s) => new ReadingEntitlementLedger(s).restoreBySource(A, 'src-1'),
    );
    expect(r.legacyResult).toBe(false);
    expect(r.currentResult).toBe(false);
    expect(r.currentStore.commits).toEqual(r.legacyStore.commits);
    expect(r.currentStore.reads).toEqual(r.legacyStore.reads);
    const rid = readingDocId(A);
    expect(r.currentStore.reads[0]).not.toContain(`${RC.balances}/${rid}`);
    expect(r.currentStore.commits[0].map((w) => w.path)).toEqual([`${RC.holds}/${holdId}`, `${RC.open}/${rid}`]);
    expect(r.currentStore.docs.get(`${RC.holds}/${holdId}`)?.state).toBe('forfeited');
  });

  it('early returns write nothing (missing, foreign owner, restored, forfeited, consumed-like, bad feature)', async () => {
    const seeds: Array<[string, Seed]> = [
      ['missing', () => undefined],
      ['foreign', (s) => seedHold(s, A, 'src-1', { ownerUserId: B })],
      ['restored', (s) => seedHold(s, A, 'src-1', { state: 'restored' })],
      ['forfeited', (s) => seedHold(s, A, 'src-1', { state: 'forfeited' })],
      ['other-state', (s) => seedHold(s, A, 'src-1', { state: 'closed' })],
      ['bad-feature', (s) => seedHold(s, A, 'src-1', { feature: 'tarot' })],
    ];
    for (const [name, seed] of seeds) {
      const r = await compare(
        (s) => { seed(s); seedCommerce(s, A, 0, [lot('p1', 0, 1)]); seedOpen(s, A, ['src-1']); },
        (s) => legacyRestoreHold(s, holdId, A),
        (s) => new ReadingEntitlementLedger(s).restoreBySource(A, 'src-1'),
      );
      expect(r.currentResult, name).toBe(false);
      expect(r.currentStore.commits, name).toEqual([[]]);
      expect(r.currentStore.commits, name).toEqual(r.legacyStore.commits);
      expect(r.currentStore.reads, name).toEqual(r.legacyStore.reads);
    }
  });

  it('reconcile on the strict store: bind and restore now commit (they failed before under the SDK rule)', async () => {
    const store = new StrictStore();
    const ledger = new ReadingEntitlementLedger(store);
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const first = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-1', operationId: OP, atMs: T0 - 300_000 });
    const second = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-2', operationId: 'b'.repeat(32), atMs: T0 - 300_000 });
    expect(first.ok && second.ok).toBe(true);
    const out = await ledger.reconcile({
      ownerUserId: A, nowMs: T0,
      lookup: async (operationId) => (operationId === OP ? { ownerUserId: A } : null),
    });
    expect(out).toEqual({ restored: 1, bound: 1 });
    expect(store.docs.get(`${RC.byOperation}/${OP}`)).toEqual({ holdId: holdIdOf(A, 'src-1'), ownerUserId: A });
    expect(store.docs.get(`${RC.holds}/${holdIdOf(A, 'src-2')}`)?.state).toBe('restored');
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(1);
    expect(store.docs.get(`${RC.open}/${readingDocId(A)}`)).toEqual({ items: [] });
  });
});
