/**
 * D-210 §5 — held spend decisions: persistent evidence model, bounded local
 * worker, recorded operator step, read-only legacy hold classifier.
 *
 * LOCAL ONLY: in-memory query store (serialized, buffered transactions; a
 * MOCK, not Firestore behaviour), synthetic owners / energy / operations,
 * plain adapter stand-ins (test runner context only). No scheduler, no
 * route, no emulator, no production. The "production context" is simulated
 * with environment stubs only.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import type { FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import {
  classifyLegacyEntitlementHold,
  deriveHeldEvidence,
  READING_OPERATION_RESULTS_COLLECTION,
  READING_PROVIDER_STAGES_COLLECTION,
} from '../src/energy/orchestrator/held-evidence.js';
import {
  firestoreHeldCandidateSource,
  HELD_RECONCILE_MAX_BATCH,
  issueHeldOperatorAuthority,
  runHeldReconcileBatch,
  type HeldCandidate,
} from '../src/energy/orchestrator/held-reconcile-worker.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, SpendError, spendTestContextActive } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  LEGACY_ENTITLEMENT_COLLECTIONS,
  READING_CREDIT_BY_OPERATION_COLLECTION,
} from '../src/energy/orchestrator/spend-operation-binding.js';
import {
  createHeldOperatorPort,
  createHeldReconcileWorker,
  createSpendOrchestrator,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { READING_ENTITLEMENT_COLLECTIONS } from '../src/reading/reading-entitlement-ledger.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';
import { PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';

const A = 'sub:d210-held-owner-a';
const T0 = Date.parse('2026-12-09T09:00:00Z');
const op = (label: string) => createHash('sha256').update(`d210-held\0${label}`).digest('hex').slice(0, 32);

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------- MOCK query store

type Doc = Record<string, unknown>;

class QueryStore {
  readonly docs = new Map<string, Doc>();
  transactions = 0;
  private queue: Promise<unknown> = Promise.resolve();

  ref(path: string) {
    const self = this;
    return { path, async get() { const d = self.docs.get(path); return { exists: d !== undefined, data: () => (d ? { ...d } : undefined) }; } };
  }

  collection(name: string) {
    const self = this;
    const query = (filters: Array<[string, unknown]>, order: string | null, after: unknown, limit: number | null) => ({
      where: (field: string, _op: string, value: unknown) => query([...filters, [field, value]], order, after, limit),
      orderBy: (field: unknown) => query(filters, field as string, after, limit),
      startAfter: (value: unknown) => query(filters, order, value, limit),
      limit: (n: number) => query(filters, order, after, n),
      async get() {
        let rows = [...self.docs.entries()]
          .filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/'))
          .map(([path, data]) => ({ id: path.slice(name.length + 1), data }))
          .filter((r) => filters.every(([f, v]) => r.data[f] === v));
        if (order) rows.sort((x, y) => String(x.data[order]).localeCompare(String(y.data[order])));
        if (order && after !== undefined) rows = rows.filter((r) => String(r.data[order]) > String(after));
        if (limit !== null) rows = rows.slice(0, limit);
        return { docs: rows.map((r) => ({ id: r.id, data: () => ({ ...r.data }) })) };
      },
    });
    return { doc: (id: string) => self.ref(`${name}/${id}`), ...query([], null, undefined, null) };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    this.transactions += 1;
    const run = this.queue.then(async () => {
      const pending = new Map<string, Doc | null>();
      const p = (ref: unknown) => (ref as { path: string }).path;
      const tx: FirestoreTransactionLike = {
        get: async (ref) => {
          const d = pending.has(p(ref)) ? pending.get(p(ref)) : this.docs.get(p(ref));
          return { exists: d != null, data: () => (d ? { ...d } : undefined) };
        },
        set: (ref, data) => { pending.set(p(ref), { ...data }); },
        update: (ref, data) => { pending.set(p(ref), { ...(this.docs.get(p(ref)) ?? {}), ...data }); },
        delete: (ref) => { pending.set(p(ref), null); },
      };
      const result = await fn(tx);
      for (const [path, data] of pending) {
        if (data === null) this.docs.delete(path);
        else this.docs.set(path, data);
      }
      return result;
    });
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }
}

const snapshot = (s: QueryStore) => JSON.stringify([...s.docs.entries()].sort());

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'ok';
  } catch (e) {
    if (e instanceof SpendError) return e.code;
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------- fixtures

const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

function seedOp(store: QueryStore, label: string, owner = A) {
  const operationId = op(label);
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr', status: 'waiting',
    createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000, sourceRequestId: `synthetic-src-${label}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
  return operationId;
}

function setOp(store: QueryStore, label: string, patch: Doc) {
  const path = `readingOperations/${op(label)}`;
  store.docs.set(path, { ...store.docs.get(path)!, ...patch });
}

const readyWithResult = (store: QueryStore, label: string) => {
  setOp(store, label, { status: 'ready', resultId: `synthetic-result-${label}` });
  store.docs.set(`${READING_OPERATION_RESULTS_COLLECTION}/${op(label)}`, {
    ownerUserId: A, operationId: op(label), readingType: 'coffee', resultId: `synthetic-result-${label}`,
  });
};
const stage = (store: QueryStore, label: string, state: string, owner = A) =>
  store.docs.set(`${READING_PROVIDER_STAGES_COLLECTION}/${op(label)}`, { operationId: op(label), ownerUserId: owner, state });

function seedEnergy(store: QueryStore, units: number) {
  const sourceRef = 'synthetic\0d210-held-lot';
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

function world() {
  const store = new QueryStore();
  const clock = { now: () => new Date(T0) };
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d210', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [standIn('fortune_pack'), standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: {},
    operationKindEvidence: coffeeV3Evidence,
  };
  const port = createSpendOrchestrator(store, clock, deps);
  const worker = createHeldReconcileWorker(store, clock, { ...deps, candidates: firestoreHeldCandidateSource(store as never) });
  const operator = createHeldOperatorPort(store, clock, deps);
  return { store, clock, deps, port, worker, operator };
}

const decisionPath = (label: string) => `spendDecisions/${decisionIdFor(A, op(label))}`;
const balance = (store: QueryStore) => store.docs.get(`energyBalances/${balanceId(A)}`);

/** Energy decisions parked held_unknown as DATA (the only user-port route is a vanished operation). */
async function heldEnergy(w: ReturnType<typeof world>, labels: string[]) {
  seedEnergy(w.store, 3 * labels.length + 1);
  for (const label of labels) {
    seedOp(w.store, label);
    expect(await w.port.reserve({ identityKey: A }, { operationId: op(label) })).toMatchObject({ kind: 'energy' });
    w.store.docs.set(decisionPath(label), { ...w.store.docs.get(decisionPath(label))!, state: 'held_unknown', heldAtMs: T0 });
  }
}

// ---------------------------------------------------------------- evidence → decision

describe('D-210 §5 held evidence table (persisted server records only)', () => {
  it('ready + stored result → consume; failed without result → refund; everything else stays held', async () => {
    const w = world();
    const labels = ['delivered', 'failed', 'unknown-stage', 'in-flight', 'ready-no-result', 'failed-with-result', 'processing', 'foreign-stage'];
    await heldEnergy(w, labels);
    readyWithResult(w.store, 'delivered');
    setOp(w.store, 'failed', { status: 'failed', failureCode: 'unavailable' });
    setOp(w.store, 'unknown-stage', { status: 'failed', failureCode: 'unavailable' });
    stage(w.store, 'unknown-stage', 'provider_outcome_unknown');
    setOp(w.store, 'in-flight', { status: 'failed', failureCode: 'unavailable' });
    stage(w.store, 'in-flight', 'in_flight');
    setOp(w.store, 'ready-no-result', { status: 'ready', resultId: 'synthetic-result-x' });
    setOp(w.store, 'failed-with-result', { status: 'failed', failureCode: 'unavailable' });
    w.store.docs.set(`${READING_OPERATION_RESULTS_COLLECTION}/${op('failed-with-result')}`, { ownerUserId: A, operationId: op('failed-with-result') });
    setOp(w.store, 'processing', { status: 'processing' });
    setOp(w.store, 'foreign-stage', { status: 'failed', failureCode: 'unavailable' });
    stage(w.store, 'foreign-stage', 'persisted', 'sub:someone-else');
    const report = await w.worker.runBatch({ limit: HELD_RECONCILE_MAX_BATCH });
    const byLabel = Object.fromEntries(labels.map((l) => [l, report.items.find((i) => i.decisionId === decisionIdFor(A, op(l)))?.outcome]));
    expect(byLabel).toEqual({
      delivered: 'committed', failed: 'released', 'unknown-stage': 'still_held', 'in-flight': 'still_held',
      'ready-no-result': 'still_held', 'failed-with-result': 'still_held', processing: 'still_held', 'foreign-stage': 'still_held',
    });
    expect(w.store.docs.get(`spendRecoveries/${decisionIdFor(A, op('delivered'))}`)).toMatchObject({ resolution: 'consume', via: 'evidence' });
    expect(w.store.docs.get(`spendRecoveries/${decisionIdFor(A, op('failed'))}`)).toMatchObject({ resolution: 'refund', via: 'evidence' });
    // 8 reservations of 3 → one consumed, one refunded, six still reserved.
    expect(balance(w.store)).toMatchObject({ available: 25 - 24 + 3, reserved: 18 });
  });

  it('missing operation record (TTL) → stays held for ANY age: no refund, no new balance or right', async () => {
    const w = world();
    seedEnergy(w.store, 13);
    seedOp(w.store, 'gone');
    await w.port.reserve({ identityKey: A }, { operationId: op('gone') });
    w.store.docs.delete(`readingOperations/${op('gone')}`);
    expect(await code(w.port.release({ identityKey: A, operationId: op('gone') }))).toBe('operation_gone');
    const held = snapshot(w.store);
    const report = await w.worker.runBatch({ limit: 5 });
    expect(report.items).toEqual([{ decisionId: decisionIdFor(A, op('gone')), outcome: 'still_held', code: null }]);
    expect(snapshot(w.store)).toBe(held);
    expect(balance(w.store)).toMatchObject({ available: 10, reserved: 3 });
    // The evidence model reads no timestamp: a window elapsed long ago is informational only.
    const e = await deriveHeldEvidence((ref) => ref.get(), w.store, { identityKey: A, operationId: op('gone') }, {
      evidenceWindowMs: 5 * 86_400_000, heldAtMs: 1, nowMs: T0 + 400 * 86_400_000,
    });
    expect(e).toEqual({ outcome: 'unknown', basis: 'operation_missing', windowElapsed: true });
    expect((await deriveHeldEvidence((ref) => ref.get(), w.store, { identityKey: A, operationId: op('gone') })).windowElapsed).toBeNull();
    await expect(deriveHeldEvidence((ref) => ref.get(), w.store, { identityKey: A, operationId: op('gone') }, {
      evidenceWindowMs: 0, heldAtMs: 1, nowMs: 2,
    })).rejects.toThrow('held_evidence_window_invalid');
  });
});

// ---------------------------------------------------------------- worker bounds

describe('D-210 §5 bounded worker', () => {
  it('batch limit 1..MAX, deterministic ascending scan with a cursor, one transaction per decision', async () => {
    const w = world();
    const labels = ['a', 'b', 'c', 'd', 'e'];
    await heldEnergy(w, labels);
    for (const l of labels) setOp(w.store, l, { status: 'failed', failureCode: 'unavailable' });
    for (const limit of [0, -1, 1.5, HELD_RECONCILE_MAX_BATCH + 1]) {
      expect(await code(w.worker.runBatch({ limit })), String(limit)).toBe('invalid_input');
    }
    expect(await code(w.worker.runBatch({ limit: 2, afterDecisionId: 'not-hex' }))).toBe('invalid_input');
    const sorted = labels.map((l) => decisionIdFor(A, op(l))).sort();
    const tx0 = w.store.transactions;
    const first = await w.worker.runBatch({ limit: 2 });
    expect(first.items.map((i) => i.decisionId)).toEqual(sorted.slice(0, 2));
    expect(first.nextCursor).toBe(sorted[1]);
    expect(w.store.transactions - tx0).toBe(2);
    // the released ones are no longer listed: the next batch continues from the cursor
    const second = await w.worker.runBatch({ limit: 2, afterDecisionId: first.nextCursor });
    expect(second.items.map((i) => i.decisionId)).toEqual(sorted.slice(2, 4));
    const third = await w.worker.runBatch({ limit: 2, afterDecisionId: second.nextCursor });
    expect(third.items.map((i) => i.decisionId)).toEqual(sorted.slice(4));
    expect(third.nextCursor).toBeNull();
    expect(balance(w.store)).toMatchObject({ available: 16, reserved: 0 });
  });

  it('runner: extra / unsorted / duplicate / out-of-range candidates are bounded and ordered; failures do not stop the batch', async () => {
    const ids = ['3', '1', '2', '1', '0'].map((n) => n.repeat(64));
    const seen: string[] = [];
    const report = await runHeldReconcileBatch({
      source: async () => ids.map((decisionId) => ({ decisionId, identityKey: A, operationId: op('x') })),
      reconcileOne: async (c: HeldCandidate) => {
        seen.push(c.decisionId);
        if (c.decisionId === '2'.repeat(64)) throw new SpendError('corrupt_state');
        return 'still_held';
      },
      limit: 3,
      afterDecisionId: '0'.repeat(64),
    });
    expect(seen).toEqual(['1'.repeat(64), '2'.repeat(64), '3'.repeat(64)]);
    expect(report.items.map((i) => [i.outcome, i.code])).toEqual([['still_held', null], ['failed', 'corrupt_state'], ['still_held', null]]);
    expect(report.nextCursor).toBe('3'.repeat(64));
  });

  it('idempotent: a settled decision reports not_held and writes nothing; a forged candidate fails', async () => {
    const w = world();
    await heldEnergy(w, ['i']);
    readyWithResult(w.store, 'i');
    expect((await w.worker.runBatch({ limit: 1 })).items[0].outcome).toBe('committed');
    const after = snapshot(w.store);
    const replay = await runHeldReconcileBatch({
      source: async () => [{ decisionId: decisionIdFor(A, op('i')), identityKey: A, operationId: op('i') }],
      reconcileOne: async () => 'not_held',
      limit: 1,
    });
    expect(replay.items[0].outcome).toBe('not_held');
    // through the real worker: the candidate list is the store query (held only) → empty
    expect((await w.worker.runBatch({ limit: 5 })).items).toEqual([]);
    expect(snapshot(w.store)).toBe(after);
    // forged candidate (decisionId not derived from identity + operation) → failed, nothing written
    const forgedWorker = createHeldReconcileWorker(w.store, w.clock, {
      ...w.deps,
      candidates: async () => [{ decisionId: 'a'.repeat(64), identityKey: A, operationId: op('i') }],
    });
    expect((await forgedWorker.runBatch({ limit: 1 })).items[0]).toMatchObject({ outcome: 'failed', code: 'corrupt_state' });
    expect(snapshot(w.store)).toBe(after);
  });

  it('deletion barrier: the candidate is skipped, nothing written', async () => {
    const w = world();
    await heldEnergy(w, ['del']);
    readyWithResult(w.store, 'del');
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(w.store);
    expect((await w.worker.runBatch({ limit: 1 })).items[0]).toMatchObject({ outcome: 'skipped_deleted', code: 'account_deleted' });
    expect(snapshot(w.store)).toBe(before);
  });

  it('production context: worker, operator port and operator authority are refused; not on the user port', () => {
    const w = world();
    expect(Object.keys(w.port).sort()).toEqual(['commit', 'release', 'reserve']);
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    expect(spendTestContextActive()).toBe(false);
    expect(() => createHeldReconcileWorker(w.store, w.clock, { ...w.deps, candidates: async () => [] })).toThrow('test_factory_not_allowed');
    expect(() => createHeldOperatorPort(w.store, w.clock, w.deps)).toThrow('test_factory_not_allowed');
    expect(() => issueHeldOperatorAuthority('operator:night-desk')).toThrow('test_factory_not_allowed');
  });

  it('static: held modules import no orchestrator, no route, no scheduler; nothing in src calls the local factories', () => {
    const dir = new URL('../src/energy/orchestrator/', import.meta.url);
    for (const file of ['held-evidence.ts', 'held-reconcile-worker.ts']) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      expect(source, file).not.toMatch(/spend-orchestrator(\.js)?'/);
      expect(source, file).not.toMatch(/from\s+'[^']*(routes|scheduler|cloud-tasks|express)/i);
      expect(source, file).not.toMatch(/four_view_v3|three_view_v3|coffeeCaptureContract/);
      expect(source.includes('\r\n'), file).toBe(false);
    }
    const walk = (u: URL): URL[] => readdirSync(u, { withFileTypes: true }).flatMap((d) =>
      d.isDirectory() ? walk(new URL(`${d.name}/`, u)) : d.name.endsWith('.ts') ? [new URL(d.name, u)] : []);
    const self = new URL('../src/energy/orchestrator/spend-orchestrator.ts', import.meta.url).href;
    const workerFile = new URL('../src/energy/orchestrator/held-reconcile-worker.ts', import.meta.url).href;
    const coffeeResolver = new URL('../src/reading/coffee-spend-port-resolver.ts', import.meta.url).href;
    for (const file of walk(new URL('../src/', import.meta.url))) {
      if (file.href === self) continue;
      // code only (comments may name the factories)
      const text = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      // FIX 26 — coffee spend resolver may call createHeldReconcileWorker; word-boundary
      // so createQaHeldReconcileWorker in index.ts does not false-match.
      if (file.href === coffeeResolver) {
        expect(text, file.pathname).toMatch(/\bcreateHeldReconcileWorker\b/);
        expect(text, file.pathname).not.toMatch(/\bcreateHeldOperatorPort\b/);
      } else {
        expect(text, file.pathname).not.toMatch(/\bcreateHeldReconcileWorker\b|\bcreateHeldOperatorPort\b|\bcreateSpendReadingFlowSettle\b/);
      }
      // the authority is minted only where it is defined (no src caller)
      if (file.href !== workerFile) expect(text, file.pathname).not.toMatch(/issueHeldOperatorAuthority/);
    }
  });
});

// ---------------------------------------------------------------- operator

describe('D-210 §5 operator step (recorded manual decision)', () => {
  const REASON = 'synthetic: provider log reviewed, reading never delivered';

  it('user context refused: a uid string, a user auth object, a forged / spread authority → operator_not_authorized; nothing written', async () => {
    const w = world();
    await heldEnergy(w, ['u']);
    const before = snapshot(w.store);
    const authority = issueHeldOperatorAuthority('operator:night-desk');
    for (const bad of [A, { identityKey: A }, { kind: 'held_operator', operatorId: 'operator:night-desk' }, { ...authority }, null]) {
      expect(await code(w.operator.settleHeld(bad, { identityKey: A, operationId: op('u'), resolution: 'refund', reason: REASON })), JSON.stringify(bad))
        .toBe('operator_not_authorized');
    }
    expect(() => issueHeldOperatorAuthority(A)).toThrow('operator_not_authorized');
    // an operator never settles their own decision
    const selfOp = 'operator:self-user';
    const selfAuthority = issueHeldOperatorAuthority(selfOp);
    expect(await code(w.operator.settleHeld(selfAuthority, { identityKey: selfOp, operationId: op('u'), resolution: 'refund', reason: REASON })))
      .toBe('operator_not_authorized');
    expect(snapshot(w.store)).toBe(before);
  });

  it('PO §5: unknown evidence (missing operation / provider outcome unknown) → refund AND consume refused (reservation_held), nothing written', async () => {
    const w = world();
    await heldEnergy(w, ['m', 'u']);
    w.store.docs.delete(`readingOperations/${op('m')}`); // TTL: missing record
    setOp(w.store, 'u', { status: 'failed', failureCode: 'unavailable' });
    stage(w.store, 'u', 'provider_outcome_unknown');
    const authority = issueHeldOperatorAuthority('operator:night-desk');
    const before = snapshot(w.store);
    for (const label of ['m', 'u']) {
      for (const resolution of ['refund', 'consume'] as const) {
        expect(await code(w.operator.settleHeld(authority, { identityKey: A, operationId: op(label), resolution, reason: REASON })), `${label}:${resolution}`)
          .toBe('reservation_held');
      }
    }
    expect(snapshot(w.store)).toBe(before);
    expect([...w.store.docs.keys()].filter((k) => k.startsWith('spendRecoveries/'))).toEqual([]);
    // two reservations of 3 out of 7: still reserved, no refund, no new balance
    expect(balance(w.store)).toMatchObject({ available: 1, reserved: 6 });
    expect(w.store.docs.get(decisionPath('m'))?.state).toBe('held_unknown');
  });

  it('evidence-consistent operator refund (not_delivered): reason mandatory; recorded once with operator id, reason and basis; replay / mismatch', async () => {
    const w = world();
    await heldEnergy(w, ['n']);
    setOp(w.store, 'n', { status: 'failed', failureCode: 'unavailable' });
    const authority = issueHeldOperatorAuthority('operator:night-desk');
    const input = { identityKey: A, operationId: op('n'), resolution: 'refund' as const, reason: REASON };
    for (const reason of ['', 'too short', 'x'.repeat(501), 'line\nbreak reason text']) {
      expect(await code(w.operator.settleHeld(authority, { ...input, reason })), reason).toBe('invalid_input');
    }
    expect(await code(w.operator.settleHeld(authority, { ...input, resolution: 'unknown' as never }))).toBe('invalid_input');
    expect(await w.operator.settleHeld(authority, input)).toMatchObject({ state: 'released', replayed: false, resolved: true });
    expect(w.store.docs.get(`spendRecoveries/${decisionIdFor(A, op('n'))}`)).toMatchObject({
      resolution: 'refund', previousState: 'held_unknown', via: 'operator', operatorId: 'operator:night-desk',
      reason: REASON, evidenceBasis: 'failed_not_delivered',
    });
    expect(balance(w.store)).toMatchObject({ available: 4, reserved: 0 });
    const after = snapshot(w.store);
    expect(await w.operator.settleHeld(authority, input)).toMatchObject({ state: 'released', replayed: true });
    expect(await code(w.operator.settleHeld(authority, { ...input, resolution: 'consume' }))).toBe('replay_mismatch');
    expect(snapshot(w.store)).toBe(after);
  });

  it('an operator decision may not contradict persisted evidence; a reserved decision is not_held', async () => {
    const w = world();
    await heldEnergy(w, ['d', 'f', 'r']);
    // 'r' back to a plain reservation (not held)
    w.store.docs.set(decisionPath('r'), { ...w.store.docs.get(decisionPath('r'))!, state: 'reserved', heldAtMs: null });
    readyWithResult(w.store, 'd');
    setOp(w.store, 'f', { status: 'failed', failureCode: 'unavailable' });
    const authority = issueHeldOperatorAuthority('operator:night-desk');
    const before = snapshot(w.store);
    expect(await code(w.operator.settleHeld(authority, { identityKey: A, operationId: op('d'), resolution: 'refund', reason: REASON }))).toBe('invalid_state');
    expect(await code(w.operator.settleHeld(authority, { identityKey: A, operationId: op('f'), resolution: 'consume', reason: REASON }))).toBe('invalid_state');
    expect(snapshot(w.store)).toBe(before);
    expect(await code(w.operator.settleHeld(authority, { identityKey: A, operationId: op('r'), resolution: 'refund', reason: REASON }))).toBe('not_held');
  });
});

// ---------------------------------------------------------------- legacy holds (read only)

describe('D-210 §5 legacy reading-entitlement holds: read-only classifier (no migration, no refund, no count)', () => {
  it('classifies one hold per call from persisted records; never writes, never opens a transaction', async () => {
    const store = new QueryStore();
    const hold = (id: string, extra: Doc) => store.docs.set(`${READING_ENTITLEMENT_COLLECTIONS.holds}/${id}`, {
      ownerUserId: A, feature: 'coffee', sourceRequestId: `src-${id}`, atMs: 1_000, state: 'held', purchaseId: 'p1', ...extra,
    });
    seedOp(store, 'h-delivered');
    readyWithResult(store, 'h-delivered');
    seedOp(store, 'h-failed');
    setOp(store, 'h-failed', { status: 'failed', failureCode: 'unavailable' });
    seedOp(store, 'h-unknown');
    setOp(store, 'h-unknown', { status: 'failed', failureCode: 'unavailable' });
    stage(store, 'h-unknown', 'provider_outcome_unknown');
    hold('delivered', { operationId: op('h-delivered') });
    store.docs.set(`${READING_ENTITLEMENT_COLLECTIONS.byOperation}/${op('h-delivered')}`, { holdId: 'delivered', ownerUserId: A });
    hold('failed', { operationId: op('h-failed') });
    hold('unknown', { operationId: op('h-unknown') });
    hold('gone', { operationId: op('h-gone') });
    hold('stuck', { operationId: 'pending' });
    store.docs.set(`${READING_ENTITLEMENT_COLLECTIONS.open}/${readingDocId(A)}`, { items: [{ sourceRequestId: 'src-stuck', feature: 'coffee', operationId: 'pending', atMs: 1 }] });
    hold('restored', { operationId: op('h-failed'), state: 'restored' });
    hold('broken', { feature: 'tarot' });
    const before = snapshot(store);
    const classify = (id: string) => classifyLegacyEntitlementHold(store as never, id);
    expect(await classify('delivered')).toMatchObject({ classification: 'delivered_keep', basis: 'ready_with_result', operationBound: true });
    expect(await classify('failed')).toMatchObject({ classification: 'refund_candidate', basis: 'failed_not_delivered', operationBound: false });
    expect(await classify('unknown')).toMatchObject({ classification: 'unknown_keep', basis: 'provider_outcome_unknown' });
    expect(await classify('gone')).toMatchObject({ classification: 'unknown_keep', basis: 'operation_missing' });
    expect(await classify('stuck')).toMatchObject({ classification: 'no_operation_keep', openListed: true });
    expect(await classify('restored')).toMatchObject({ classification: 'not_held' });
    expect(await classify('broken')).toMatchObject({ classification: 'invalid' });
    expect(await classify('absent')).toMatchObject({ classification: 'not_found' });
    await expect(classify('../x')).rejects.toThrow('legacy_hold_id_invalid');
    expect(snapshot(store)).toBe(before);
    expect(store.transactions).toBe(0);
  });
});

// ---------------------------------------------------------------- drift guards

describe('D-210 drift guards (mirrored collection names)', () => {
  it('mirrors equal the source modules', () => {
    const read = (p: string) => readFileSync(new URL(p, import.meta.url), 'utf8');
    expect(read('../src/reading/provider-stage-repository.ts')).toContain(`collection('${READING_PROVIDER_STAGES_COLLECTION}')`);
    expect(read('../src/reading/reading-credit-ledger.ts')).toContain(`collection('${READING_OPERATION_RESULTS_COLLECTION}')`);
    expect(read('../src/reading/reading-credit-ledger.ts')).toContain(`const BY_OP = '${READING_CREDIT_BY_OPERATION_COLLECTION}';`);
    expect(LEGACY_ENTITLEMENT_COLLECTIONS).toEqual({
      holds: READING_ENTITLEMENT_COLLECTIONS.holds,
      byOperation: READING_ENTITLEMENT_COLLECTIONS.byOperation,
      open: READING_ENTITLEMENT_COLLECTIONS.open,
    });
  });
});
