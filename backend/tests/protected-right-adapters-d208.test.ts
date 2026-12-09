/**
 * D-208 — real protected-right adapters of the spend orchestrator
 * (reading_commerce: CONDITIONAL, deep_tarot_pass: ready, fortune_pack:
 * BLOCKED). LOCAL ONLY: in-memory stores, synthetic balances (2 / 3 / 9 ...),
 * no Firestore, no emulator, no production data. The StrictStore below
 * additionally REFUSES a transactional read after a write (the real Firestore
 * rule); MemoryDocumentStore does not enforce that rule.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { sweepOwnerCommerceRecords } from '../src/account/owner-commerce-sweep.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import {
  createAvailableProtectedAdapters,
  createFortunePackAdapter,
  D208_PROTECTED_ORDER,
  DeepTarotPassAdapter,
  FortunePackAdapter,
  ProtectedAdapterError,
  ReadingCommerceAdapter,
  readingCommerceHoldIdFor,
} from '../src/energy/orchestrator/adapters/index.js';
import { isIssuedProtectedHold, isIssuedProtectedSettle, type ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, SpendError } from '../src/energy/orchestrator/spend-decision-model.js';
import { createSpendOrchestrator, type EnergyCostTable } from '../src/energy/orchestrator/spend-orchestrator.js';
import { DEEP_TAROT_PASS_OP_WINDOW_MS, DeepTarotPassLedger, passDocId, passOpKey } from '../src/reading/deep-tarot-passes.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { READING_ENTITLEMENT_COLLECTIONS as RC, ReadingEntitlementLedger } from '../src/reading/reading-entitlement-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-221 Z2 — the owner-commerce sweep now takes the review identity doc id from a port bound by the
// composition root (unbound → ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds
// or asserts reviewer documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const A = 'sub:adapter-owner-a';
const B = 'sub:adapter-owner-b';
const T0 = Date.parse('2026-12-09T09:00:00Z');
const op = (n: number) => n.toString(16).padStart(32, 'a');

// ---------------------------------------------------------------- strict in-memory store

type Doc = Record<string, unknown>;

/** Serialized buffered transactions; a tx.get after any tx write throws (Firestore rule). */
class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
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
    const self = this;
    return {
      doc: (id: string) => self.ref(`${name}/${id}`),
      where(field: string, _op: '==', value: unknown) {
        return {
          async get() {
            const docs = [...self.docs.entries()]
              .filter(([p, d]) => p.startsWith(`${name}/`) && p.indexOf('/', name.length + 1) < 0 && d[field] === value)
              .map(([p]) => ({ ref: self.ref(p), data: () => structuredClone(self.docs.get(p)) }));
            return { docs };
          },
        };
      },
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const pending = new Map<string, Doc | null>();
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (ref) => {
        if (this.strict && pending.size > 0) throw new Error('read_after_write');
        const data = this.docs.get(path(ref));
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
      set: (ref, data) => { pending.set(path(ref), structuredClone(data)); },
      update: (ref, data) => {
        const current = pending.has(path(ref)) ? pending.get(path(ref)) : this.docs.get(path(ref));
        if (!current) throw new Error('document_missing');
        pending.set(path(ref), { ...current, ...structuredClone(data) });
      },
      delete: (ref) => { pending.set(path(ref), null); },
    };
    const result = await fn(tx);
    for (const [p, d] of pending) {
      if (d === null) this.docs.delete(p);
      else this.docs.set(p, d);
    }
    return result;
  }
}

const snapshot = (store: { docs: Map<string, Doc> }) => JSON.stringify([...store.docs.entries()].sort());
const keysIn = (store: { docs: Map<string, Doc> }, collection: string) =>
  [...store.docs.keys()].filter((k) => k.startsWith(`${collection}/`));

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof SpendError) return e.code;
    if (e instanceof ProtectedAdapterError) return `adapter:${e.code}`;
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------- reading_commerce helpers

function seedCommerce(store: { docs: Map<string, Doc> }, owner: string, coffee: number, lots: Doc[]) {
  const rid = readingDocId(owner);
  store.docs.set(`${RC.balances}/${rid}`, { coffee, palm: 0, coffeePurchases: lots.length, palmPurchases: 0 });
  store.docs.set(`${RC.lots}/${rid}`, { items: lots });
}

const lot = (purchaseId: string, remaining: number, units: number, refunded = false) =>
  ({ purchaseId, feature: 'coffee', remaining, units, refunded });

function commerceInput(owner: string, operationId: string, nowMs = T0) {
  return { identityKey: owner, operationId, readingKind: 'coffee', decisionId: decisionIdFor(owner, operationId), nowMs };
}

async function reserveVia(store: FirestoreLike, adapter: ProtectedRightAdapter, input: ReturnType<typeof commerceInput>) {
  return store.runTransaction(async (tx) => {
    const hold = await adapter.prepareReserve(tx, input);
    if (hold) {
      expect(isIssuedProtectedHold(hold)).toBe(true);
      hold.apply();
    }
    return hold ? hold.holdRef : null;
  });
}

async function settleVia(
  store: FirestoreLike,
  adapter: ProtectedRightAdapter,
  input: ReturnType<typeof commerceInput>,
  holdRef: string,
  action: 'commit' | 'release',
) {
  return store.runTransaction(async (tx) => {
    const settle = await adapter.prepareSettle(tx, { ...input, holdRef, action });
    expect(isIssuedProtectedSettle(settle)).toBe(true);
    settle.apply();
  });
}

describe('D-208 reading_commerce adapter (CONDITIONAL, coffee only)', () => {
  it('reserve: balance-1, oldest lot, held hold + BY_OPERATION, NO open item; all reads before writes', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 3, [lot('p-old', 1, 1), lot('p-new', 2, 2)]);
    const adapter = new ReadingCommerceAdapter(store);
    const input = commerceInput(A, op(1));
    const holdRef = await reserveVia(store, adapter, input);
    const holdId = readingCommerceHoldIdFor(A, input.decisionId);
    expect(holdRef).toBe(holdId);
    const rid = readingDocId(A);
    expect(store.docs.get(`${RC.balances}/${rid}`)?.coffee).toBe(2);
    expect((store.docs.get(`${RC.lots}/${rid}`)?.items as Doc[]).map((l) => l.remaining)).toEqual([0, 2]);
    const hold = store.docs.get(`${RC.holds}/${holdId}`);
    expect(hold).toMatchObject({ ownerUserId: A, feature: 'coffee', operationId: op(1), state: 'held', purchaseId: 'p-old' });
    expect(store.docs.get(`${RC.byOperation}/${op(1)}`)).toEqual({ holdId, ownerUserId: A });
    expect(keysIn(store, RC.open)).toEqual([]);
    expect(await adapter.getHolding(A, 'coffee')).toBe(2);
  });

  it('balance parity with the legacy consume + bind (same balance / lots result)', async () => {
    const legacyStore = new MemoryDocumentStore();
    const adapterStore = new StrictStore();
    for (const s of [legacyStore, adapterStore]) seedCommerce(s, A, 2, [lot('p1', 2, 2)]);
    const legacy = new ReadingEntitlementLedger(legacyStore);
    const consumed = await legacy.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-req-1', operationId: op(2), atMs: T0 });
    expect(consumed.ok).toBe(true);
    await legacy.bind((consumed as { holdId: string }).holdId, op(2));
    await reserveVia(adapterStore, new ReadingCommerceAdapter(adapterStore), commerceInput(A, op(2)));
    const rid = readingDocId(A);
    for (const c of [RC.balances, RC.lots]) {
      expect(adapterStore.docs.get(`${c}/${rid}`)).toEqual(legacyStore.docs.get(`${c}/${rid}`));
    }
  });

  it('no coffee credit → null (nothing written); palm / tarot → unsupported', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 0, []);
    const adapter = new ReadingCommerceAdapter(store);
    const before = snapshot(store);
    expect(await reserveVia(store, adapter, commerceInput(A, op(3)))).toBeNull();
    expect(snapshot(store)).toBe(before);
    expect(adapter.supports('coffee')).toBe(true);
    expect(adapter.supports('palm')).toBe(false);
    expect(adapter.supports('tarot')).toBe(false);
    seedCommerce(store, A, 3, [lot('p1', 3, 3)]);
    expect(await reserveVia(store, adapter, { ...commerceInput(A, op(3)), readingKind: 'tarot' })).toBeNull();
    expect(await reserveVia(store, adapter, { ...commerceInput(A, op(3)), readingKind: 'palm' })).toBeNull();
  });

  it('an existing BY_OPERATION record or hold (legacy route) → corrupt_state, nothing written', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 3, [lot('p1', 3, 3)]);
    store.docs.set(`${RC.byOperation}/${op(4)}`, { holdId: 'legacy', ownerUserId: A });
    const adapter = new ReadingCommerceAdapter(store);
    let before = snapshot(store);
    expect(await code(reserveVia(store, adapter, commerceInput(A, op(4))))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
    // Another owner's pointer for the same operation id: also refused.
    store.docs.set(`${RC.byOperation}/${op(4)}`, { holdId: 'legacy', ownerUserId: B });
    expect(await code(reserveVia(store, adapter, commerceInput(A, op(4))))).toBe('corrupt_state');
    store.docs.delete(`${RC.byOperation}/${op(4)}`);
    const input = commerceInput(A, op(4));
    store.docs.set(`${RC.holds}/${readingCommerceHoldIdFor(A, input.decisionId)}`, { ownerUserId: A, state: 'held' });
    before = snapshot(store);
    expect(await code(reserveVia(store, adapter, input))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
  });

  it('commit: hold stays held, reading_completed event; settle checks owner / feature / op / holdRef', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const adapter = new ReadingCommerceAdapter(store);
    const input = commerceInput(A, op(5));
    const holdRef = (await reserveVia(store, adapter, input)) as string;
    const before = snapshot(store);
    // Mismatches → corrupt_state, nothing written.
    expect(await code(settleVia(store, adapter, input, 'f'.repeat(64), 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, { ...input, identityKey: B }, holdRef, 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, { ...input, operationId: op(6) }, holdRef, 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, { ...input, readingKind: 'palm' }, holdRef, 'commit'))).toBe('corrupt_state');
    const holdPath = `${RC.holds}/${holdRef}`;
    const hold = store.docs.get(holdPath) as Doc;
    store.docs.set(holdPath, { ...hold, feature: 'palm' });
    expect(await code(settleVia(store, adapter, input, holdRef, 'commit'))).toBe('corrupt_state');
    store.docs.set(holdPath, { ...hold, ownerUserId: B });
    expect(await code(settleVia(store, adapter, input, holdRef, 'commit'))).toBe('corrupt_state');
    store.docs.set(holdPath, hold);
    expect(snapshot(store)).toBe(before);

    await settleVia(store, adapter, input, holdRef, 'commit');
    expect(store.docs.get(holdPath)?.state).toBe('held');
    expect(store.docs.get(`${RC.events}/${readingDocId(`completed:${op(5)}`)}`)).toMatchObject({ name: 'reading_completed', atMs: T0 });
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(1);
  });

  it('release: lot + balance back (restored); a store-refunded lot forfeits the unit', async () => {
    const store = new StrictStore();
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    const adapter = new ReadingCommerceAdapter(store);
    const input = commerceInput(A, op(7));
    const holdRef = (await reserveVia(store, adapter, input)) as string;
    await settleVia(store, adapter, input, holdRef, 'release');
    const rid = readingDocId(A);
    expect(store.docs.get(`${RC.balances}/${rid}`)?.coffee).toBe(2);
    expect((store.docs.get(`${RC.lots}/${rid}`)?.items as Doc[])[0].remaining).toBe(2);
    expect(store.docs.get(`${RC.holds}/${holdRef}`)?.state).toBe('restored');
    // A second settle of a non-held hold → corrupt_state (never a second refund).
    expect(await code(settleVia(store, adapter, input, holdRef, 'release'))).toBe('corrupt_state');

    // Refunded purchase: reserve, store refund marks the lot refunded, release forfeits.
    const input2 = commerceInput(A, op(8));
    const holdRef2 = (await reserveVia(store, adapter, input2)) as string;
    const lots = store.docs.get(`${RC.lots}/${rid}`)?.items as Doc[];
    store.docs.set(`${RC.lots}/${rid}`, { items: lots.map((l) => ({ ...l, remaining: 0, refunded: true })) });
    store.docs.set(`${RC.balances}/${rid}`, { ...store.docs.get(`${RC.balances}/${rid}`), coffee: 0 });
    await settleVia(store, adapter, input2, holdRef2, 'release');
    expect(store.docs.get(`${RC.holds}/${holdRef2}`)?.state).toBe('forfeited');
    expect(store.docs.get(`${RC.balances}/${rid}`)?.coffee).toBe(0);
  });

  it('R5 fixed (D-209): bind / restoreHold read before write (strict store now accepts; MemoryDocumentStore unchanged)', async () => {
    // D-209 R5 narrow fix: every read before the first write. The pre-fix
    // failure (positive control) is pinned in reading-entitlement-r5-d209.test.ts.
    const strict = new StrictStore();
    seedCommerce(strict, A, 2, [lot('p1', 2, 2)]);
    const legacyStrict = new ReadingEntitlementLedger(strict);
    const consumed = await legacyStrict.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-req-r5', operationId: op(9), atMs: T0 });
    expect(consumed.ok).toBe(true);
    const holdId = (consumed as { holdId: string }).holdId;
    expect(await code(legacyStrict.bind(holdId, op(9)))).toBe('ok');
    expect(strict.docs.get(`${RC.byOperation}/${op(9)}`)).toEqual({ holdId, ownerUserId: A });
    expect(await code(legacyStrict.restoreBySource(A, 'src-req-r5'))).toBe('ok');
    expect(strict.docs.get(`${RC.holds}/${holdId}`)?.state).toBe('restored');
    expect(strict.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(2);

    const memory = new MemoryDocumentStore();
    seedCommerce(memory, A, 2, [lot('p1', 2, 2)]);
    const legacyMemory = new ReadingEntitlementLedger(memory);
    const c2 = await legacyMemory.consume({ ownerUserId: A, feature: 'coffee', sourceRequestId: 'src-req-r5', operationId: op(9), atMs: T0 });
    expect(await code(legacyMemory.bind((c2 as { holdId: string }).holdId, op(9)))).toBe('ok');
    expect(await legacyMemory.restoreBySource(A, 'src-req-r5')).toBe(true);
  });

  it('account deletion: the existing owner-commerce sweep removes every adapter record', async () => {
    const store = new StrictStore(false);
    seedCommerce(store, A, 2, [lot('p1', 2, 2)]);
    seedCommerce(store, B, 2, [lot('pb', 2, 2)]);
    const adapter = new ReadingCommerceAdapter(store);
    const a = commerceInput(A, op(10));
    const holdA = (await reserveVia(store, adapter, a)) as string;
    const holdB = (await reserveVia(store, adapter, commerceInput(B, op(11)))) as string;
    await sweepOwnerCommerceRecords(store, A, () => T0);
    const ridA = readingDocId(A);
    for (const path of [`${RC.holds}/${holdA}`, `${RC.byOperation}/${op(10)}`, `${RC.balances}/${ridA}`, `${RC.lots}/${ridA}`]) {
      expect(store.docs.has(path), path).toBe(false);
    }
    // Owner B untouched.
    expect(store.docs.has(`${RC.holds}/${holdB}`)).toBe(true);
    expect(store.docs.has(`${RC.byOperation}/${op(11)}`)).toBe(true);
    expect(store.docs.get(`${RC.balances}/${readingDocId(B)}`)?.coffee).toBe(1);
  });
});

// ---------------------------------------------------------------- deep_tarot_pass

function tarotInput(owner: string, operationId: string, nowMs: number) {
  return { identityKey: owner, operationId, readingKind: 'tarot', decisionId: decisionIdFor(owner, operationId), nowMs };
}

function cloneInto(from: { docs: Map<string, Doc> }, to: { docs: Map<string, Doc> }) {
  for (const [k, v] of from.docs) to.docs.set(k, structuredClone(v));
}

async function seedPasses(store: FirestoreLike, owner: string, sourceBalance: number) {
  await new DeepTarotPassLedger(store).grantFromSnapshot({
    identityKey: owner, migrationId: 'synthetic-migration', sourceBalance, snapshotAtMs: T0 - 1_000, nowMs: T0 - 1_000,
  });
}

const passPath = (owner: string) => `deepTarotPasses/${passDocId(owner)}`;

describe('D-208 deep_tarot_pass adapter (tarot only)', () => {
  it('reserve / commit / release parity with DeepTarotPassLedger (same ledger document), incl. lazy release sweep', async () => {
    const legacyStore = new MemoryDocumentStore();
    await seedPasses(legacyStore, A, 60); // synthetic: 3 passes
    const legacy = new DeepTarotPassLedger(legacyStore);
    // Abandoned legacy hold (stale after the window) so the sweep runs on both sides.
    await legacy.reserve(A, 'legacy-op-stale', T0);
    const adapterStore = new StrictStore();
    cloneInto(legacyStore, adapterStore);
    const adapter = new DeepTarotPassAdapter(adapterStore);

    const t1 = T0 + DEEP_TAROT_PASS_OP_WINDOW_MS + 1;
    await legacy.reserve(A, op(20), t1);
    const holdRef = (await reserveVia(adapterStore, adapter, tarotInput(A, op(20), t1))) as string;
    expect(holdRef).toBe(passOpKey(op(20)));
    expect(adapterStore.docs.get(passPath(A))).toEqual(legacyStore.docs.get(passPath(A)));

    const t2 = t1 + 1_000;
    await legacy.consume(A, passOpKey(op(20)), t2);
    await settleVia(adapterStore, adapter, tarotInput(A, op(20), t2), holdRef, 'commit');
    expect(adapterStore.docs.get(passPath(A))).toEqual(legacyStore.docs.get(passPath(A)));

    await legacy.reserve(A, op(21), t2);
    const h21 = (await reserveVia(adapterStore, adapter, tarotInput(A, op(21), t2))) as string;
    await legacy.release(A, passOpKey(op(21)), null, t2 + 5);
    await settleVia(adapterStore, adapter, tarotInput(A, op(21), t2 + 5), h21, 'release');
    expect(adapterStore.docs.get(passPath(A))).toEqual(legacyStore.docs.get(passPath(A)));
    expect(await adapter.getHolding(A, 'tarot')).toBe((await legacy.balance(A, Date.now())).available);
  });

  it('commit after the window (lazily released): a pass is charged (parity); none left → unpaid_delivery, no write', async () => {
    const legacyStore = new MemoryDocumentStore();
    await seedPasses(legacyStore, A, 40); // synthetic: 2 passes
    const adapterStore = new StrictStore();
    cloneInto(legacyStore, adapterStore);
    const legacy = new DeepTarotPassLedger(legacyStore);
    const adapter = new DeepTarotPassAdapter(adapterStore);
    await legacy.reserve(A, op(22), T0);
    const h22 = (await reserveVia(adapterStore, adapter, tarotInput(A, op(22), T0))) as string;
    const late = T0 + DEEP_TAROT_PASS_OP_WINDOW_MS + 5;
    // Another operation's reservation sweeps op 22 back (lazy release).
    await legacy.reserve(A, op(23), late);
    await reserveVia(adapterStore, adapter, tarotInput(A, op(23), late));
    expect(adapterStore.docs.get(passPath(A))).toEqual(legacyStore.docs.get(passPath(A)));
    expect(await legacy.consume(A, passOpKey(op(22)), late + 1)).toBe(true);
    await settleVia(adapterStore, adapter, tarotInput(A, op(22), late + 1), h22, 'commit');
    expect(adapterStore.docs.get(passPath(A))).toEqual(legacyStore.docs.get(passPath(A)));

    // No pass left: op 23 held; a fresh op 24 reserved earlier is swept and then delivered late.
    const store = new StrictStore();
    await seedPasses(store, B, 20); // 1 pass
    const a2 = new DeepTarotPassAdapter(store);
    const h24 = (await reserveVia(store, a2, tarotInput(B, op(24), T0))) as string;
    const later = T0 + DEEP_TAROT_PASS_OP_WINDOW_MS + 5;
    await reserveVia(store, a2, tarotInput(B, op(25), later)); // sweeps op 24, takes the returned pass
    const before = snapshot(store);
    expect(await code(settleVia(store, a2, tarotInput(B, op(24), later + 1), h24, 'commit'))).toBe('adapter:unpaid_delivery');
    expect(snapshot(store)).toBe(before);
    // Release of a lazily released op: nothing to return, no write.
    await settleVia(store, a2, tarotInput(B, op(24), later + 2), h24, 'release');
    expect(snapshot(store)).toBe(before);
  });

  it('an existing ops[passOpKey(operationId)] in ANY state → corrupt_state; no doc / no pass → null', async () => {
    for (const state of ['reserved', 'consumed', 'released'] as const) {
      const store = new StrictStore();
      await seedPasses(store, A, 60);
      const legacy = new DeepTarotPassLedger(store);
      await legacy.reserve(A, op(30), T0);
      if (state === 'consumed') await legacy.consume(A, passOpKey(op(30)), T0 + 1);
      if (state === 'released') await legacy.release(A, passOpKey(op(30)), null, T0 + 1);
      const before = snapshot(store);
      expect(await code(reserveVia(store, new DeepTarotPassAdapter(store), tarotInput(A, op(30), T0 + 2))), state).toBe('corrupt_state');
      expect(snapshot(store)).toBe(before);
    }
    const empty = new StrictStore();
    const adapter = new DeepTarotPassAdapter(empty);
    expect(await reserveVia(empty, adapter, tarotInput(A, op(31), T0))).toBeNull();
    await seedPasses(empty, A, 20);
    await reserveVia(empty, adapter, tarotInput(A, op(32), T0));
    const before = snapshot(empty);
    expect(await reserveVia(empty, adapter, tarotInput(A, op(33), T0 + 1))).toBeNull();
    expect(snapshot(empty)).toBe(before);
  });

  it('settle checks: wrong holdRef / missing op / consumed op / other kind → corrupt_state; supports only tarot', async () => {
    const store = new StrictStore();
    await seedPasses(store, A, 40);
    const adapter = new DeepTarotPassAdapter(store);
    const input = tarotInput(A, op(40), T0);
    const h = (await reserveVia(store, adapter, input)) as string;
    const before = snapshot(store);
    expect(await code(settleVia(store, adapter, input, passOpKey(op(41)), 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, { ...input, operationId: op(41) }, passOpKey(op(41)), 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, { ...input, identityKey: B }, h, 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, { ...input, readingKind: 'coffee' }, h, 'commit'))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
    await settleVia(store, adapter, input, h, 'commit');
    expect(await code(settleVia(store, adapter, input, h, 'commit'))).toBe('corrupt_state');
    expect(await code(settleVia(store, adapter, input, h, 'release'))).toBe('corrupt_state');
    expect(adapter.supports('tarot')).toBe(true);
    expect(adapter.supports('coffee')).toBe(false);
    expect(await reserveVia(store, adapter, { ...tarotInput(A, op(42), T0), readingKind: 'coffee' })).toBeNull();
  });

  it('account deletion: the owner-commerce sweep removes the pass document and its events', async () => {
    const store = new StrictStore(false);
    await seedPasses(store, A, 40);
    await seedPasses(store, B, 40);
    const adapter = new DeepTarotPassAdapter(store);
    await reserveVia(store, adapter, tarotInput(A, op(50), T0));
    await reserveVia(store, adapter, tarotInput(B, op(51), T0));
    await sweepOwnerCommerceRecords(store, A, () => T0);
    expect(store.docs.has(passPath(A))).toBe(false);
    const events = keysIn(store, 'deepTarotPassEvents').map((k) => store.docs.get(k)?.ledgerDocId);
    expect(events).not.toContain(passDocId(A));
    expect(events).toContain(passDocId(B));
    expect(store.docs.has(passPath(B))).toBe(true);
  });
});

// ---------------------------------------------------------------- fortune_pack (BLOCKED) + orchestrator

function seedEnergy(store: { docs: Map<string, Doc> }, identityKey: string, units: number) {
  const sourceRef = 'synthetic\0adapter-seed';
  const lotId = lotIdFor('purchase', sourceRef);
  const createdAtMs = 1_000;
  store.docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs, updatedAtMs: createdAtMs, expiresAtMs: null,
    pendingRevocation: false,
  });
  store.docs.set(`energyBalances/${balanceId(identityKey)}`, {
    schemaVersion: 1, identityKey, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs }],
    version: 1, createdAtMs, updatedAtMs: createdAtMs,
  });
}

function seedOperation(store: { docs: Map<string, Doc> }, owner: string, operationId: string, status = 'waiting') {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr', status,
    createdAtMs: T0, readyAtMs: T0 + 1, updatedAtMs: T0, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null,
    // D-210 §6: a Coffee V3 three-view operation (safe kind evidence).
    coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
}

/** D-210 §6: SYNTHETIC kind evidence, accepted by the production factory ONLY in the test runner context. */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

/** Test stand-in for the BLOCKED fortune pack: never consulted (not in the order, supports nothing). */
const fortuneStandIn: ProtectedRightAdapter = Object.freeze({
  adapterId: 'fortune_pack' as const,
  supports: () => false,
  prepareReserve: async () => { throw new Error('fortune_stand_in_called'); },
  prepareSettle: async () => { throw new Error('fortune_stand_in_called'); },
  getHolding: async () => 0,
});

const costTable: EnergyCostTable = { version: 'synthetic-d208', energyCost: (k) => (k === 'coffee' ? 3 : null) };

describe('D-208 fortune_pack BLOCKED + orchestrator integration (coffee)', () => {
  it('fortune_pack: factory and skeleton refuse; production orchestrator factory cannot be built with real adapters only', () => {
    expect(() => createFortunePackAdapter()).toThrow(ProtectedAdapterError);
    expect(() => new FortunePackAdapter()).toThrow('fortune_pack_blocked');
    const store = new StrictStore();
    const clock = { now: () => new Date(T0) };
    let failure: unknown;
    try {
      createSpendOrchestrator(store, clock, {
        energyLedger: new FirestoreEnergyLedger(store, clock), costTable, weeklyFreeKinds: new Set(['coffee']),
        adapters: createAvailableProtectedAdapters(store), protectedOrder: D208_PROTECTED_ORDER,
      });
    } catch (e) {
      failure = e;
    }
    expect(failure).toBeInstanceOf(SpendError);
    expect((failure as SpendError).code).toBe('adapters_not_configured');
  });

  it('coffee order: first free → weekly free → reading_commerce → energy; settle through the adapter; nothing double-charged', async () => {
    const store = new StrictStore();
    const clock = { now: () => new Date(T0) };
    seedCommerce(store, A, 1, [lot('p1', 1, 1)]);
    seedEnergy(store, A, 9);
    const [commerce, deep] = createAvailableProtectedAdapters(store);
    const port = createSpendOrchestrator(store, clock, {
      energyLedger: new FirestoreEnergyLedger(store, clock), costTable, weeklyFreeKinds: new Set(['coffee']),
      adapters: [commerce, deep, fortuneStandIn], protectedOrder: D208_PROTECTED_ORDER,
      firstFreePolicy: 'oncePerAccountPilot', operationKindEvidence: coffeeV3Evidence,
    });
    const kinds: string[] = [];
    for (let i = 60; i < 64; i += 1) {
      seedOperation(store, A, op(i));
      const r = await port.reserve({ identityKey: A }, { operationId: op(i) });
      kinds.push(r.kind);
      // D-209 D: commit only once the reading was delivered.
      seedOperation(store, A, op(i), 'ready');
      await port.commit({ identityKey: A, operationId: op(i) });
    }
    expect(kinds).toEqual(['first_free', 'weekly_free', 'protected', 'energy']);
    const rid = readingDocId(A);
    expect(store.docs.get(`${RC.balances}/${rid}`)?.coffee).toBe(0);
    const holdId = readingCommerceHoldIdFor(A, decisionIdFor(A, op(62)));
    expect(store.docs.get(`${RC.holds}/${holdId}`)?.state).toBe('held');
    expect(store.docs.get(`spendDecisions/${decisionIdFor(A, op(62))}`)).toMatchObject({
      kind: 'protected', adapterId: 'reading_commerce', ref: holdId, state: 'committed',
    });
    expect(store.docs.get(`energyBalances/${balanceId(A)}`)?.available).toBe(6);
    expect(keysIn(store, RC.open)).toEqual([]);
  });

  it('release through the orchestrator returns the commerce credit; legacy BY_OPERATION → corrupt_state, nothing written', async () => {
    const store = new StrictStore();
    const clock = { now: () => new Date(T0) };
    seedCommerce(store, A, 1, [lot('p1', 1, 1)]);
    const [commerce, deep] = createAvailableProtectedAdapters(store);
    const port = createSpendOrchestrator(store, clock, {
      energyLedger: new FirestoreEnergyLedger(store, clock), costTable, weeklyFreeKinds: new Set(),
      adapters: [commerce, deep, fortuneStandIn], protectedOrder: D208_PROTECTED_ORDER,
      operationKindEvidence: coffeeV3Evidence,
    });
    seedOperation(store, A, op(70));
    expect((await port.reserve({ identityKey: A }, { operationId: op(70) })).kind).toBe('protected');
    await port.release({ identityKey: A, operationId: op(70) });
    expect(store.docs.get(`${RC.balances}/${readingDocId(A)}`)?.coffee).toBe(1);
    expect(store.docs.get(`${RC.holds}/${readingCommerceHoldIdFor(A, decisionIdFor(A, op(70)))}`)?.state).toBe('restored');

    seedOperation(store, A, op(71));
    store.docs.set(`${RC.byOperation}/${op(71)}`, { holdId: 'legacy-hold', ownerUserId: A });
    const before = snapshot(store);
    expect(await code(port.reserve({ identityKey: A }, { operationId: op(71) }))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
  });

  it('tarot is not bindable this round (no server reading operation) and gets no free right', () => {
    const store = new StrictStore();
    const clock = { now: () => new Date(T0) };
    const [commerce, deep] = createAvailableProtectedAdapters(store);
    expect(() => createSpendOrchestrator(store, clock, {
      energyLedger: new FirestoreEnergyLedger(store, clock), costTable, weeklyFreeKinds: new Set(['tarot']),
      adapters: [commerce, deep, fortuneStandIn], protectedOrder: D208_PROTECTED_ORDER,
    })).toThrow(SpendError);
    expect(D208_PROTECTED_ORDER.tarot).toEqual(['deep_tarot_pass']);
    expect(D208_PROTECTED_ORDER.coffee).toEqual(['reading_commerce']);
    expect(deep.supports('tarot')).toBe(true);
    expect(commerce.supports('tarot')).toBe(false);
  });
});

describe('D-208 adapter static guards', () => {
  it('only ./adapters/ imports the adapter minting functions; adapters are LF, routed only by the composition root (PO FIX 20), never import reading-credit-ledger', () => {
    const src = fileURLToPath(new URL('../src/', import.meta.url));
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts')) files.push(full);
      }
    };
    walk(src);
    const adaptersDir = join(src, 'energy', 'orchestrator', 'adapters');
    const root = join(src, 'index.ts');
    for (const file of files) {
      const source = readFileSync(file, 'utf8');
      const mints = /\bissueAdapter(Hold|Settle)\b/.test(source);
      const owner = file.endsWith(join('orchestrator', 'protected-right-adapter.ts')) || file.startsWith(adaptersDir);
      if (mints) expect(owner, file).toBe(true);
      if (file === root) {
        // The composition root imports exactly the coffee spend adapter factory, once.
        expect(source.match(/orchestrator\/adapters/g), file).toHaveLength(1);
        expect(source).toMatch(/^import \{ createCoffeeSpendProtectedAdapters \} from '\.\/energy\/orchestrator\/adapters\/index\.js';$/m);
        expect(source.match(/\bcreateCoffeeSpendProtectedAdapters\b/g)).toHaveLength(2);
      } else if (!file.startsWith(adaptersDir)) {
        expect(source, file).not.toMatch(/orchestrator\/adapters/);
      }
    }
    for (const name of readdirSync(adaptersDir)) {
      const source = readFileSync(join(adaptersDir, name), 'utf8');
      expect(source.includes('\r\n'), name).toBe(false);
      expect(source, name).not.toMatch(/from\s+'[^']*(routes|reading-flow|reading-credit-ledger|billing\/fortune-pack)[^']*'/);
      expect(source, name).not.toMatch(/new\s+Firestore\b|@google-cloud\//);
    }
  });
});
