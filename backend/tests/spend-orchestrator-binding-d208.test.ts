/**
 * D-208 — spend orchestrator security: server-side reading-operation binding,
 * closed public surface (no class export, no held handling on the user port),
 * first free (`oncePerAccountPilot`), weekly coffee-only / ad-free, and the
 * global identity-free first-free daily cap.
 *
 * LOCAL ONLY. All amounts / caps are SYNTHETIC (3 / 7 / 11 / 13). Operations
 * are SYNTHETIC documents in the shape of reading/operation-model.ts.
 * MemoryDocumentStore serializes transactions; RacingStore is a MOCK of the
 * Firestore optimistic conflict / re-run model. Neither is evidence of real
 * Firestore behaviour (no emulator, no production).
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { ACCOUNT_DELETION_RECEIPTS, AccountDeletedError, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  parseStoredRecord,
  READING_TYPES,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import * as orchestratorModule from '../src/energy/orchestrator/spend-orchestrator.js';
import {
  createSyntheticSpendOrchestrator as createSyntheticBase,
  type SpendUserPort,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { decisionIdFor, firstFreeIdFor, SpendError, weeklyFreeIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import { SyntheticProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { orchestratorKindFor, READING_OPERATIONS_COLLECTION } from '../src/energy/orchestrator/spend-operation-binding.js';
import { firstFreeDailyCounterId } from '../src/energy/orchestrator/free-first-reading.js';
import { istanbulDayKey } from '../src/energy/orchestrator/week-key.js';

const A = 'sub:d208-owner-a';
const B = 'sub:d208-owner-b';
const WED = Date.parse('2026-12-09T09:00:00Z');

type Docs = Map<string, Record<string, unknown>>;
type AnyStore = FirestoreLike & { docs?: Docs; data?: Docs };
const docsOf = (s: AnyStore) => (s.docs ?? s.data)!;

const op = (label: string) => createHash('sha256').update(`d208-op\0${label}`).digest('hex').slice(0, 32);
const opPath = (label: string) => `readingOperations/${op(label)}`;

/** D-210 §6: SYNTHETIC kind evidence (test runner context only): Coffee V3 three-view only. */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;
const createSyntheticSpendOrchestrator: typeof createSyntheticBase = (store, clock, deps) =>
  createSyntheticBase(store, clock, { operationKindEvidence: coffeeV3Evidence, ...deps });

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
  docsOf(store).set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: type, language: 'tr',
    status: opts.status ?? 'waiting', createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000,
    sourceRequestId: `synthetic-src-${label}`, resultId: null, failureCode: null, acceleratedAtMs: null,
    gemDebitId: null, executionStartedAtMs: null, executionMode: 'durable', coffeeIntention: null,
    coffeeInputContract: null, ...(capture ? { coffeeCaptureContract: capture } : {}),
  });
}

function patchOp(store: AnyStore, label: string, patch: Record<string, unknown>) {
  const docs = docsOf(store);
  docs.set(opPath(label), { ...docs.get(opPath(label))!, ...patch });
}

function seedEnergy(store: AnyStore, identityKey: string, units: number, ref = 'd208-lot') {
  const sourceRef = `synthetic\0${ref}`;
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

function mutableClock(start = WED) {
  let t = start;
  return { now: () => new Date(t), set: (v: number) => { t = v; } };
}

function setup(opts: {
  store?: AnyStore;
  weekly?: string[];
  pilot?: boolean;
  cap?: number;
  clock?: ReturnType<typeof mutableClock>;
} = {}) {
  const store = opts.store ?? (new MemoryDocumentStore() as AnyStore);
  const clock = opts.clock ?? mutableClock();
  const fortune = new SyntheticProtectedRightAdapter('fortune_pack', store, 'syntheticFortune', new Set(['coffee']));
  const commerce = new SyntheticProtectedRightAdapter('reading_commerce', store, 'syntheticCommerce', new Set(['coffee']));
  const deep = new SyntheticProtectedRightAdapter('deep_tarot_pass', store, 'syntheticDeep', new Set(['tarot']));
  const make = () => createSyntheticSpendOrchestrator(store, clock, {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-v1', energyCost: (k) => ({ coffee: 3, tarot: 7 } as Record<string, number>)[k] ?? null },
    weeklyFreeKinds: new Set(opts.weekly ?? []),
    adapters: [fortune, commerce, deep],
    firstFreePolicy: opts.pilot ? 'oncePerAccountPilot' : undefined,
    firstFreeDailyCap: opts.cap,
  });
  return { store, clock, orchestrator: make(), make, fortune, commerce, deep };
}

const snapshot = (store: AnyStore) => JSON.stringify([...docsOf(store).entries()].sort());
const body = (label: string) => ({ operationId: op(label) });
const at = (identityKey: string, label: string) => ({ identityKey, operationId: op(label) });
const count = (store: AnyStore, prefix: string) => [...docsOf(store).keys()].filter((k) => k.startsWith(`${prefix}/`)).length;

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof SpendError) return e.code;
    if (e instanceof AccountDeletedError) return 'account_deleted';
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

describe('D-208 §3 operation binding', () => {
  it('a coffee right cannot pay for a non-coffee reading; client readingKind → invalid_input; nothing written', async () => {
    const { store, orchestrator, fortune } = setup({ pilot: true, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    await fortune.grantSynthetic(A, 3);
    seedOp(store, A, 'coffee');
    seedOp(store, A, 'tarot', { type: 'tarot' });
    seedOp(store, A, 'palm', { type: 'palm' });
    seedOp(store, A, 'soulmate', { type: 'soulmate' });
    seedOp(store, A, 'retired', { capture: 'four_view_v3' });
    seedOp(store, A, 'legacy', { capture: null });
    const before = snapshot(store);
    // The client claims "coffee" for a tarot reading (or anything else) → refused before any read.
    for (const kind of ['coffee', 'tarot']) {
      expect(await code(orchestrator.reserve({ identityKey: A }, { ...body('tarot'), readingKind: kind }))).toBe('invalid_input');
      expect(await code(orchestrator.reserve({ identityKey: A }, { ...body('coffee'), readingKind: kind }))).toBe('invalid_input');
    }
    // A "tarot" document is not a valid server operation (no tarot operation exists) → corrupt, never coffee.
    expect(await code(orchestrator.reserve({ identityKey: A }, body('tarot')))).toBe('corrupt_state');
    for (const label of ['palm', 'soulmate']) {
      expect(await code(orchestrator.reserve({ identityKey: A }, body(label))), label).toBe('unsupported_reading');
    }
    // D-210 §6 (was: reservable while waiting / invalid_state once failed): coffee
    // without safe kind evidence — retired four-view, legacy / V2 — is unsupported_kind
    // in every state, before anything is written.
    for (const status of ['waiting', 'failed']) {
      for (const label of ['retired', 'legacy']) {
        patchOp(store, label, { status, failureCode: status === 'failed' ? 'invalid' : null });
        const beforeRefusal = snapshot(store);
        expect(await code(orchestrator.reserve({ identityKey: A }, body(label))), `${label}:${status}`).toBe('unsupported_kind');
        expect(snapshot(store)).toBe(beforeRefusal);
      }
    }
    expect(count(store, 'spendDecisions') + count(store, 'freeFirstReading') + count(store, 'weeklyFreeReading')).toBe(0);
    // The real coffee operation does get the first free reading.
    expect(await orchestrator.reserve({ identityKey: A }, body('coffee'))).toMatchObject({ kind: 'first_free', adFree: true });
    const decision = docsOf(store).get(`spendDecisions/${decisionIdFor(A, op('coffee'))}`)!;
    expect(decision).toMatchObject({
      schemaVersion: 2, readingKind: 'coffee', operationKindAtReserve: 'coffee', operationDocId: op('coffee'),
    });
  });

  it('kind mapping (D-210 §6): coffee only with safe evidence (three-view V3); tarot / deep tarot have no server operation', () => {
    const base = {
      schemaVersion: 1, operationId: op('m'), ownerUserId: A, language: 'tr', status: 'waiting',
      createdAtMs: 1, readyAtMs: 1, updatedAtMs: 1, sourceRequestId: 'synthetic-src', resultId: null,
      failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
      executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null,
    };
    const kind = (extra: Record<string, unknown>, evidence: typeof coffeeV3Evidence | null = coffeeV3Evidence) => {
      const record = parseStoredRecord({ ...base, ...extra });
      return record ? orchestratorKindFor(record, evidence) : 'unparsable';
    };
    // D-210 §6 (was: 'coffee' for every contract): only safe evidence binds coffee.
    expect(kind({ readingType: 'coffee', coffeeCaptureContract: 'three_view_v3' })).toBe('coffee');
    expect(kind({ readingType: 'coffee' })).toBeNull();
    expect(kind({ readingType: 'coffee', coffeeCaptureContract: 'four_view_v3' })).toBeNull();
    // No evidence source (the production configuration) → no coffee at all.
    expect(kind({ readingType: 'coffee', coffeeCaptureContract: 'three_view_v3' }, null)).toBeNull();
    expect(orchestratorKindFor(parseStoredRecord({ ...base, readingType: 'coffee', coffeeCaptureContract: 'three_view_v3' })!)).toBeNull();
    // A truthy non-boolean verdict is not evidence.
    expect(kind({ readingType: 'coffee', coffeeCaptureContract: 'three_view_v3' }, (() => 'yes') as never)).toBeNull();
    expect(kind({ readingType: 'palm' })).toBeNull();
    expect(kind({ readingType: 'soulmate' })).toBeNull();
    expect(kind({ readingType: 'tarot' })).toBe('unparsable');
    expect(kind({ readingType: 'deep_tarot' })).toBe('unparsable');
    // No reading type maps to anything but coffee.
    for (const t of READING_TYPES) expect([null, 'coffee']).toContain(kind({ readingType: t }));
  });

  it("another identity's operationId → not_found, zero writes (reserve / commit / release)", async () => {
    const { store, orchestrator } = setup({ pilot: true, weekly: ['coffee'] });
    seedEnergy(store, B, 13, 'b-lot');
    seedOp(store, A, 'a1');
    const before = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: B }, body('a1')))).toBe('not_found');
    expect(await code(orchestrator.commit(at(B, 'a1')))).toBe('not_found');
    expect(await code(orchestrator.release(at(B, 'a1')))).toBe('not_found');
    // Missing operation is indistinguishable from a foreign one.
    expect(await code(orchestrator.reserve({ identityKey: B }, body('nope')))).toBe('not_found');
    expect(snapshot(store)).toBe(before);
    // A reserved its own; B still cannot settle or replay it.
    await orchestrator.reserve({ identityKey: A }, body('a1'));
    const afterA = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: B }, body('a1')))).toBe('not_found');
    expect(await code(orchestrator.commit(at(B, 'a1')))).toBe('not_found');
    expect(snapshot(store)).toBe(afterA);
  });

  it('operation type / owner / contract changed after reservation → corrupt_state on commit, release and replay', async () => {
    const mutations: Array<[string, Record<string, unknown>]> = [
      ['type → palm', { readingType: 'palm' }],
      ['type → soulmate', { readingType: 'soulmate' }],
      ['type → tarot (unparsable)', { readingType: 'tarot' }],
      ['owner → B', { ownerUserId: B }],
      ['operationId field mismatch', { operationId: op('other') }],
      ['unknown photo-set contract (unparsable)', { coffeeCaptureContract: 'synthetic_unknown' }],
    ];
    for (const [name, patch] of mutations) {
      const { store, orchestrator } = setup({ pilot: true });
      seedOp(store, A, '1');
      await orchestrator.reserve({ identityKey: A }, body('1'));
      patchOp(store, '1', patch);
      const before = snapshot(store);
      expect(await code(orchestrator.commit(at(A, '1'))), name).toBe('corrupt_state');
      expect(await code(orchestrator.release(at(A, '1'))), name).toBe('corrupt_state');
      expect(await code(orchestrator.reserve({ identityKey: A }, body('1'))), name).toBe('corrupt_state');
      expect(snapshot(store), name).toBe(before);
      expect(docsOf(store).get(`freeFirstReading/${firstFreeIdFor(A)}`)?.state, name).toBe('reserved');
    }
    // Operation removed before settlement → no transition (D-209 C: the decision is
    // parked held_unknown, `operation_gone`, the free right stays reserved — no refund,
    // no consumption); after a commit, an expired operation still allows the replay.
    const { store, orchestrator } = setup({ pilot: true });
    seedEnergy(store, A, 13);
    seedOp(store, A, '1');
    seedOp(store, A, '2');
    await orchestrator.reserve({ identityKey: A }, body('1'));
    await orchestrator.reserve({ identityKey: A }, body('2'));
    docsOf(store).delete(opPath('1'));
    expect(await code(orchestrator.commit(at(A, '1')))).toBe('operation_gone');
    expect(docsOf(store).get(`spendDecisions/${decisionIdFor(A, op('1'))}`)?.state).toBe('held_unknown');
    expect(docsOf(store).get(`freeFirstReading/${firstFreeIdFor(A)}`)?.state).toBe('reserved');
    expect(await code(orchestrator.release(at(A, '1')))).toBe('reservation_held');
    patchOp(store, '2', { status: 'ready', resultId: 'synthetic-result-2' });
    await orchestrator.commit(at(A, '2'));
    docsOf(store).delete(opPath('2'));
    expect(await orchestrator.commit(at(A, '2'))).toMatchObject({ state: 'committed', replayed: true });
  });

  it('operation state: only `waiting` can be reserved; failed never committed; ready never released', async () => {
    const { store, orchestrator } = setup({ pilot: true, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    for (const status of ['processing', 'ready', 'failed']) seedOp(store, A, status, { status });
    const before = snapshot(store);
    for (const status of ['processing', 'ready', 'failed']) {
      expect(await code(orchestrator.reserve({ identityKey: A }, body(status))), status).toBe('invalid_state');
    }
    expect(snapshot(store)).toBe(before);
    seedOp(store, A, 'f');
    seedOp(store, A, 'r');
    await orchestrator.reserve({ identityKey: A }, body('f'));
    await orchestrator.reserve({ identityKey: A }, body('r'));
    patchOp(store, 'f', { status: 'failed', failureCode: 'unavailable' });
    patchOp(store, 'r', { status: 'ready', resultId: 'synthetic-result-1' });
    const mid = snapshot(store);
    expect(await code(orchestrator.commit(at(A, 'f')))).toBe('invalid_state');
    expect(await code(orchestrator.release(at(A, 'r')))).toBe('invalid_state');
    expect(snapshot(store)).toBe(mid);
    // The allowed direction works; the reservation replays even after processing started.
    expect(await orchestrator.release(at(A, 'f'))).toMatchObject({ state: 'released' });
    expect(await orchestrator.commit(at(A, 'r'))).toMatchObject({ state: 'committed' });
    patchOp(store, 'r', { status: 'processing' });
    expect(await orchestrator.reserve({ identityKey: A }, body('r'))).toMatchObject({ state: 'committed', replayed: true });
    // D-210 §6 (was: reserved first_free while waiting, then released): the retired
    // photo-set contract has no safe kind evidence → never reserved, nothing written.
    seedOp(store, A, 'retired', { capture: 'four_view_v3' });
    const beforeRetired = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: A }, body('retired')))).toBe('unsupported_kind');
    expect(await code(orchestrator.commit(at(A, 'retired')))).toBe('not_found');
    expect(snapshot(store)).toBe(beforeRetired);
    expect(docsOf(store).has(`freeFirstReading/${firstFreeIdFor(A)}`)).toBe(false);
  });
});

describe('D-208 §3 closed surface', () => {
  it('user port: reserve / commit / release only (runtime); frozen; no engine instance', () => {
    const { orchestrator } = setup();
    expect(Object.keys(orchestrator).sort()).toEqual(['commit', 'release', 'reserve']);
    expect(Object.isFrozen(orchestrator)).toBe(true);
    expect(Object.getPrototypeOf(orchestrator)).toBe(Object.prototype);
    const port = orchestrator as unknown as Record<string, unknown>;
    expect(port.holdUnknown).toBeUndefined();
    expect(port.resolveHeld).toBeUndefined();
    expect('holdUnknown' in orchestrator).toBe(false);
    expect('resolveHeld' in orchestrator).toBe(false);
    // Type-level: SpendUserPort has no held members.
    type HasHeld = 'holdUnknown' extends keyof SpendUserPort ? true : 'resolveHeld' extends keyof SpendUserPort ? true : false;
    const noHeld: HasHeld = false;
    expect(noHeld).toBe(false);
  });

  it('static: no class export, no held export / seam, only the two factories, imported only by the D-222 coffee spend port resolver', () => {
    // D-210: exactly three more LOCAL factories (F4 reading-flow read phase; held worker and
    // operator port, both refused outside the test runner context). Still no class, no held export.
    expect(Object.keys(orchestratorModule).sort()).toEqual([
      'createHeldOperatorPort', 'createHeldReconcileWorker', 'createSpendOrchestrator',
      'createSpendReadingFlowSettle', 'createSyntheticSpendOrchestrator',
    ]);
    const source = readFileSync(new URL('../src/energy/orchestrator/spend-orchestrator.ts', import.meta.url), 'utf8');
    const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(code).not.toMatch(/export\s+(default\s+)?(abstract\s+)?class\b/);
    expect(code).not.toMatch(/export\s*\{/);
    expect(code).not.toMatch(/export\s+[^\n]*\b(holdUnknown|resolveHeld|SpendEngine|SpendOrchestrator)\b/);
    expect(code).not.toMatch(/__internal|forTesting|testOnly/i);
    // Held paths exist only as private engine methods.
    for (const name of ['holdUnknown', 'resolveHeld']) {
      const defs = [...code.matchAll(new RegExp(`^\\s*(.*)\\b${name}\\(`, 'gm'))].map((m) => m[1].trim());
      expect(defs, name).toEqual([`private async`]);
    }
    // D-222 G2: the coffee spend port resolver is the single approved importer (production
    // factories and types only). No other src module imports the orchestrator or the
    // synthetic factory, and nothing references the held paths.
    const srcRoot = new URL('../src/', import.meta.url);
    const walk = (dir: URL): URL[] => readdirSync(dir).flatMap((name) => {
      const url = new URL(name, dir);
      return statSync(url).isDirectory() ? walk(new URL(`${name}/`, dir)) : name.endsWith('.ts') ? [url] : [];
    });
    const self = new URL('../src/energy/orchestrator/spend-orchestrator.ts', import.meta.url).href;
    const resolver = new URL('../src/reading/coffee-spend-port-resolver.ts', import.meta.url).href;
    let resolverSeen = false;
    for (const file of walk(srcRoot)) {
      if (file.href === self) continue;
      const text = readFileSync(file, 'utf8');
      if (file.href === resolver) {
        resolverSeen = true;
        expect(text.match(/spend-orchestrator(\.js)?'/g), file.pathname).toHaveLength(1);
        const named = [...text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']*spend-orchestrator\.js'/g)]
          .map((m) => m[1]!.split(',').map((s) => s.trim()).filter(Boolean).sort());
        expect(named, file.pathname).toEqual([
          [
            'createHeldReconcileWorker',
            'createSpendOrchestrator',
            'createSpendReadingFlowSettle',
            'type EnergyCostTable',
            'type HeldReconcileWorker',
            'type SpendOrchestratorDeps',
          ],
        ]);
      } else {
        expect(text, file.pathname).not.toMatch(/spend-orchestrator(\.js)?'/);
      }
      expect(text, file.pathname).not.toMatch(/createSyntheticSpendOrchestrator|SpendEngine\b/);
      // Code (not comments) of the energy modules never calls / defines held handling elsewhere.
      const energyCode = text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      if (file.pathname.includes('/energy/')) expect(energyCode, file.pathname).not.toMatch(/\b(holdUnknown|resolveHeld)\b/);
    }
    expect(resolverSeen).toBe(true);
  });

  it('drift guard: binding collection equals the reading operation repository collection', () => {
    const repo = readFileSync(new URL('../src/reading/operation-repository.ts', import.meta.url), 'utf8');
    expect(repo).toContain(`const OPERATIONS = '${READING_OPERATIONS_COLLECTION}';`);
    expect(repo).toMatch(/collection\(OPERATIONS\)\.doc\(record\.operationId\)/);
  });
});

describe('D-208 protected-right priority (SYNTHETIC adapters)', () => {
  it('coffee: free rights first, then fortune_pack → reading_commerce → energy; tarot never reachable (no first_free / weekly / deep pass)', async () => {
    const { store, orchestrator, fortune, commerce, deep } = setup({ pilot: true, weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    await fortune.grantSynthetic(A, 3);
    await commerce.grantSynthetic(A, 3);
    await deep.grantSynthetic(A, 3);
    const labels = ['1', '2', '3', '4', '5', '6', '7', '8', '9'];
    for (const l of labels) seedOp(store, A, l);
    const kinds: string[] = [];
    for (const l of labels) {
      const r = await orchestrator.reserve({ identityKey: A }, body(l));
      const decision = docsOf(store).get(`spendDecisions/${r.decisionId}`)!;
      kinds.push(r.kind === 'protected' ? `protected:${String(decision.adapterId)}` : `${r.kind}:${r.adFree ? 'adfree' : 'ad'}`);
    }
    expect(kinds).toEqual([
      'first_free:adfree', 'weekly_free:adfree',
      'protected:fortune_pack', 'protected:fortune_pack', 'protected:fortune_pack',
      'protected:reading_commerce', 'protected:reading_commerce', 'protected:reading_commerce',
      'energy:ad',
    ]);
    // Tarot: the deep pass is never touched; no free right is created for it.
    seedOp(store, A, 't', { type: 'tarot' });
    const before = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: A }, body('t')))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
    expect(await deep.getHolding(A)).toBe(3);
    for (const d of [...docsOf(store).entries()].filter(([k]) => k.startsWith('spendDecisions/'))) {
      expect(d[1].readingKind).toBe('coffee');
    }
  });
});

describe('D-208 §5 free rights', () => {
  it('first free: once per account (pilot policy by name), consumed survives a new orchestrator (update / redeploy), no bulk pre-write', async () => {
    const { store, orchestrator, make } = setup({ pilot: true });
    seedEnergy(store, A, 13);
    for (const l of ['1', '2', '3']) seedOp(store, A, l);
    seedOp(store, B, 'b1');
    // Nothing exists before the first real coffee reservation (no bulk distribution).
    expect(count(store, 'freeFirstReading')).toBe(0);
    expect(await orchestrator.reserve({ identityKey: A }, body('1'))).toMatchObject({ kind: 'first_free', adFree: true });
    patchOp(store, '1', { status: 'ready', resultId: 'synthetic-result-1' });
    await orchestrator.commit(at(A, '1'));
    expect(docsOf(store).get(`freeFirstReading/${firstFreeIdFor(A)}`)).toMatchObject({ state: 'consumed' });
    // A new orchestrator instance (app update / redeploy) never recreates the right.
    const again = make();
    expect((await again.reserve({ identityKey: A }, body('2'))).kind).toBe('energy');
    // Only B's own reservation creates B's document (pre-existing accounts get it lazily, once).
    expect(count(store, 'freeFirstReading')).toBe(1);
    expect((await again.reserve({ identityKey: B }, body('b1'))).kind).toBe('first_free');
    expect(count(store, 'freeFirstReading')).toBe(2);
    // Default (no policy) stays ineligible.
    const closed = setup();
    seedEnergy(closed.store, A, 13);
    seedOp(closed.store, A, '1');
    expect((await closed.orchestrator.reserve({ identityKey: A }, body('1'))).kind).toBe('energy');
  });

  it('weekly: coffee only, ad-free, one per week; a tarot scope is refused at construction', async () => {
    const { store, orchestrator } = setup({ weekly: ['coffee'] });
    seedEnergy(store, A, 13);
    for (const l of ['1', '2']) seedOp(store, A, l);
    expect(await orchestrator.reserve({ identityKey: A }, body('1'))).toMatchObject({ kind: 'weekly_free', adFree: true });
    expect(await orchestrator.reserve({ identityKey: A }, body('2'))).toMatchObject({ kind: 'energy', adFree: false });
    expect(docsOf(store).has(`weeklyFreeReading/${weeklyFreeIdFor(A, 'W2026-12-07')}`)).toBe(true);
    const store2 = new MemoryDocumentStore();
    const clock = mutableClock();
    for (const scope of [['tarot'], ['coffee', 'tarot'], ['palm']]) {
      expect(() => createSyntheticSpendOrchestrator(store2, clock, {
        energyLedger: new FirestoreEnergyLedger(store2, clock), costTable: { version: 'synthetic-v1', energyCost: () => 3 },
        weeklyFreeKinds: new Set(scope), adapters: [],
      })).toThrow(SpendError);
    }
  });

  it('global first-free daily cap: identity-free counter, cap reached → not offered today, next Istanbul day resets', async () => {
    const clock = mutableClock();
    const { store, orchestrator } = setup({ pilot: true, cap: 3, clock });
    const owners = ['sub:cap-1', 'sub:cap-2', 'sub:cap-3', 'sub:cap-4'];
    for (const o of owners) {
      seedEnergy(store, o, 13, `lot-${o}`);
      seedOp(store, o, `${o}-1`);
      seedOp(store, o, `${o}-2`);
    }
    const kinds: string[] = [];
    for (const o of owners) kinds.push((await orchestrator.reserve({ identityKey: o }, body(`${o}-1`))).kind);
    expect(kinds).toEqual(['first_free', 'first_free', 'first_free', 'energy']);
    const day = istanbulDayKey(WED);
    expect(day).toBe('D2026-12-09');
    const counterPath = `freeReadingDailyCounters/${firstFreeDailyCounterId(day)}`;
    const counter = docsOf(store).get(counterPath)!;
    expect(counter).toEqual({ schemaVersion: 1, right: 'first_free', dayKey: day, reserved: 3, updatedAtMs: WED });
    // No identity anywhere in the counter collection.
    for (const [path, data] of docsOf(store)) {
      if (!path.startsWith('freeReadingDailyCounters/')) continue;
      const text = JSON.stringify(data);
      for (const o of owners) expect(text).not.toContain(o);
      expect(Object.keys(data).sort()).toEqual(['dayKey', 'reserved', 'right', 'schemaVersion', 'updatedAtMs']);
    }
    // The 4th account's right is not lost: the next Istanbul day it is offered.
    clock.set(Date.parse('2026-12-09T21:00:00Z')); // Thursday 00:00 Istanbul
    expect((await orchestrator.reserve({ identityKey: 'sub:cap-4' }, body('sub:cap-4-2'))).kind).toBe('first_free');
    expect(docsOf(store).get(`freeReadingDailyCounters/${firstFreeDailyCounterId('D2026-12-10')}`)?.reserved).toBe(1);
    // A corrupt counter (e.g. an identity smuggled in) fails closed, nothing written.
    docsOf(store).set(counterPath, { ...counter, identityKey: 'sub:cap-1' });
    clock.set(WED);
    seedOp(store, 'sub:cap-5', 'c5');
    const before = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: 'sub:cap-5' }, body('c5')))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
  });
});

describe('D-208 MOCK concurrency / idempotency / barrier (not real Firestore evidence)', () => {
  it('same operationId twice in parallel → one decision, one spend; one replayed', async () => {
    const store = new RacingStore();
    const { orchestrator } = setup({ store });
    seedEnergy(store, A, 13);
    seedOp(store, A, '1');
    store.armRace(2);
    const [x, y] = await Promise.all([
      orchestrator.reserve({ identityKey: A }, body('1')),
      orchestrator.reserve({ identityKey: A }, body('1')),
    ]);
    expect(x.decisionId).toBe(y.decisionId);
    expect([x.replayed, y.replayed].sort()).toEqual([false, true]);
    expect(store.data.get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 10, reserved: 3 });
    expect([...store.data.keys()].filter((k) => k.startsWith('spendDecisions/'))).toHaveLength(1);
  });

  it('daily cap under a race: two accounts, cap 1 → exactly one first free', async () => {
    const store = new RacingStore();
    const { orchestrator } = setup({ store, pilot: true, cap: 1 });
    seedEnergy(store, A, 13, 'a');
    seedEnergy(store, B, 13, 'b');
    seedOp(store, A, 'a');
    seedOp(store, B, 'b');
    store.armRace(2);
    const kinds = await Promise.all([
      orchestrator.reserve({ identityKey: A }, body('a')).then((r) => r.kind),
      orchestrator.reserve({ identityKey: B }, body('b')).then((r) => r.kind),
    ]);
    expect(kinds.sort()).toEqual(['energy', 'first_free']);
    expect(store.data.get(`freeReadingDailyCounters/${firstFreeDailyCounterId('D2026-12-09')}`)?.reserved).toBe(1);
  });

  it('deletion barrier: reserve / commit / release write nothing; operation binding is not even consulted', async () => {
    const { store, orchestrator } = setup({ pilot: true });
    seedOp(store, A, '1');
    seedOp(store, A, '2');
    await orchestrator.reserve({ identityKey: A }, body('1'));
    docsOf(store).set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(store);
    expect(await code(orchestrator.reserve({ identityKey: A }, body('2')))).toBe('account_deleted');
    expect(await code(orchestrator.commit(at(A, '1')))).toBe('account_deleted');
    expect(await code(orchestrator.release(at(A, '1')))).toBe('account_deleted');
    expect(snapshot(store)).toBe(before);
  });
});

/** MOCK optimistic store (same model as free-rights-d207): reads finish before any commit, conflicts re-run. */
class RacingStore implements FirestoreLike {
  readonly data = new Map<string, Record<string, unknown>>();
  private readonly versions = new Map<string, number>();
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
