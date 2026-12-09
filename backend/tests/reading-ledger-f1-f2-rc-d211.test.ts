/**
 * D-211 — F1 / F2 (FirestoreReadingCreditLedger.reserveForCreate) and
 * RC-1…3 (ReadingEntitlementLedger consume / bind / restoreHold).
 *
 * F1: a second, independent reservation on an operation that already holds a
 *     credit is refused; a same-key idempotent replay still succeeds.
 * F2: the `spend-decision` key namespace is refused on reserveForCreate; the
 *     orchestrator's own `prepareReserveWithin` path keeps working.
 * RC-1: consume refuses a `spend-decision:` source and an orchestrator hold.
 * RC-2: bind never re-binds an orchestrator hold.
 * RC-3: restoreBySource / restoreByOperation never refund an orchestrator hold.
 * Holds WITHOUT `spendDecisionId` (every legacy user hold) behave as before.
 *
 * LOCAL ONLY: in-memory strict store (refuses a read after a write with the
 * SDK message), synthetic owners / credits. No Firestore, no emulator, no
 * route, no production data.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { ReadingCommerceAdapter, readingCommerceHoldIdFor } from '../src/energy/orchestrator/adapters/index.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import { fortunePackBindIdFor } from '../src/reading/paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { ReadingCreditUnavailableError } from '../src/reading/reading-credit-policy.js';
import {
  READING_ENTITLEMENT_COLLECTIONS as RC,
  ReadingEntitlementLedger,
} from '../src/reading/reading-entitlement-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:d211-owner-a';
const T0 = Date.parse('2026-12-06T09:00:00Z');
const clock = { now: () => new Date(T0) };
const op = (n: number) => n.toString(16).padStart(32, 'c');
const sha = (v: string) => createHash('sha256').update(v).digest('hex');

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readonly commits: Write[][] = [];
  readonly reads: string[][] = [];
  /** Transactional reads attempted after a write (must stay 0). */
  readAfterWrite = 0;
  private queue: Promise<unknown> = Promise.resolve();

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
        if (writes.length > 0) {
          this.readAfterWrite += 1;
          throw new Error(SDK_READ_AFTER_WRITE);
        }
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

const snapshot = (store: StrictStore) => JSON.stringify([...store.docs.entries()].sort());
const lastCommit = (store: StrictStore) => store.commits[store.commits.length - 1] ?? [];

async function failure(p: Promise<unknown>): Promise<unknown> {
  try {
    await p;
  } catch (e) {
    return e;
  }
  return null;
}

// ---------------------------------------------------------------- F1 / F2

async function granted(units: 1 | 3 = 3) {
  const store = new StrictStore();
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  await ledger.grant({ ownerUserId: A, units, grantKey: 'g-d211' });
  return { store, ledger };
}

describe('D-211 F1 — reserveForCreate refuses a second independent reservation on one operation', () => {
  it('second key on a linked operation → ReadingCreditUnavailableError, nothing written; same-key replay succeeds', async () => {
    const g = await granted();
    const first = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: op(1) });
    expect(first.replayed).toBe(false);
    // Reads: deletion barrier, bind, operation link (F1), pool, credit.
    const reads = g.store.reads[g.store.reads.length - 1];
    expect(reads).toHaveLength(5);
    expect(reads.indexOf(`readingCreditBinds/${sha('bind\0idem-1')}`)).toBeLessThan(reads.indexOf(`readingCreditByOperation/${op(1)}`));
    expect(reads.indexOf(`readingCreditByOperation/${op(1)}`)).toBeLessThan(reads.indexOf(`readingCreditPools/${sha(`pool\0${A}`)}`));

    const before = snapshot(g.store);
    const err = await failure(g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-2', proposedOperationId: op(1) }));
    expect(err).toBeInstanceOf(ReadingCreditUnavailableError);
    expect(snapshot(g.store)).toBe(before);

    // Legitimate idempotent replay (bind read before the link read): success, no second spend.
    const replay = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: op(1) });
    expect(replay).toEqual({ operationId: op(1), creditId: first.creditId, replayed: true });
    const replayOther = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: op(9) });
    expect(replayOther).toEqual({ operationId: op(1), creditId: first.creditId, replayed: true });
    expect(snapshot(g.store)).toBe(before);
    expect((g.store.docs.get(`readingCreditPools/${sha(`pool\0${A}`)}`)!.availableIds as string[])).toHaveLength(2);
    expect(g.store.readAfterWrite).toBe(0);
  });

  it('a fresh operation with a fresh key still reserves (unchanged)', async () => {
    const g = await granted();
    await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-1', proposedOperationId: op(1) });
    const second = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'palm', idempotencyKey: 'idem-2', proposedOperationId: op(2) });
    expect(second.replayed).toBe(false);
    expect(g.store.docs.get(`readingCreditByOperation/${op(2)}`)).toMatchObject({ ownerUserId: A, operationId: op(2) });
    expect(g.store.readAfterWrite).toBe(0);
  });
});

describe('D-211 F2 — spend-decision namespace is reserved to the orchestrator', () => {
  it('reserveForCreate refuses `spend-decision\\0…` and `spend-decision:…` keys with no transaction', async () => {
    const g = await granted();
    const decisionId = decisionIdFor(A, op(5));
    const before = snapshot(g.store);
    const txBefore = g.store.reads.length;
    for (const key of [`spend-decision\0${decisionId}`, `spend-decision:${decisionId}`, 'spend-decision\0x', 'spend-decision:x']) {
      const err = await failure(g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: key, proposedOperationId: op(5) }));
      expect(err, JSON.stringify(key)).toBeInstanceOf(ReadingCreditUnavailableError);
    }
    expect(g.store.reads.length).toBe(txBefore);
    expect(snapshot(g.store)).toBe(before);
    // A key that merely contains the words elsewhere is not the namespace.
    const ok = await g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: `${A}\0coffee\0spend-decision-like`, proposedOperationId: op(6) });
    expect(ok.replayed).toBe(false);
  });

  it('orchestrator prepareReserveWithin with the decision bind id still reserves; replay of it → conflict', async () => {
    const g = await granted();
    const decisionId = decisionIdFor(A, op(5));
    const bindId = fortunePackBindIdFor(decisionId);
    expect(bindId).toBe(sha(`bind\0spend-decision\0${decisionId}`));
    await g.store.runTransaction(async (tx) => {
      const prepared = await g.ledger.prepareReserveWithin(tx, { ownerUserId: A, readingType: 'coffee', bindId, operationId: op(5), now: T0 });
      expect(prepared?.outcome).toBe('reserve');
      if (prepared?.outcome === 'reserve') prepared.apply();
    });
    expect(g.store.docs.get(`readingCreditByOperation/${op(5)}`)).toMatchObject({ ownerUserId: A, operationId: op(5), bindId });
    // A client create can neither replay nor double-reserve that operation.
    expect(await failure(g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: `spend-decision\0${decisionId}`, proposedOperationId: op(5) })))
      .toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await failure(g.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: 'idem-x', proposedOperationId: op(5) })))
      .toBeInstanceOf(ReadingCreditUnavailableError);
    expect(g.store.readAfterWrite).toBe(0);
  });
});

// ---------------------------------------------------------------- RC-1…3

const holdIdOf = (owner: string, source: string) => readingDocId(`${owner}\0${source}`);

function seedCommerce(store: StrictStore, owner: string, coffee: number, lots: Doc[]) {
  store.docs.set(`${RC.balances}/${readingDocId(owner)}`, { coffee, palm: 0, coffeePurchases: lots.length, palmPurchases: 0 });
  store.docs.set(`${RC.lots}/${readingDocId(owner)}`, { items: lots });
}

const lot = (purchaseId: string, remaining: number, units: number) =>
  ({ purchaseId, feature: 'coffee', remaining, units, refunded: false });

/** Orchestrator hold through the real `reading_commerce` adapter. */
async function orchestratorHold(store: StrictStore, operationId: string) {
  const adapter = new ReadingCommerceAdapter(store);
  const decisionId = decisionIdFor(A, operationId);
  await store.runTransaction(async (tx) => {
    const hold = await adapter.prepareReserve(tx, { identityKey: A, operationId, readingKind: 'coffee', decisionId, nowMs: T0 } as never);
    expect(hold).not.toBeNull();
    hold!.apply();
  });
  const holdId = readingCommerceHoldIdFor(A, decisionId);
  expect(store.docs.get(`${RC.holds}/${holdId}`)).toMatchObject({ state: 'held', spendDecisionId: decisionId });
  return { decisionId, holdId };
}

describe('D-211 RC-1 — consume', () => {
  it('`spend-decision:` source → closed, no transaction, nothing written', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const ledger = new ReadingEntitlementLedger(store);
    const before = snapshot(store);
    const out = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'spend-decision:abcdef12', operationId: op(1), atMs: T0 });
    expect(out).toEqual({ ok: false, reason: 'closed' });
    expect(store.reads).toHaveLength(0);
    expect(snapshot(store)).toBe(before);
  });

  it('orchestrator hold at the derived hold id → closed, nothing written (no open item, balance unchanged)', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const { decisionId } = await orchestratorHold(store, op(2));
    const before = snapshot(store);
    // Same hold id as the orchestrator hold, reached without the reserved prefix check.
    const ledger = new ReadingEntitlementLedger(store);
    const holdPath = `${RC.holds}/${readingCommerceHoldIdFor(A, decisionId)}`;
    const held = store.docs.get(holdPath)!;
    const legacySource = 'legacy-src-0001';
    store.docs.set(`${RC.holds}/${holdIdOf(A, legacySource)}`, { ...held });
    const seeded = snapshot(store);
    const out = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: legacySource, operationId: op(3), atMs: T0 });
    expect(out).toEqual({ ok: false, reason: 'closed' });
    expect(lastCommit(store)).toEqual([]);
    expect(snapshot(store)).toBe(seeded);
    expect(before).not.toBe(seeded);
    expect(store.readAfterWrite).toBe(0);
  });

  it('legacy hold (no spendDecisionId): consume / replay unchanged', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const ledger = new ReadingEntitlementLedger(store);
    const first = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-1', operationId: op(1), atMs: T0 });
    expect(first).toEqual({ ok: true, holdId: holdIdOf(A, 'src-1') });
    const replay = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-1', operationId: op(1), atMs: T0 });
    expect(replay).toEqual({ ok: true, holdId: holdIdOf(A, 'src-1') });
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(1);
    expect(store.docs.get(`${RC.holds}/${holdIdOf(A, 'src-1')}`)).not.toHaveProperty('spendDecisionId');
    expect(store.readAfterWrite).toBe(0);
  });
});

describe('D-211 RC-2 — bind', () => {
  it('orchestrator hold is never bound to another operation (no write)', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const { holdId } = await orchestratorHold(store, op(2));
    const before = snapshot(store);
    await new ReadingEntitlementLedger(store).bind(holdId, op(7));
    expect(lastCommit(store)).toEqual([]);
    expect(snapshot(store)).toBe(before);
    expect(store.docs.get(`${RC.byOperation}/${op(7)}`)).toBeUndefined();
    expect(store.readAfterWrite).toBe(0);
  });

  it('legacy held hold (no spendDecisionId) binds exactly as before', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const ledger = new ReadingEntitlementLedger(store);
    const consumed = await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-1', operationId: op(1), atMs: T0 });
    expect(consumed.ok).toBe(true);
    const holdId = holdIdOf(A, 'src-1');
    await ledger.bind(holdId, op(1));
    expect(lastCommit(store).map((w) => w.path)).toEqual([
      `${RC.holds}/${holdId}`, `${RC.byOperation}/${op(1)}`, `${RC.open}/${readingDocId(A)}`,
    ]);
    expect(store.docs.get(`${RC.byOperation}/${op(1)}`)).toEqual({ holdId, ownerUserId: A });
    expect(store.docs.get(`${RC.open}/${readingDocId(A)}`)).toEqual({ items: [] });
    expect(store.readAfterWrite).toBe(0);
  });
});

describe('D-211 RC-3 — restoreHold', () => {
  it('restoreByOperation / restoreBySource never refund an orchestrator hold (false, no write)', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const { decisionId } = await orchestratorHold(store, op(2));
    const before = snapshot(store);
    const ledger = new ReadingEntitlementLedger(store);
    expect(await ledger.restoreByOperation(A, op(2))).toBe(false);
    expect(lastCommit(store)).toEqual([]);
    // The orchestrator source namespace is refused by restoreBySource too.
    expect(await ledger.restoreBySource(A, `spend-decision:${decisionId}`)).toBe(false);
    expect(lastCommit(store)).toEqual([]);
    expect(snapshot(store)).toBe(before);
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(1);
    expect(store.readAfterWrite).toBe(0);
  });

  it('the orchestrator release still returns its own hold (adapter path unaffected)', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const { decisionId, holdId } = await orchestratorHold(store, op(2));
    const adapter = new ReadingCommerceAdapter(store);
    await store.runTransaction(async (tx) => {
      const settle = await adapter.prepareSettle(tx, {
        identityKey: A, operationId: op(2), readingKind: 'coffee', decisionId, holdRef: holdId, action: 'release', nowMs: T0,
      } as never);
      settle.apply();
    });
    expect(store.docs.get(`${RC.holds}/${holdId}`)?.state).toBe('restored');
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(2);
    expect(store.readAfterWrite).toBe(0);
  });

  it('legacy held hold (no spendDecisionId) restores exactly as before (bySource and byOperation)', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const ledger = new ReadingEntitlementLedger(store);
    await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-1', operationId: op(1), atMs: T0 });
    expect(await ledger.restoreBySource(A, 'src-1')).toBe(true);
    expect(store.docs.get(`${RC.holds}/${holdIdOf(A, 'src-1')}`)?.state).toBe('restored');
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(2);

    await ledger.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-2', operationId: op(3), atMs: T0 });
    await ledger.bind(holdIdOf(A, 'src-2'), op(3));
    expect(await ledger.restoreByOperation(A, op(3))).toBe(true);
    expect(store.docs.get(`${RC.holds}/${holdIdOf(A, 'src-2')}`)?.state).toBe('restored');
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(2);
    expect(store.readAfterWrite).toBe(0);
  });
});
