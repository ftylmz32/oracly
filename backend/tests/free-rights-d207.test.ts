/**
 * D-207 — first free reading and weekly free right (PO §4), LOCAL ONLY.
 *
 * D-208 adaptation (no relaxation): body `{ operationId }` bound to a seeded,
 * server-shaped coffee `readingOperations` document; the weekly scope is
 * coffee only (PO D-208 §5), so the former tarot weekly cases run on coffee.
 *
 * Amounts are SYNTHETIC. RacingStore is a MOCK of Firestore's read-version
 * conflict + re-run model (as in energy-ledger-d205-race.test.ts): it is NOT
 * evidence of real Firestore race behaviour (no emulator, no production).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import {
  balanceId,
  ENERGY_CONSUMPTION_PRIORITY,
  lotIdFor,
  sourceRefHashFor,
} from '../src/energy/energy-ledger-model.js';
import { createSyntheticSpendOrchestrator } from '../src/energy/orchestrator/spend-orchestrator.js';
import {
  decisionIdFor,
  firstFreeIdFor,
  SpendError,
  weeklyFreeIdFor,
} from '../src/energy/orchestrator/spend-decision-model.js';
import { istanbulWeekKey } from '../src/energy/orchestrator/week-key.js';
import type { FirstFreeEligibility } from '../src/energy/orchestrator/free-first-reading.js';
import type { LocalDateFormatterFactory } from '../src/energy/orchestrator/week-key.js';

const A = 'sub:free-rights-owner-a';
const WED = Date.parse('2026-12-09T09:00:00Z');

type AnyStore = FirestoreLike & { docs?: Map<string, Record<string, unknown>>; data?: Map<string, Record<string, unknown>> };

const docsOf = (store: AnyStore) => (store.docs ?? store.data)!;

function mutableClock(start = WED) {
  let t = start;
  return { now: () => new Date(t), set: (v: number) => { t = v; } };
}

const op = (label: string) => createHash('sha256').update(`synthetic-op\0${label}`).digest('hex').slice(0, 32);

/** SYNTHETIC server-shaped reading operation (operation-model schema). */
function seedOp(store: AnyStore, owner: string, label: string, type = 'coffee') {
  const operationId = op(label);
  docsOf(store).set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: type, language: 'tr', status: 'waiting',
    createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000, sourceRequestId: `synthetic-src-${label}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null,
    // D-210 §6: coffee fixtures are Coffee V3 three-view operations (safe kind evidence).
    ...(type === 'coffee' ? { coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT } : {}),
  });
}

/** D-210 §6: SYNTHETIC kind evidence (test runner context only): Coffee V3 three-view only. */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

/** D-209 D: commit only when the reading was delivered — fixture step to `ready`. */
function markReady(store: AnyStore, label: string) {
  const path = `readingOperations/${op(label)}`;
  docsOf(store).set(path, { ...docsOf(store).get(path)!, status: 'ready', resultId: `synthetic-result-${label}` });
}

function seedOps(store: AnyStore, ...labels: string[]) {
  for (const label of labels) seedOp(store, A, label);
}

function seedEnergy(store: AnyStore, identityKey: string, units: number) {
  const sourceRef = 'synthetic\0free-rights-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  const docs = docsOf(store);
  docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null,
    pendingRevocation: false,
  });
  docs.set(`energyBalances/${balanceId(identityKey)}`, {
    schemaVersion: 1, identityKey, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

function setup(opts: {
  store?: AnyStore;
  weekly?: string[];
  eligibility?: FirstFreeEligibility;
  energyKinds?: string[];
  clock?: ReturnType<typeof mutableClock>;
  weekFormatter?: LocalDateFormatterFactory;
} = {}) {
  const store = opts.store ?? (new MemoryDocumentStore() as AnyStore);
  const clock = opts.clock ?? mutableClock();
  const energyKinds = new Set(opts.energyKinds ?? ['coffee', 'tarot']);
  const orchestrator = createSyntheticSpendOrchestrator(store, clock, {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-v1', energyCost: (k) => (energyKinds.has(k) ? 3 : null) },
    weeklyFreeKinds: new Set(opts.weekly ?? []),
    adapters: [],
    protectedOrder: {},
    firstFreeEligibility: opts.eligibility,
    weekFormatter: opts.weekFormatter,
    operationKindEvidence: coffeeV3Evidence,
  });
  return { store, clock, orchestrator };
}

const eligible: FirstFreeEligibility = () => 'eligible';
const snapshot = (store: AnyStore) => JSON.stringify([...docsOf(store).entries()].sort());
const body = (label: string) => ({ operationId: op(label) });
const at = (identityKey: string, label: string) => ({ identityKey, operationId: op(label) });

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof SpendError ? e.code : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

/** MOCK optimistic store: N first attempts all finish their reads before any commits. */
class RacingStore implements FirestoreLike {
  readonly data = new Map<string, Record<string, unknown>>();
  private readonly versions = new Map<string, number>();
  attempts = 0;
  private gate: { expected: number; arrived: number; open: Promise<void>; release: () => void } | null = null;

  armRace(expected: number) {
    let release = () => {};
    const open = new Promise<void>((r) => { release = r; });
    this.gate = { expected, arrived: 0, open, release };
  }

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return { path, get: async () => this.snap(path) };
      },
    };
  }

  private snap(path: string) {
    const value = this.data.get(path);
    return { exists: value !== undefined, data: () => (value ? structuredClone(value) : undefined) };
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    for (;;) {
      this.attempts += 1;
      const read = new Map<string, number>();
      const writes: Array<[string, Record<string, unknown> | null]> = [];
      const pathOf = (ref: unknown) => (ref as { path: string }).path;
      const tx: FirestoreTransactionLike = {
        get: async (ref) => {
          read.set(pathOf(ref), this.versions.get(pathOf(ref)) ?? 0);
          return this.snap(pathOf(ref));
        },
        set: (ref, value) => { writes.push([pathOf(ref), structuredClone(value)]); },
        update: () => { throw new Error('update_not_used'); },
        delete: (ref) => { writes.push([pathOf(ref), null]); },
      };
      const gate = this.gate;
      let result: T;
      try {
        result = await fn(tx);
      } finally {
        if (gate) {
          gate.arrived += 1;
          if (gate.arrived === gate.expected) { this.gate = null; gate.release(); }
          await gate.open;
        }
      }
      const conflict = [...read].some(([p, v]) => (this.versions.get(p) ?? 0) !== v);
      if (conflict) continue;
      for (const [p, v] of writes) {
        if (v === null) this.data.delete(p);
        else this.data.set(p, v);
        this.versions.set(p, (this.versions.get(p) ?? 0) + 1);
      }
      return result;
    }
  }
}

describe('D-207 free rights — MOCK concurrency (not real Firestore evidence)', () => {
  it('3 two parallel operations: only one gets the first free reading', async () => {
    const store = new RacingStore();
    const { orchestrator } = setup({ store, eligibility: eligible, energyKinds: [] });
    seedOps(store, '1', '2');
    store.armRace(2);
    const results = await Promise.all([
      orchestrator.reserve({ identityKey: A }, body('1')).then((r) => r.kind, (e) => (e as SpendError).code),
      orchestrator.reserve({ identityKey: A }, body('2')).then((r) => r.kind, (e) => (e as SpendError).code),
    ]);
    expect(results.sort()).toEqual(['first_free', 'no_spend_source']);
    expect([...store.data.keys()].filter((k) => k.startsWith('spendDecisions/'))).toHaveLength(1);
    expect(store.data.get(`freeFirstReading/${firstFreeIdFor(A)}`)?.state).toBe('reserved');
  });

  it('3b two parallel operations: only one gets the weekly right', async () => {
    const store = new RacingStore();
    const { orchestrator } = setup({ store, weekly: ['coffee'], energyKinds: [] });
    seedOps(store, '1', '2');
    store.armRace(2);
    const results = await Promise.all([
      orchestrator.reserve({ identityKey: A }, body('1')).then((r) => r.kind, (e) => (e as SpendError).code),
      orchestrator.reserve({ identityKey: A }, body('2')).then((r) => r.kind, (e) => (e as SpendError).code),
    ]);
    expect(results.sort()).toEqual(['no_spend_source', 'weekly_free']);
    expect([...store.data.keys()].filter((k) => k.startsWith('weeklyFreeReading/'))).toHaveLength(1);
  });

  it('3c parallel operations with energy for only one → one energy, one insufficient', async () => {
    const store = new RacingStore();
    const { orchestrator } = setup({ store });
    seedEnergy(store, A, 4);
    seedOps(store, '1', '2');
    store.armRace(2);
    const results = await Promise.all([
      orchestrator.reserve({ identityKey: A }, body('1')).then((r) => r.kind, (e) => (e as SpendError).code),
      orchestrator.reserve({ identityKey: A }, body('2')).then((r) => r.kind, (e) => (e as SpendError).code),
    ]);
    expect(results.sort()).toEqual(['energy', 'insufficient_energy']);
    expect(store.data.get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 1, reserved: 3 });
  });
});

describe('D-207 first free reading', () => {
  it('4 default policy is ineligible (fail closed)', async () => {
    const { store, orchestrator } = setup();
    seedEnergy(store, A, 13);
    seedOps(store, '1');
    expect(await orchestrator.reserve({ identityKey: A }, body('1'))).toMatchObject({ kind: 'energy', adFree: false });
    expect(docsOf(store).has(`freeFirstReading/${firstFreeIdFor(A)}`)).toBe(false);
  });

  it('4b reserve / release (right comes back) / commit (consumed); coffee only; ad-free', async () => {
    const seen: unknown[] = [];
    const policy: FirstFreeEligibility = (input) => { seen.push(input); return 'eligible'; };
    const { store, orchestrator } = setup({ eligibility: policy });
    seedEnergy(store, A, 13);
    seedOps(store, '1', '2', '3', '4');
    const path = `freeFirstReading/${firstFreeIdFor(A)}`;
    const r1 = await orchestrator.reserve({ identityKey: A }, body('1'));
    expect(r1).toMatchObject({ kind: 'first_free', adFree: true, replayed: false });
    expect(docsOf(store).get(path)).toMatchObject({ state: 'reserved', operationId: op('1'), decisionId: r1.decisionId });
    // Policy sees no account age (none exists in the contract).
    expect(Object.keys(seen[0] as object).sort()).toEqual(['identityKey', 'nowMs', 'readingKind']);
    // While reserved, another operation cannot use it.
    expect((await orchestrator.reserve({ identityKey: A }, body('2'))).kind).toBe('energy');
    // Failed reading → release → the right is available again.
    await orchestrator.release(at(A, '1'));
    expect(docsOf(store).has(path)).toBe(false);
    const r3 = await orchestrator.reserve({ identityKey: A }, body('3'));
    expect(r3.kind).toBe('first_free');
    markReady(store, '3');
    await orchestrator.commit(at(A, '3'));
    expect(docsOf(store).get(path)).toMatchObject({ state: 'consumed', decisionId: decisionIdFor(A, op('3')) });
    expect((await orchestrator.reserve({ identityKey: A }, body('4'))).kind).toBe('energy');
    // Never for another kind: a non-coffee operation is not even bindable.
    const other = setup({ eligibility: eligible });
    seedEnergy(other.store, A, 13);
    seedOp(other.store, A, 'p1', 'palm');
    expect(await code(other.orchestrator.reserve({ identityKey: A }, body('p1')))).toBe('unsupported_reading');
    expect(docsOf(other.store).has(path)).toBe(false);
  });

  it('4c policy failure → unavailable (never falls through to energy); non-literal verdict → ineligible', async () => {
    const throwing = setup({ eligibility: () => { throw new Error('policy_down'); } });
    seedEnergy(throwing.store, A, 13);
    seedOps(throwing.store, '1');
    const before = snapshot(throwing.store);
    expect(await code(throwing.orchestrator.reserve({ identityKey: A }, body('1')))).toBe('unavailable');
    expect(snapshot(throwing.store)).toBe(before);
    const odd = setup({ eligibility: (() => 'yes') as unknown as FirstFreeEligibility });
    seedEnergy(odd.store, A, 13);
    seedOps(odd.store, '1');
    expect((await odd.orchestrator.reserve({ identityKey: A }, body('1'))).kind).toBe('energy');
  });
});

describe('D-207 weekly free right', () => {
  it('5 week key: Monday 00:00 Europe/Istanbul, year boundary', () => {
    const k = (iso: string) => istanbulWeekKey(Date.parse(iso));
    expect(k('2026-12-06T20:59:59.999Z')).toBe('W2026-11-30'); // Sunday 23:59:59 Istanbul
    expect(k('2026-12-06T21:00:00.000Z')).toBe('W2026-12-07'); // Monday 00:00 Istanbul
    expect(k('2026-12-09T09:00:00Z')).toBe('W2026-12-07');
    expect(k('2026-12-13T20:59:59Z')).toBe('W2026-12-07');
    expect(k('2027-01-03T20:59:59Z')).toBe('W2026-12-28');
    expect(k('2027-01-03T21:00:00Z')).toBe('W2027-01-04');
    expect(k('2026-01-01T00:00:00Z')).toBe('W2025-12-29');
  });

  it('5b time-zone database missing / wrong → unavailable, no fixed-offset fallback, nothing written', async () => {
    const throws: LocalDateFormatterFactory = () => { throw new RangeError('Invalid time zone specified'); };
    const utc: LocalDateFormatterFactory = () => new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' });
    for (const f of [throws, utc]) {
      expect(() => istanbulWeekKey(WED, f)).toThrow(SpendError);
      const { store, orchestrator } = setup({ weekly: ['coffee'], weekFormatter: f });
      seedEnergy(store, A, 13);
      seedOps(store, '1');
      const before = snapshot(store);
      expect(await code(orchestrator.reserve({ identityKey: A }, body('1')))).toBe('unavailable');
      expect(snapshot(store)).toBe(before);
    }
  });

  it('5c one per week; second request in the same week is not free; no carry-over; independent of first free', async () => {
    const clock = mutableClock();
    const { store, orchestrator } = setup({ clock, weekly: ['coffee'], eligibility: eligible });
    seedEnergy(store, A, 13);
    seedOps(store, '1', '2', '3', '4', '5');
    // Same week: first free + weekly + energy.
    expect((await orchestrator.reserve({ identityKey: A }, body('1'))).kind).toBe('first_free');
    expect((await orchestrator.reserve({ identityKey: A }, body('2'))).kind).toBe('weekly_free');
    expect((await orchestrator.reserve({ identityKey: A }, body('3'))).kind).toBe('energy');
    expect(docsOf(store).get(`spendDecisions/${decisionIdFor(A, op('2'))}`)?.weekKey).toBe('W2026-12-07');
    // Two weeks later (one week unused): only ONE weekly right, no carry-over.
    clock.set(Date.parse('2026-12-23T09:00:00Z'));
    expect((await orchestrator.reserve({ identityKey: A }, body('4'))).kind).toBe('weekly_free');
    expect((await orchestrator.reserve({ identityKey: A }, body('5'))).kind).toBe('energy');
    expect(docsOf(store).has(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-14')}`)).toBe(false);
    expect(docsOf(store).has(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-21')}`)).toBe(true);
  });

  it('6 reserved Sunday night, committed Monday → old week only; new week right unchanged', async () => {
    const clock = mutableClock(Date.parse('2026-12-06T20:30:00Z')); // Sunday 23:30 Istanbul
    const { store, orchestrator } = setup({ clock, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    seedOps(store, 'sun', 'mon');
    const old = await orchestrator.reserve({ identityKey: A }, body('sun'));
    expect(old).toMatchObject({ kind: 'weekly_free', adFree: true });
    const oldPath = `weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-11-30')}`;
    const newPath = `weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-07')}`;
    clock.set(Date.parse('2026-12-07T08:00:00Z')); // Monday
    markReady(store, 'sun');
    await orchestrator.commit(at(A, 'sun'));
    expect(docsOf(store).get(oldPath)?.state).toBe('consumed');
    expect(docsOf(store).has(newPath)).toBe(false);
    const fresh = await orchestrator.reserve({ identityKey: A }, body('mon'));
    expect(fresh.kind).toBe('weekly_free');
    expect(docsOf(store).get(`spendDecisions/${fresh.decisionId}`)?.weekKey).toBe('W2026-12-07');
  });

  it('6b late release of last week does not touch this week; this week stays used', async () => {
    const clock = mutableClock(Date.parse('2026-12-06T20:30:00Z'));
    const { store, orchestrator } = setup({ clock, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    seedOps(store, 'sun', 'mon', 'mon-2');
    await orchestrator.reserve({ identityKey: A }, body('sun'));
    clock.set(Date.parse('2026-12-07T08:00:00Z'));
    await orchestrator.reserve({ identityKey: A }, body('mon'));
    const newPath = `weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-07')}`;
    const newDoc = JSON.stringify(docsOf(store).get(newPath));
    await orchestrator.release(at(A, 'sun'));
    expect(docsOf(store).has(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-11-30')}`)).toBe(false);
    expect(JSON.stringify(docsOf(store).get(newPath))).toBe(newDoc);
    // The released old-week right does not create a second right this week.
    expect((await orchestrator.reserve({ identityKey: A }, body('mon-2'))).kind).toBe('energy');
    // A late commit of the old operation is refused (released is terminal) and writes nothing.
    const before = snapshot(store);
    expect(await code(orchestrator.commit(at(A, 'sun')))).toBe('reservation_released');
    expect(snapshot(store)).toBe(before);
  });
});
