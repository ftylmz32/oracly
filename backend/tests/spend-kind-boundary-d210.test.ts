/**
 * D-210 §6 — reading-kind boundary of the spend orchestrator: coffee only with
 * SAFE kind evidence; the production configuration has none (pilot BLOCKED
 * pending a PO decision on a LIS-boundary helper). No historical mapping.
 *
 * LOCAL ONLY: MemoryDocumentStore (serialized transactions, not Firestore
 * behaviour), synthetic operations / energy. The "production context" is
 * simulated by environment stubs only.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { SpendError } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  createSyntheticSpendOrchestrator,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { classifyOperationKind } from '../src/energy/orchestrator/spend-operation-binding.js';
import { PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT, parseStoredRecord, type ReadingOperationRecord } from '../src/reading/operation-model.js';

const A = 'sub:d210-kind-owner-a';
const clock = { now: () => new Date(Date.parse('2026-12-09T09:00:00Z')) };
const op = (label: string) => createHash('sha256').update(`d210-kind\0${label}`).digest('hex').slice(0, 32);
type Store = FirestoreLike & { docs: Map<string, Record<string, unknown>> };
const snapshot = (s: Store) => JSON.stringify([...s.docs.entries()].sort());

afterEach(() => {
  vi.unstubAllEnvs();
});

const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

function seedOp(store: Store, label: string, type: string, capture: string | null) {
  const operationId = op(label);
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: A, readingType: type, language: 'tr', status: 'waiting',
    createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000, sourceRequestId: `synthetic-src-${label}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null,
    ...(capture ? { coffeeCaptureContract: capture } : {}),
  });
}

function seedEnergy(store: Store, units: number) {
  const sourceRef = 'synthetic\0d210-kind-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  store.docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey: A, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
  });
  store.docs.set(`energyBalances/${balanceId(A)}`, {
    schemaVersion: 1, identityKey: A, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

const standIn = (adapterId: 'fortune_pack' | 'reading_commerce' | 'deep_tarot_pass'): ProtectedRightAdapter => Object.freeze({
  adapterId, supports: () => false, prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); }, getHolding: async () => 0,
});

function baseDeps(store: Store): Partial<SpendOrchestratorDeps> {
  return {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d210', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [standIn('fortune_pack'), standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: {},
  };
}

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'ok';
  } catch (e) {
    if (e instanceof SpendError) return e.code;
    return `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

function seeded() {
  const store = new MemoryDocumentStore() as unknown as Store;
  seedEnergy(store, 13);
  seedOp(store, 'v3', 'coffee', 'three_view_v3');
  seedOp(store, 'retired', 'coffee', 'four_view_v3');
  seedOp(store, 'legacy', 'coffee', null);
  seedOp(store, 'palm', 'palm', null);
  return store;
}

describe('D-210 §6 — unsupported kind: fail closed', () => {
  it('production configuration (D-211: LIS-owned production proof only): retired / legacy coffee unsupported_kind, palm unsupported_reading, nothing written; three-view V3 reserved', async () => {
    const store = seeded();
    const port = createSpendOrchestrator(store, clock, baseDeps(store));
    const before = snapshot(store);
    for (const label of ['retired', 'legacy']) {
      expect(await code(port.reserve({ identityKey: A }, { operationId: op(label) })), label).toBe('unsupported_kind');
    }
    expect(await code(port.reserve({ identityKey: A }, { operationId: op('palm') }))).toBe('unsupported_reading');
    expect(snapshot(store)).toBe(before);
    // D-211 (was D-210: 'unsupported_kind'): the production proof accepts the three-view V3 record.
    expect(await port.reserve({ identityKey: A }, { operationId: op('v3') })).toMatchObject({ kind: 'energy' });
  });

  it('simulated production context: an evidence function is refused by every production-rule factory', () => {
    const store = seeded();
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    const deps = { ...baseDeps(store), operationKindEvidence: coffeeV3Evidence };
    expect(() => createSpendOrchestrator(store, clock, deps)).toThrow(SpendError);
    expect(() => createSpendReadingFlowSettle(store, clock, deps)).toThrow(SpendError);
    expect(() => createSyntheticSpendOrchestrator(store, clock, { ...deps, adapters: [] })).toThrow('test_factory_not_allowed');
  });

  it('test context with the synthetic evidence: three-view V3 only; retired four-view / legacy refused; settle needs the same evidence', async () => {
    const store = seeded();
    const port = createSpendOrchestrator(store, clock, { ...baseDeps(store), operationKindEvidence: coffeeV3Evidence });
    expect(await port.reserve({ identityKey: A }, { operationId: op('v3') })).toMatchObject({ kind: 'energy' });
    const before = snapshot(store);
    for (const label of ['retired', 'legacy']) {
      expect(await code(port.reserve({ identityKey: A }, { operationId: op(label) })), label).toBe('unsupported_kind');
    }
    expect(snapshot(store)).toBe(before);
    // the same decision seen by an engine whose evidence refuses the record: the binding
    // no longer holds → corrupt_state, nothing written (D-211: an engine without an injected
    // evidence now uses the production proof, so the refusing evidence is explicit here)
    const blind = createSpendOrchestrator(store, clock, { ...baseDeps(store), operationKindEvidence: () => false });
    expect(await code(blind.release({ identityKey: A, operationId: op('v3') }))).toBe('corrupt_state');
    expect(snapshot(store)).toBe(before);
    expect(await port.release({ identityKey: A, operationId: op('v3') })).toMatchObject({ state: 'released' });
  });

  it('evidence must be exactly `true`; a throwing evidence fails closed (nothing written); a non-function is not_configured', async () => {
    const record = parseStoredRecord({
      schemaVersion: 1, operationId: op('m'), ownerUserId: A, readingType: 'coffee', language: 'tr', status: 'waiting',
      createdAtMs: 1, readyAtMs: 1, updatedAtMs: 1, sourceRequestId: 'synthetic-src', resultId: null, failureCode: null,
      acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null, executionMode: 'durable', coffeeIntention: null,
      coffeeInputContract: null, coffeeCaptureContract: 'three_view_v3',
    })!;
    expect(classifyOperationKind(record, () => 1 as never)).toEqual({ refusal: 'unsupported_kind' });
    expect(classifyOperationKind(record, null)).toEqual({ refusal: 'unsupported_kind' });
    expect(classifyOperationKind(record, coffeeV3Evidence)).toEqual({ kind: 'coffee' });
    expect(classifyOperationKind({ ...record, readingType: 'palm' }, () => true)).toEqual({ refusal: 'unsupported_reading' });
    // the evidence cannot mutate the stored record it judges
    expect(() => classifyOperationKind(record, (r) => { (r as { readingType: string }).readingType = 'x'; return true; })).toThrow();
    const store = seeded();
    const port = createSyntheticSpendOrchestrator(store, clock, {
      ...baseDeps(store), adapters: [], operationKindEvidence: () => { throw new Error('evidence_down'); },
    });
    const before = snapshot(store);
    expect(await code(port.reserve({ identityKey: A }, { operationId: op('v3') }))).toBe('unavailable');
    expect(snapshot(store)).toBe(before);
    expect(await code(() => createSyntheticSpendOrchestrator(store, clock, { ...baseDeps(store), adapters: [], operationKindEvidence: 'yes' as never })))
      .toBe('not_configured');
  });

  it('LIS boundary untouched: no src/energy file names the photo-set contract; no historical kind table in the binding', () => {
    const dir = fileURLToPath(new URL('../src/energy/', import.meta.url));
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const full = join(d, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts') && /four_view_v3|three_view_v3|coffeeCaptureContract/.test(readFileSync(full, 'utf8'))) hits.push(name);
      }
    };
    walk(dir);
    expect(hits).toEqual([]);
    const binding = readFileSync(new URL('../src/energy/orchestrator/spend-operation-binding.ts', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(binding).not.toMatch(/'[^'\n]*(legacy|_v2|four|retired|view)[^'\n]*'/i);
  });
});
