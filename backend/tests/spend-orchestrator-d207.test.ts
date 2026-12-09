/**
 * D-207 — spend orchestrator (LOCAL infrastructure, not routed, not wired to
 * any reading flow or existing economy mechanism).
 *
 * D-208 adaptation (no relaxation): the client body is `{ operationId }` only;
 * every reservation is bound to a seeded, server-shaped `readingOperations`
 * document; tarot has no server-created operation and is refused; the weekly
 * scope is coffee only; held handling is not on the user port (held states
 * are seeded as data to keep the user-facing held invariants covered).
 *
 * All amounts / costs are SYNTHETIC (3 / 7 / 11 / 13 ...), not product values.
 * Energy is seeded as strictly valid ledger documents (no store / SSV
 * verifier is involved). MemoryDocumentStore and the FakeFirestore below
 * serialize transactions: they prove atomicity of one transaction (buffered
 * writes, nothing on throw) but NOT real Firestore behaviour (no emulator,
 * no production).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Firestore } from '@google-cloud/firestore';
import { FirestoreAccountDeletionRepository } from '../src/account/account-deletion.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { CommerceSweepStore } from '../src/account/owner-commerce-sweep.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { EnergyLedgerError } from '../src/energy/energy-ledger-errors.js';
import {
  balanceId,
  ENERGY_CONSUMPTION_PRIORITY,
  lotIdFor,
  reservationIdFor,
  sourceRefHashFor,
} from '../src/energy/energy-ledger-model.js';
import {
  createSpendOrchestrator,
  createSyntheticSpendOrchestrator as createSyntheticBase,
  type EnergyCostTable,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import {
  decisionIdFor,
  firstFreeIdFor,
  SpendError,
  weeklyFreeIdFor,
} from '../src/energy/orchestrator/spend-decision-model.js';
import {
  SyntheticProtectedRightAdapter,
  type ProtectedRightAdapter,
} from '../src/energy/orchestrator/protected-right-adapter.js';
import { sweepOwnerSpendRecords } from '../src/energy/orchestrator/spend-owner-sweep.js';
import { bindReviewIdentityDocId } from '../src/account/review-identity-port.js';

// D-222 (D-221 Z2 follow-up, same pattern as protected-right-adapters-d208) — the owner-commerce
// sweep takes the review identity doc id from a port bound by the composition root (unbound →
// ReviewIdentityPortUnbound). TEST-ONLY binding: this file never seeds or asserts reviewer
// documents, so any deterministic non-empty id keeps the sweep assertions intact.
bindReviewIdentityDocId((identityKey: string) => `test-review-doc-${identityKey.length}`);

const A = 'sub:spend-owner-a';
const B = 'sub:spend-owner-b';
/** Wednesday 2026-12-09 12:00 Istanbul. */
const WED = Date.parse('2026-12-09T09:00:00Z');

type AnyStore = FirestoreLike & { docs: Map<string, Record<string, unknown>> };

function mutableClock(start = WED) {
  let t = start;
  return { now: () => new Date(t), set: (v: number) => { t = v; }, tick: (d: number) => { t += d; } };
}

/**
 * D-210 §6: SYNTHETIC kind evidence (test runner context only) — the rule a
 * PO-approved LIS-boundary helper would implement: Coffee V3 three-view only.
 * Retired four-view and legacy / V2 operations have NO evidence.
 */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;
const createSyntheticSpendOrchestrator: typeof createSyntheticBase = (store, clock, deps) =>
  createSyntheticBase(store, clock, { operationKindEvidence: coffeeV3Evidence, ...deps });

/** Server-format reading operation id (32 lowercase hex) of a test label. */
const op = (label: string) => createHash('sha256').update(`synthetic-op\0${label}`).digest('hex').slice(0, 32);

/** SYNTHETIC server-shaped reading operation (operation-model schema), status `waiting`. */
function seedOp(
  store: AnyStore,
  owner: string,
  label: string,
  opts: { type?: string; status?: string; capture?: string | null } = {},
) {
  const operationId = op(label);
  const type = opts.type ?? 'coffee';
  // D-210 §6: a coffee fixture is a Coffee V3 three-view operation unless stated otherwise.
  const capture = opts.capture === undefined ? (type === 'coffee' ? COFFEE_V3_CAPTURE_CONTRACT : null) : opts.capture;
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: type, language: 'tr',
    status: opts.status ?? 'waiting', createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000,
    sourceRequestId: `synthetic-src-${label}`, resultId: null, failureCode: null, acceleratedAtMs: null,
    gemDebitId: null, executionStartedAtMs: null, executionMode: 'durable', coffeeIntention: null,
    coffeeInputContract: null, ...(capture ? { coffeeCaptureContract: capture } : {}),
  });
  return operationId;
}

/**
 * D-209 D: commit only when the operation is `ready`, release only while it is
 * `waiting` / `failed`. Fixture step that moves the SYNTHETIC operation on.
 */
function setStatus(store: AnyStore, label: string, status: 'waiting' | 'ready' | 'failed' | 'processing') {
  const path = `readingOperations/${op(label)}`;
  store.docs.set(path, {
    ...store.docs.get(path)!, status, resultId: status === 'ready' ? `synthetic-result-${label}` : null,
  });
}

/** SYNTHETIC energy: one strictly valid purchase lot + balance (no verifier involved). */
function seedEnergy(store: AnyStore, identityKey: string, units: number, ref = 'seed-lot') {
  const sourceRef = `synthetic\0${ref}`;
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
  return lotId;
}

const costs: Record<string, number> = { coffee: 3, tarot: 7, palm: 11 };
const costTable = (version = 'synthetic-v1'): EnergyCostTable => ({
  version,
  energyCost: (kind) => costs[kind] ?? null,
});

function setup(opts: {
  store?: AnyStore;
  weekly?: string[];
  eligible?: boolean;
  adapters?: (store: AnyStore) => ProtectedRightAdapter[];
  order?: Record<string, Array<'fortune_pack' | 'reading_commerce' | 'deep_tarot_pass'>>;
  version?: string;
  clock?: ReturnType<typeof mutableClock>;
} = {}) {
  const store = opts.store ?? (new MemoryDocumentStore() as AnyStore);
  const clock = opts.clock ?? mutableClock();
  const ledger = new FirestoreEnergyLedger(store, clock);
  const fortune = new SyntheticProtectedRightAdapter('fortune_pack', store, 'syntheticFortune', new Set(['coffee']));
  const commerce = new SyntheticProtectedRightAdapter('reading_commerce', store, 'syntheticCommerce', new Set(['coffee']));
  const deep = new SyntheticProtectedRightAdapter('deep_tarot_pass', store, 'syntheticDeep', new Set(['tarot']));
  const orchestrator = createSyntheticSpendOrchestrator(store, clock, {
    energyLedger: ledger,
    costTable: costTable(opts.version),
    weeklyFreeKinds: new Set(opts.weekly ?? []),
    adapters: opts.adapters ? opts.adapters(store) : [fortune, commerce, deep],
    protectedOrder: opts.order,
    firstFreePolicy: opts.eligible ? 'oncePerAccountPilot' : undefined,
  });
  return { store, clock, ledger, orchestrator, fortune, commerce, deep };
}

const snapshot = (store: AnyStore) => JSON.stringify([...store.docs.entries()].sort());
const countIn = (store: AnyStore, prefix: string) => [...store.docs.keys()].filter((k) => k.startsWith(`${prefix}/`)).length;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof SpendError) return e.code;
    if (e instanceof EnergyLedgerError) return `energy:${e.code}`;
    if (e instanceof AccountDeletedError) return 'account_deleted';
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

const body = (label: string) => ({ operationId: op(label) });
const at = (identityKey: string, label: string) => ({ identityKey, operationId: op(label) });
const markDeleted = (store: AnyStore, key: string) =>
  store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(key)}`, { status: 'deleting' });
/** held_unknown is not reachable through the user port (D-208): seeded as data. */
const markHeld = (store: AnyStore, key: string, label: string) => {
  const path = `spendDecisions/${decisionIdFor(key, op(label))}`;
  store.docs.set(path, { ...store.docs.get(path)!, state: 'held_unknown', heldAtMs: WED });
};

describe('D-207 spend orchestrator', () => {
  it('1 forged adapter output → invalid_source; client source / kind / amount / readingKind → invalid_input', async () => {
    const { store, ledger } = setup();
    for (const label of ['plain', 'spread', 'foreign', 'settle']) seedOp(store, A, label);
    const genuine = new SyntheticProtectedRightAdapter('fortune_pack', store, 'syntheticFortune', new Set(['coffee']));
    await genuine.grantSynthetic(A, 3);
    const rogue = (mode: 'plain' | 'spread' | 'foreign'): ProtectedRightAdapter => ({
      adapterId: 'fortune_pack',
      synthetic: true,
      supports: () => true,
      prepareReserve: async (tx, input) => {
        const hold = await genuine.prepareReserve(tx, input);
        if (mode === 'plain') return { holdRef: 'forged', apply() {} };
        if (mode === 'spread') return hold ? { ...hold } : null;
        // D-209 B tightening: a genuine hold minted for ANOTHER adapter object.
        return hold;
      },
      prepareSettle: async () => ({ apply() {} }),
      getHolding: async () => 13,
    });
    for (const mode of ['plain', 'spread', 'foreign'] as const) {
      const orchestrator = createSyntheticSpendOrchestrator(store, mutableClock(), {
        energyLedger: ledger, costTable: costTable(), weeklyFreeKinds: new Set(), adapters: [rogue(mode)],
        protectedOrder: { coffee: ['fortune_pack'] },
      });
      const before = snapshot(store);
      expect(await code(orchestrator.reserve({ identityKey: A }, body(mode))), mode).toBe('invalid_source');
      expect(snapshot(store)).toBe(before);
    }
    // Genuine hold (minted for this very adapter object), forged settlement → refused, decision stays reserved.
    const forgedSettle = Object.assign(Object.create(genuine), {
      prepareSettle: async () => ({ apply() {} }),
    }) as ProtectedRightAdapter;
    const orchestrator = createSyntheticSpendOrchestrator(store, mutableClock(), {
      energyLedger: ledger, costTable: costTable(), weeklyFreeKinds: new Set(), adapters: [forgedSettle],
      protectedOrder: { coffee: ['fortune_pack'] },
    });
    const r = await orchestrator.reserve({ identityKey: A }, body('settle'));
    expect(r).toMatchObject({ kind: 'protected', replayed: false });
    setStatus(store, 'settle', 'ready');
    const before = snapshot(store);
    // D-210 F4: a fortune_pack decision is never committed through the user port.
    expect(await code(orchestrator.commit(at(A, 'settle')))).toBe('settled_by_reading_flow');
    expect(snapshot(store)).toBe(before);
    // The forged settlement is still refused on the user-port release path.
    setStatus(store, 'settle', 'failed');
    const beforeRelease = snapshot(store);
    expect(await code(orchestrator.release(at(A, 'settle')))).toBe('invalid_source');
    expect(snapshot(store)).toBe(beforeRelease);

    // Client input: exactly { operationId } (D-208: readingKind is refused too).
    const { orchestrator: o2, store: s2 } = setup();
    seedEnergy(s2, A, 13);
    seedOp(s2, A, '1');
    const empty = snapshot(s2);
    const bad: unknown[] = [
      { ...body('1'), readingKind: 'coffee' },
      { ...body('1'), readingKind: 'tarot' },
      { ...body('1'), source: 'energy' },
      { ...body('1'), kind: 'first_free' },
      { ...body('1'), amount: 0 },
      { ...body('1'), adapterId: 'fortune_pack' },
      { ...body('1'), identityKey: B },
      { readingKind: 'coffee' },
      {},
      [body('1')],
      Object.assign(Object.create({ inherited: 1 }), body('1')),
      { operationId: 'op 1' },
      { operationId: op('1').toUpperCase() },
      { operationId: op('1').slice(1) },
      { operationId: 7 },
      null,
      op('1'),
    ];
    for (const b of bad) expect(await code(o2.reserve({ identityKey: A }, b)), JSON.stringify(b)).toBe('invalid_input');
    expect(await code(o2.reserve({ identityKey: '' }, body('1')))).toBe('invalid_input');
    expect(await code(o2.reserve({} as { identityKey: string }, body('1')))).toBe('invalid_input');
    expect(await code(o2.commit({ identityKey: A, operationId: 'op-1' }))).toBe('invalid_input');
    expect(snapshot(s2)).toBe(empty);
  });

  it('2 same operationId → same decision (replayed); different params → replay_mismatch; foreign op → not_found', async () => {
    const { store, orchestrator, ledger } = setup();
    seedEnergy(store, A, 13);
    seedOp(store, A, '1');
    const first = await orchestrator.reserve({ identityKey: A }, body('1'));
    expect(first).toEqual({ decisionId: decisionIdFor(A, op('1')), kind: 'energy', adFree: false, state: 'reserved', replayed: false });
    const before = snapshot(store);
    const again = await orchestrator.reserve({ identityKey: A }, body('1'));
    expect(again).toEqual({ ...first, replayed: true });
    expect(snapshot(store)).toBe(before);
    const other = createSyntheticSpendOrchestrator(store, mutableClock(), {
      energyLedger: ledger, costTable: costTable('synthetic-v2'), weeklyFreeKinds: new Set(), adapters: [],
      protectedOrder: {},
    });
    expect(await code(other.reserve({ identityKey: A }, body('1')))).toBe('replay_mismatch');
    expect(snapshot(store)).toBe(before);
    // Another identity cannot use A's operation id (stricter than D-207).
    seedEnergy(store, B, 11, 'seed-b');
    const withB = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: B }, body('1')))).toBe('not_found');
    expect(snapshot(store)).toBe(withB);
    seedOp(store, B, 'b1');
    expect((await orchestrator.reserve({ identityKey: B }, body('b1'))).decisionId).toBe(decisionIdFor(B, op('b1')));
  });

  it('7 kind never changes after reservation; released is terminal (no re-reserve, no new charge)', async () => {
    const { store, orchestrator, fortune, ledger } = setup({ weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    seedOp(store, A, '1');
    // Weekly right already used this week → energy.
    store.docs.set(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-07')}`, {
      schemaVersion: 1, identityKey: A, state: 'consumed', weekKey: 'W2026-12-07',
      operationId: 'op-old', decisionId: 'a'.repeat(64), updatedAtMs: 1,
    });
    const r = await orchestrator.reserve({ identityKey: A }, body('1'));
    expect(r.kind).toBe('energy');
    // Sources change afterwards: a protected right appears, the weekly right is gone.
    await fortune.grantSynthetic(A, 3);
    store.docs.delete(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-07')}`);
    expect(await orchestrator.reserve({ identityKey: A }, body('1'))).toMatchObject({ kind: 'energy', replayed: true });
    await orchestrator.release(at(A, '1'));
    const afterRelease = snapshot(store);
    const balance = await ledger.getBalance(A);
    expect(balance).toMatchObject({ available: 13, reserved: 0 });
    expect(await orchestrator.reserve({ identityKey: A }, body('1')))
      .toMatchObject({ kind: 'energy', state: 'released', replayed: true });
    expect(snapshot(store)).toBe(afterRelease);
    expect(await code(orchestrator.commit(at(A, '1')))).toBe('reservation_released');
    expect(await fortune.getHolding(A)).toBe(3);
  });

  it('8 protected right before energy; adapter order per kind; tarot cannot be bound; missing adapter fails closed', async () => {
    const { store, orchestrator, fortune, commerce, deep, ledger } = setup();
    seedEnergy(store, A, 13);
    for (const label of ['1', '2', '3', '4']) seedOp(store, A, label);
    await fortune.grantSynthetic(A, 3);
    await commerce.grantSynthetic(A, 3);
    await deep.grantSynthetic(A, 3);
    const r1 = await orchestrator.reserve({ identityKey: A }, body('1'));
    expect(r1).toMatchObject({ kind: 'protected', adFree: false });
    expect(store.docs.get(`spendDecisions/${r1.decisionId}`)?.adapterId).toBe('fortune_pack');
    expect(await ledger.getBalance(A)).toMatchObject({ available: 13, reserved: 0, version: 1 });
    expect(await fortune.getHolding(A)).toBe(2);
    expect(await commerce.getHolding(A)).toBe(3);
    // Exhaust fortune_pack → reading_commerce next.
    await orchestrator.reserve({ identityKey: A }, body('2'));
    await orchestrator.reserve({ identityKey: A }, body('3'));
    const r4 = await orchestrator.reserve({ identityKey: A }, body('4'));
    expect(store.docs.get(`spendDecisions/${r4.decisionId}`)?.adapterId).toBe('reading_commerce');
    // Tarot: no server-created tarot operation exists → a "tarot" document is
    // not a valid operation (corrupt), other kinds are unsupported; deep pass untouched.
    seedOp(store, A, 't1', { type: 'tarot' });
    seedOp(store, A, 's1', { type: 'soulmate' });
    const beforeTarot = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: A }, body('t1')))).toBe('corrupt_state');
    expect(await code(orchestrator.reserve({ identityKey: A }, body('s1')))).toBe('unsupported_reading');
    expect(snapshot(store)).toBe(beforeTarot);
    expect(await deep.getHolding(A)).toBe(3);
    expect(await ledger.getBalance(A)).toMatchObject({ available: 13, version: 1 });
    // Custom order.
    const custom = setup({ order: { coffee: ['reading_commerce', 'fortune_pack'] } });
    seedOp(custom.store, A, '1');
    await custom.fortune.grantSynthetic(A, 3);
    await custom.commerce.grantSynthetic(A, 3);
    const c1 = await custom.orchestrator.reserve({ identityKey: A }, body('1'));
    expect(custom.store.docs.get(`spendDecisions/${c1.decisionId}`)?.adapterId).toBe('reading_commerce');
    // Order names an adapter that is not configured → adapters_not_configured, nothing written.
    const missing = setup({ adapters: (s) => [new SyntheticProtectedRightAdapter('fortune_pack', s, 'syntheticFortune', new Set(['coffee']))] });
    seedEnergy(missing.store, A, 13);
    seedOp(missing.store, A, '1');
    const before = snapshot(missing.store);
    expect(await code(missing.orchestrator.reserve({ identityKey: A }, body('1')))).toBe('adapters_not_configured');
    expect(snapshot(missing.store)).toBe(before);
    // Protected commit / release go to the adapter only.
    await orchestrator.release(at(A, '1'));
    expect(await fortune.getHolding(A)).toBe(1);
    setStatus(store, '2', 'ready');
    // D-210 F4: the user port never commits a fortune_pack decision (reading-flow settlement only).
    const beforeFortuneCommit = snapshot(store);
    expect(await code(orchestrator.commit(at(A, '2')))).toBe('settled_by_reading_flow');
    expect(snapshot(store)).toBe(beforeFortuneCommit);
    expect(await fortune.getHolding(A)).toBe(1);
    setStatus(store, '4', 'ready');
    await orchestrator.commit(at(A, '4'));
    expect(await commerce.getHolding(A)).toBe(2);
    expect(await ledger.getBalance(A)).toMatchObject({ available: 13, reserved: 0, version: 1 });
  });

  it('9 insufficient energy → no decision, no event, free-right documents untouched; no source → no_spend_source', async () => {
    const { store, orchestrator, ledger } = setup({ weekly: ['coffee'], eligible: true });
    seedEnergy(store, A, 2);
    seedOp(store, A, '1');
    seedOp(store, A, '2');
    seedOp(store, A, '3');
    seedOp(store, B, 'b1');
    store.docs.set(`freeFirstReading/${firstFreeIdFor(A)}`, {
      schemaVersion: 1, identityKey: A, state: 'consumed', operationId: 'op-old', decisionId: 'b'.repeat(64), updatedAtMs: 1,
    });
    store.docs.set(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-07')}`, {
      schemaVersion: 1, identityKey: A, state: 'consumed', weekKey: 'W2026-12-07',
      operationId: 'op-old', decisionId: 'c'.repeat(64), updatedAtMs: 1,
    });
    const before = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: A }, body('1')))).toBe('insufficient_energy');
    expect(snapshot(store)).toBe(before);
    expect(countIn(store, 'spendDecisions') + countIn(store, 'spendEvents')).toBe(0);
    expect(await ledger.getBalance(A)).toEqual({ available: 2, reserved: 0, version: 1 });
    // No cost entry, no free right, no adapter → no_spend_source.
    const noCost = createSyntheticSpendOrchestrator(store, mutableClock(), {
      energyLedger: ledger, costTable: { version: 'synthetic-n', energyCost: () => null }, weeklyFreeKinds: new Set(['coffee']),
      adapters: [], protectedOrder: {}, firstFreePolicy: 'oncePerAccountPilot',
    });
    expect(await code(noCost.reserve({ identityKey: A }, body('2')))).toBe('no_spend_source');
    // Empty account.
    expect(await code(orchestrator.reserve({ identityKey: B }, body('b1')))).toBe('ok');
    const afterB = snapshot(store);
    // Invalid server cost → not_configured, nothing written.
    const broken = createSyntheticSpendOrchestrator(store, mutableClock(), {
      energyLedger: ledger, costTable: { version: 'synthetic-x', energyCost: () => 1.5 }, weeklyFreeKinds: new Set(), adapters: [],
      protectedOrder: {},
    });
    expect(await code(broken.reserve({ identityKey: A }, body('3')))).toBe('not_configured');
    expect(snapshot(store)).toBe(afterB);
    // B (new account, pilot policy) got its first free coffee; a second B op without energy → insufficient.
    expect(store.docs.get(`spendDecisions/${decisionIdFor(B, op('b1'))}`)?.kind).toBe('first_free');
    seedOp(store, B, 'b2');
    seedOp(store, B, 'b3');
    expect((await orchestrator.reserve({ identityKey: B }, body('b2'))).kind).toBe('weekly_free');
    const beforeB3 = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: B }, body('b3')))).toBe('insufficient_energy');
    expect(snapshot(store)).toBe(beforeB3);
  });

  it('10 deletion barrier: reserve / commit / release (incl. held decision) write nothing', async () => {
    const { store, orchestrator } = setup({ eligible: true });
    seedEnergy(store, A, 13);
    for (const label of ['1', '2', '3']) seedOp(store, A, label);
    await orchestrator.reserve({ identityKey: A }, body('1')); // first_free
    await orchestrator.reserve({ identityKey: A }, body('2')); // energy
    markHeld(store, A, '2');
    markDeleted(store, A);
    const before = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: A }, body('3')))).toBe('account_deleted');
    expect(await code(orchestrator.reserve({ identityKey: A }, body('1')))).toBe('account_deleted');
    expect(await code(orchestrator.commit(at(A, '1')))).toBe('account_deleted');
    expect(await code(orchestrator.release(at(A, '1')))).toBe('account_deleted');
    expect(await code(orchestrator.commit(at(A, '2')))).toBe('account_deleted');
    expect(await code(orchestrator.release(at(A, '2')))).toBe('account_deleted');
    expect(snapshot(store)).toBe(before);
    // Another owner keeps working.
    seedEnergy(store, B, 11, 'seed-b');
    seedOp(store, B, 'b1');
    expect((await orchestrator.reserve({ identityKey: B }, body('b1'))).kind).toBe('first_free');
  });

  it('10b deleteForIdentity sweeps every spend record of A (no tombstone), B untouched, idempotent', async () => {
    const db = new FakeFirestore();
    const store = db as unknown as AnyStore;
    const clock = mutableClock();
    const { orchestrator } = setup({ store, clock, eligible: true, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    seedEnergy(store, B, 11, 'seed-b');
    for (const key of [A, B]) {
      for (const label of ['1', '2', '3', 'old']) seedOp(store, key, `${key}-${label}`);
      await orchestrator.reserve({ identityKey: key }, body(`${key}-1`)); // first_free
      await orchestrator.reserve({ identityKey: key }, body(`${key}-2`)); // weekly_free
      await orchestrator.reserve({ identityKey: key }, body(`${key}-3`)); // energy
      setStatus(store, `${key}-1`, 'ready');
      await orchestrator.commit(at(key, `${key}-1`));
      // A held decision resolved by a (future) operator: seeded as data.
      const decisionId = decisionIdFor(key, op(`${key}-3`));
      db.docs.set(`spendRecoveries/${decisionId}`, {
        schemaVersion: 1, decisionId, identityKey: key, resolution: 'refund', previousState: 'held_unknown', resolvedAtMs: WED,
      });
    }
    // Last week's weekly document too.
    clock.set(WED - 7 * 86_400_000);
    await orchestrator.reserve({ identityKey: A }, body(`${A}-old`));
    clock.set(WED);
    const ownedBy = (key: string) => [...db.docs.entries()].filter(([, d]) => d.identityKey === key).map(([p]) => p);
    const spendPaths = (key: string) => ownedBy(key).filter((p) => /^(spend|freeFirst|weeklyFree)/.test(p));
    // 4 decisions + 5 events + 1 recovery + 1 first-free + 2 weekly (two weeks).
    expect(spendPaths(A).length).toBe(4 + 5 + 1 + 1 + 2);
    const bBefore = JSON.stringify(spendPaths(B).map((p) => [p, db.docs.get(p)]));

    const repo = new FirestoreAccountDeletionRepository(db as unknown as Firestore, null, null);
    const receipt = await repo.deleteForIdentity(A);
    expect(receipt.status).toBe('accepted');
    expect(spendPaths(A)).toEqual([]);
    expect(db.docs.has(`freeFirstReading/${firstFreeIdFor(A)}`)).toBe(false);
    expect(JSON.stringify(spendPaths(B).map((p) => [p, db.docs.get(p)]))).toBe(bBefore);
    // No tombstone / identity hash of A in any spend collection.
    for (const [path, data] of db.docs) {
      if (/^(spend|freeFirst|weeklyFree)/.test(path)) expect(data.identityKey).toBe(B);
    }
    // Idempotent, and no transaction without spend data.
    const tx = db.transactions;
    expect(await sweepOwnerSpendRecords(db as unknown as CommerceSweepStore, A)).toEqual({ deletedDocuments: 0 });
    expect(db.transactions).toBe(tx);
    await expect(sweepOwnerSpendRecords(db as unknown as CommerceSweepStore, ' ')).rejects.toThrow('spend_sweep_owner_required');
    // Late settlement after deletion → barrier, nothing written.
    const after = snapshot(store);
    expect(await code(orchestrator.commit(at(A, `${A}-2`)))).toBe('account_deleted');
    expect(snapshot(store)).toBe(after);
  });

  it('10c sweep failure propagates (receipt stays deleting); retry completes', async () => {
    const db = new FakeFirestore();
    const store = db as unknown as AnyStore;
    const { orchestrator } = setup({ store, eligible: true });
    seedOp(store, A, '1');
    await orchestrator.reserve({ identityKey: A }, body('1'));
    db.failCommit = (paths) => paths.some((p) => p.startsWith('spendDecisions/'));
    const repo = new FirestoreAccountDeletionRepository(db as unknown as Firestore, null, null);
    await expect(repo.deleteForIdentity(A)).rejects.toBeTruthy();
    expect(db.docs.get(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`)?.status).toBe('deleting');
    db.failCommit = null;
    expect((await repo.deleteForIdentity(A)).status).toBe('accepted');
    expect([...db.docs.values()].some((d) => d.identityKey === A)).toBe(false);
  });

  it('11 transaction failure → unavailable, no partial write; closed-transaction read → retried', async () => {
    const inner = new MemoryDocumentStore();
    let failOn: string | null = null;
    const store = Object.assign(Object.create(null), {
      docs: inner.docs,
      collection: (n: string) => inner.collection(n),
      runTransaction: <T>(fn: (tx: FirestoreTransactionLike) => Promise<T>) => inner.runTransaction((tx) => fn({
        get: (r) => tx.get(r),
        set: (r, d) => {
          if (failOn && (r as { path: string }).path.startsWith(failOn)) throw Object.assign(new Error('boom'), { code: 14 });
          return tx.set(r, d);
        },
        update: (r, d) => tx.update(r, d),
        delete: (r) => tx.delete(r),
      })),
    }) as AnyStore;
    const { orchestrator, fortune } = setup({ store, eligible: true, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    for (const label of ['1', '2', '3']) seedOp(store, A, label);
    await fortune.grantSynthetic(A, 3);
    await orchestrator.reserve({ identityKey: A }, body('1'));
    const before = snapshot(store);
    failOn = 'spendEvents/';
    expect(await code(orchestrator.reserve({ identityKey: A }, body('2')))).toBe('unavailable');
    expect(await code(orchestrator.release(at(A, '1')))).toBe('unavailable');
    expect(snapshot(store)).toBe(before);
    // D-209 D: commit needs the delivered (`ready`) operation.
    setStatus(store, '1', 'ready');
    const readyBefore = snapshot(store);
    expect(await code(orchestrator.commit(at(A, '1')))).toBe('unavailable');
    expect(snapshot(store)).toBe(readyBefore);
    setStatus(store, '1', 'waiting');
    expect(snapshot(store)).toBe(before);
    failOn = 'spendDecisions/';
    expect(await code(orchestrator.reserve({ identityKey: A }, body('3')))).toBe('unavailable');
    expect(snapshot(store)).toBe(before);
    failOn = null;

    // SDK-like runner: re-runs the callback on ABORTED (code 10). The first
    // read of the first attempt fails as "Transaction is invalid or closed".
    const inner2 = new MemoryDocumentStore();
    let attempts = 0;
    let poisoned = true;
    const retrying = Object.assign(Object.create(null), {
      docs: inner2.docs,
      collection: (n: string) => inner2.collection(n),
      async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
        for (let i = 0; i < 3; i++) {
          attempts += 1;
          try {
            return await inner2.runTransaction((tx) => fn({
              ...tx,
              get: async (r) => {
                if (poisoned) {
                  poisoned = false;
                  throw Object.assign(new Error('3 INVALID_ARGUMENT: Transaction is invalid or closed.'), { code: 3 });
                }
                return tx.get(r);
              },
              set: (r, d) => tx.set(r, d),
              update: (r, d) => tx.update(r, d),
              delete: (r) => tx.delete(r),
            }));
          } catch (error) {
            if ((error as { code?: unknown }).code !== 10) throw error;
          }
        }
        throw new Error('retries_exhausted');
      },
    }) as AnyStore;
    const r = setup({ store: retrying, eligible: true });
    seedOp(retrying, A, '1');
    const out = await r.orchestrator.reserve({ identityKey: A }, body('1'));
    expect(out).toMatchObject({ kind: 'first_free', replayed: false });
    expect(attempts).toBe(2);
    expect(countIn(retrying, 'spendDecisions')).toBe(1);
    expect(countIn(retrying, 'spendEvents')).toBe(1);
  });

  it('12 commit / release replay; held_unknown (data): no auto refund, no second spend, user port cannot settle it', async () => {
    const { store, orchestrator, ledger } = setup();
    seedEnergy(store, A, 13);
    for (const label of ['1', '2']) seedOp(store, A, label);
    await orchestrator.reserve({ identityKey: A }, body('1'));
    setStatus(store, '1', 'ready');
    expect(await orchestrator.commit(at(A, '1'))).toMatchObject({ state: 'committed', replayed: false });
    const c = snapshot(store);
    expect(await orchestrator.commit(at(A, '1'))).toMatchObject({ state: 'committed', replayed: true });
    expect(snapshot(store)).toBe(c);
    expect(await code(orchestrator.release(at(A, '1')))).toBe('reservation_committed');
    expect(await code(orchestrator.commit(at(A, 'missing')))).toBe('not_found');
    expect(await ledger.getBalance(A)).toMatchObject({ available: 10, reserved: 0 });

    // Ambiguous provider result (held_unknown seeded as data: not reachable from the user port).
    await orchestrator.reserve({ identityKey: A }, body('2'));
    markHeld(store, A, '2');
    const held = snapshot(store);
    expect(await code(orchestrator.commit(at(A, '2')))).toBe('reservation_held');
    expect(await code(orchestrator.release(at(A, '2')))).toBe('reservation_held');
    // Retry of the reading: same decision, no second spend.
    expect(await orchestrator.reserve({ identityKey: A }, body('2'))).toMatchObject({ state: 'held_unknown', replayed: true });
    expect(snapshot(store)).toBe(held);
    expect(await ledger.getBalance(A)).toMatchObject({ available: 7, reserved: 3 });
    expect(store.docs.get(`energyReservations/${reservationIdFor(A, op('2'))}`)?.state).toBe('reserved');
    // Events are deterministic: one per decision and action.
    expect(countIn(store, 'spendEvents')).toBe(2 + 1);
    expect(countIn(store, 'spendRecoveries')).toBe(0);
  });

  it('corrupt decision / free-right data → corrupt_state, never masked', async () => {
    const { store, orchestrator } = setup({ eligible: true });
    seedOp(store, A, '1');
    await orchestrator.reserve({ identityKey: A }, body('1'));
    const path = `spendDecisions/${decisionIdFor(A, op('1'))}`;
    const original = structuredClone(store.docs.get(path)!);
    const cases: Array<(d: Record<string, unknown>) => void> = [
      (d) => { d.kind = 'gems'; },
      (d) => { d.state = 'pending'; },
      (d) => { d.identityKey = B; },
      (d) => { d.ref = 'x'; },
      (d) => { d.weekKey = 'W2026-12-07'; },
      (d) => { d.adapterId = 'fortune_pack'; },
      (d) => { d.settledAtMs = 3; },
      (d) => { d.schemaVersion = 1; },
      (d) => { d.operationKindAtReserve = 'palm'; },
      (d) => { d.operationKindAtReserve = undefined; },
      (d) => { d.operationDocId = op('other'); },
      (d) => { d.readingKind = 'tarot'; },
    ];
    for (const mutate of cases) {
      const doc = structuredClone(original);
      mutate(doc);
      store.docs.set(path, doc);
      expect(await code(orchestrator.commit(at(A, '1')))).toBe('corrupt_state');
      expect(await code(orchestrator.reserve({ identityKey: A }, body('1')))).toBe('corrupt_state');
    }
    store.docs.set(path, original);
    // The free-right document of another decision → corrupt, nothing written
    // (D-209 D: the operation is delivered, so the commit reaches the source).
    setStatus(store, '1', 'ready');
    const firstPath = `freeFirstReading/${firstFreeIdFor(A)}`;
    store.docs.set(firstPath, { ...store.docs.get(firstPath)!, decisionId: 'd'.repeat(64) });
    const before = snapshot(store);
    expect(await code(orchestrator.commit(at(A, '1')))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
  });

  it('production factory fails closed (no cost table / weekly scope / real adapters / ad-hoc policy)', () => {
    const store = new MemoryDocumentStore();
    const clock = mutableClock();
    const ledger = new FirestoreEnergyLedger(store, clock);
    const synthetic = (['fortune_pack', 'reading_commerce', 'deep_tarot_pass'] as const)
      .map((id) => new SyntheticProtectedRightAdapter(id, store, 'syntheticAny', new Set(['coffee'])));
    const full = { energyLedger: ledger, costTable: costTable(), weeklyFreeKinds: new Set<string>(), adapters: synthetic };
    const fails = (fn: () => unknown) => {
      try { fn(); return 'ok'; } catch (e) { return e instanceof SpendError ? e.code : `other:${String(e)}`; }
    };
    expect(fails(() => createSpendOrchestrator(null, clock, full))).toBe('unavailable');
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, costTable: undefined }))).toBe('not_configured');
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, weeklyFreeKinds: undefined }))).toBe('not_configured');
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, energyLedger: undefined }))).toBe('not_configured');
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, adapters: undefined }))).toBe('adapters_not_configured');
    expect(fails(() => createSpendOrchestrator(store, clock, full))).toBe('adapters_not_configured');
    // A "real-looking" adapter that is a synthetic subclass / flagged is still refused.
    const disguised = synthetic.map((a) => Object.assign(Object.create(a), { synthetic: false }));
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, adapters: disguised }))).toBe('adapters_not_configured');
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, adapters: [] }))).toBe('adapters_not_configured');
    // Ad-hoc eligibility function / unknown policy name → refused.
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, firstFreeEligibility: () => 'eligible' } as never))).toBe('not_configured');
    expect(fails(() => createSpendOrchestrator(store, clock, { ...full, firstFreePolicy: 'everybody' as never }))).toBe('not_configured');
    // The synthetic factory also validates, and refuses a non-synthetic adapter.
    const syn = { ...full, adapters: synthetic };
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, { ...syn, costTable: { version: '', energyCost: () => null } }))).toBe('not_configured');
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, { ...syn, adapters: [synthetic[0], synthetic[0]] }))).toBe('adapters_not_configured');
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, { ...syn, adapters: disguised }))).toBe('adapters_not_configured');
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, { ...syn, weeklyFreeKinds: new Set(['tarot']) }))).toBe('not_configured');
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, { ...syn, firstFreeDailyCap: 0 }))).toBe('not_configured');
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, {
      ...syn, firstFreePolicy: 'oncePerAccountPilot', firstFreeEligibility: () => 'eligible',
    }))).toBe('not_configured');
    expect(fails(() => createSyntheticSpendOrchestrator(store, clock, syn))).toBe('ok');
  });
});

describe('D-207 energy-ledger prepare / apply split (behaviour preservation)', () => {
  it('public reserve / commit / release: same results, versions, replays and errors as D-205', async () => {
    const store = new MemoryDocumentStore() as AnyStore;
    let t = 1_700_000_000_000;
    const ledger = new FirestoreEnergyLedger(store, { now: () => new Date((t += 1000)) });
    seedEnergy(store, A, 11);
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 7 });
    expect(r).toEqual({ reservationId: reservationIdFor(A, 'op-1'), state: 'reserved', replayed: false });
    expect(await ledger.getBalance(A)).toEqual({ available: 4, reserved: 7, version: 2 });
    const s1 = snapshot(store);
    expect(await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 7 })).toEqual({ ...r, replayed: true });
    expect(snapshot(store)).toBe(s1);
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 3 }))).toBe('energy:replay_mismatch');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 13 }))).toBe('energy:insufficient_energy');
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op 2', amount: 3 }))).toBe('energy:invalid_input');
    expect(snapshot(store)).toBe(s1);
    expect(await ledger.commit({ identityKey: A, reservationId: r.reservationId })).toEqual({ ...r, state: 'committed' });
    expect(await ledger.commit({ identityKey: A, reservationId: r.reservationId })).toEqual({ ...r, state: 'committed', replayed: true });
    expect(await code(ledger.release({ identityKey: A, reservationId: r.reservationId }))).toBe('energy:reservation_committed');
    expect(await ledger.getBalance(A)).toEqual({ available: 4, reserved: 0, version: 3 });
    const r2 = await ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 });
    expect(await ledger.release({ identityKey: A, reservationId: r2.reservationId })).toEqual({ ...r2, state: 'released' });
    expect(await code(ledger.commit({ identityKey: A, reservationId: r2.reservationId }))).toBe('energy:reservation_released');
    expect(await code(ledger.commit({ identityKey: B, reservationId: r2.reservationId }))).toBe('energy:not_found');
    expect(await ledger.getBalance(A)).toEqual({ available: 4, reserved: 0, version: 5 });
    expect(countIn(store, 'energyEvents')).toBe(4);
    expect(await ledger.verifyInvariants(A, { reservationIds: [r.reservationId, r2.reservationId] })).toMatchObject({ ok: true });
    markDeleted(store, A);
    const s2 = snapshot(store);
    expect(await code(ledger.reserve({ identityKey: A, operationId: 'op-3', amount: 3 }))).toBe('account_deleted');
    expect(await code(ledger.release({ identityKey: A, reservationId: r2.reservationId }))).toBe('account_deleted');
    expect(snapshot(store)).toBe(s2);
  });

  it('prepare*Within only reads; apply writes exactly what the public method writes; apply once', async () => {
    const run = async (mode: 'public' | 'prepared') => {
      const store = new MemoryDocumentStore() as AnyStore;
      let t = 1_700_000_000_000;
      const ledger = new FirestoreEnergyLedger(store, { now: () => new Date((t += 1000)) });
      seedEnergy(store, A, 13);
      if (mode === 'public') {
        const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 7 });
        await ledger.commit({ identityKey: A, reservationId: r.reservationId });
        const r2 = await ledger.reserve({ identityKey: A, operationId: 'op-2', amount: 3 });
        await ledger.release({ identityKey: A, reservationId: r2.reservationId });
      } else {
        const tx = <T>(fn: (tx: FirestoreTransactionLike) => Promise<{ result: T; apply(): void }>) =>
          store.runTransaction(async (t2) => { const p = await fn(t2); p.apply(); return p.result; });
        const r = await tx((t2) => ledger.prepareReserveWithin(t2, { identityKey: A, operationId: 'op-1', amount: 7 }));
        await tx((t2) => ledger.prepareSettleWithin(t2, { identityKey: A, reservationId: r.reservationId }, 'commit'));
        const r2 = await tx((t2) => ledger.prepareReserveWithin(t2, { identityKey: A, operationId: 'op-2', amount: 3 }));
        await tx((t2) => ledger.prepareSettleWithin(t2, { identityKey: A, reservationId: r2.reservationId }, 'release'));
      }
      return { store, ledger };
    };
    const pub = await run('public');
    const prep = await run('prepared');
    expect(snapshot(prep.store)).toBe(snapshot(pub.store));

    // Without apply nothing is written; a second apply is refused.
    const { store, ledger } = await run('public');
    const before = snapshot(store);
    const result = await store.runTransaction(async (tx) => {
      const p = await ledger.prepareReserveWithin(tx, { identityKey: A, operationId: 'op-9', amount: 3 });
      return p.result;
    });
    expect(result).toMatchObject({ state: 'reserved', replayed: false });
    expect(snapshot(store)).toBe(before);
    expect(await code(store.runTransaction(async (tx) => {
      const p = await ledger.prepareReserveWithin(tx, { identityKey: A, operationId: 'op-9', amount: 3 });
      p.apply();
      p.apply();
    }))).toBe('energy:corrupt_state');
    expect(snapshot(store)).toBe(before);
    expect(await code(store.runTransaction((tx) => ledger.prepareSettleWithin(
      tx, { identityKey: A, reservationId: reservationIdFor(A, 'op-1') }, 'bogus' as 'commit')))).toBe('energy:invalid_input');
  });
});

describe('D-207 static guards', () => {
  it('orchestrator: no SDK client, no pilot / commercial constants, no link to legacy economy or routes, LF', () => {
    const dir = new URL('../src/energy/orchestrator/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.ts'));
    expect(files.length).toBeGreaterThanOrEqual(7);
    for (const file of files) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      expect(source, file).not.toMatch(/new\s+Firestore\b/);
      expect(source, file).not.toMatch(/@google-cloud\//);
      const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(code, file).not.toMatch(/(?<![\w.])(20|5)(?![\w.])/);
      for (const m of code.matchAll(/export\s+const\s+(\w+)/g)) {
        expect(m[1], file).not.toMatch(/PILOT|PRICE|COST|PACK_SIZE|REWARD_AMOUNT|PER_AD|PER_READING|DAILY/);
      }
      for (const m of code.matchAll(/from\s+'([^']+)'/g)) {
        expect(m[1], file).not.toMatch(/routes|reading-flow|reading-credit-ledger|deep-tarot-pass|fortune-pack|reading-commerce|entitlement-ledger|gem/i);
      }
      expect(source.includes('\r\n'), `${file} must use LF`).toBe(false);
    }
    const ledger = readFileSync(new URL('../src/energy/energy-ledger.ts', import.meta.url), 'utf8');
    expect(ledger.includes('\r\n')).toBe(false);
  });
});

// ---------------------------------------------------------------- FakeFirestore

type Doc = Record<string, unknown>;

/** In-memory Firestore stand-in (as in energy-deletion-d206): refs, owner queries, batches, serialized buffered transactions. */
class FakeFirestore {
  readonly docs = new Map<string, Doc>();
  transactions = 0;
  failCommit: ((writtenPaths: string[]) => boolean) | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  ref(path: string) {
    const self = this;
    return {
      path,
      id: path.slice(path.lastIndexOf('/') + 1),
      async get() { return self.snap(path); },
      async set(data: Doc) { self.docs.set(path, { ...data }); },
      async update(patch: Doc) {
        const current = self.docs.get(path);
        if (!current) throw new Error('document_missing');
        self.docs.set(path, { ...current, ...patch });
      },
    };
  }

  snap(path: string) {
    const data = this.docs.get(path);
    return { exists: data !== undefined, data: () => (data ? { ...data } : undefined) };
  }

  collection(name: string) {
    const self = this;
    return {
      doc: (id: string) => self.ref(`${name}/${id}`),
      where(field: string, op: string, value: unknown) {
        return {
          async get() {
            const docs = [...self.docs.entries()]
              .filter(([path]) => path.startsWith(`${name}/`) && path.indexOf('/', name.length + 1) < 0)
              .filter(([, data]) => (op === 'array-contains'
                ? Array.isArray(data[field]) && (data[field] as unknown[]).includes(value)
                : data[field] === value))
              .map(([path]) => ({ ref: self.ref(path), data: () => ({ ...self.docs.get(path) }) }));
            return { docs, empty: docs.length === 0, size: docs.length };
          },
        };
      },
    };
  }

  batch() {
    const ops: Array<[string, Doc | null]> = [];
    return {
      set: (ref: { path: string }, data: Doc) => { ops.push([ref.path, { ...data }]); },
      delete: (ref: { path: string }) => { ops.push([ref.path, null]); },
      commit: async () => {
        for (const [path, data] of ops) {
          if (data === null) this.docs.delete(path);
          else this.docs.set(path, data);
        }
      },
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const pending = new Map<string, Doc | null>();
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (ref) => {
        const p = path(ref);
        const data = pending.has(p) ? pending.get(p) : this.docs.get(p);
        return { exists: data != null, data: () => (data ? { ...data } : undefined) };
      },
      set: (ref, data) => { pending.set(path(ref), { ...data }); },
      update: (ref, data) => {
        const p = path(ref);
        const current = pending.has(p) ? pending.get(p) : this.docs.get(p);
        if (!current) throw new Error('document_missing');
        pending.set(p, { ...current, ...data });
      },
      delete: (ref) => { pending.set(path(ref), null); },
    };
    const result = await fn(tx);
    if (this.failCommit?.([...pending.keys()])) throw Object.assign(new Error('injected_tx_failure'), { code: 14 });
    for (const [p, data] of pending) {
      if (data === null) this.docs.delete(p);
      else this.docs.set(p, data);
    }
    return result;
  }
}
