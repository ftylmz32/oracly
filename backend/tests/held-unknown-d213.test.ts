/**
 * D-213 — PO-2 hold, PO-4 ledger sync, PO-5 evidence and the PO-5 (b)
 * controlled refund (policy exception) of held spend decisions.
 *
 * LOCAL ONLY: in-memory MOCK stores (StrictStore: buffered writes, read after
 * write refused, optional fault injection; RacingStore: optimistic
 * concurrency with retry — a model of Firestore transactions, NOT Firestore),
 * synthetic owners / credits / energy / operations, the real
 * `FirestoreReadingCreditLedger`, `FortunePackAdapter`, `FirestoreEnergyLedger`
 * and spend engine; the E-07 operation transition port and the late
 * `persistOnce` are TEST DOUBLES. No Firestore, no emulator, no route, no
 * scheduler, no production. The "production context" is simulated with
 * environment stubs only. Nothing here is production evidence.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId, findAccountDeletedError } from '../src/account/deletion-barrier.js';
import type { CommerceSweepStore } from '../src/account/owner-commerce-sweep.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import {
  balanceId,
  ENERGY_CONSUMPTION_PRIORITY,
  lotIdFor,
  reservationIdFor,
  sourceRefHashFor,
} from '../src/energy/energy-ledger-model.js';
import { FortunePackAdapter } from '../src/energy/orchestrator/adapters/index.js';
import { issueHeldOperatorAuthority } from '../src/energy/orchestrator/held-reconcile-worker.js';
import {
  PO_D213_HELD_DEADLINES,
  readDecisionState,
  readSpendUserStatus,
  SPEND_COMMERCIAL_RISK,
  SPEND_HELD_REVIEWS,
} from '../src/energy/orchestrator/held-support.js';
import {
  issueAdapterHold,
  issueAdapterSettle,
  type ProtectedRightAdapter,
} from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor, SpendError, spendEventIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import { READING_CREDIT_RECOVERIES_COLLECTION } from '../src/energy/orchestrator/spend-operation-binding.js';
import { sweepOwnerSpendRecords } from '../src/energy/orchestrator/spend-owner-sweep.js';
import {
  createHeldOperatorPort,
  createHeldReconcileWorker,
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import { PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  parseStoredRecord,
  toStoredDocument,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import {
  bindPaidReadingSettlement,
  holdUnknownPaidReading,
  type OperationTransitionPort,
} from '../src/reading/paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:d213-held-owner-a';
const HOUR = 3_600_000;
const WINDOW = 120 * HOUR;
const T0 = Date.parse('2026-12-09T09:00:00Z');
const RESULT_ID = 'result-d213-0001';
const REASON = 'synthetic: provider log has no outcome after the evidence window';
const REASON_CODE = 'provider_outcome_unresolved';
const op = (n: number) => n.toString(16).padStart(32, 'e');

afterEach(() => {
  vi.unstubAllEnvs();
});

// ---------------------------------------------------------------- MOCK stores

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

/** Serialized MOCK store; buffered writes; read after write refused; fault injection. */
class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readonly commits: Write[][] = [];
  failGet: ((path: string) => boolean) | null = null;
  failSet: ((path: string) => boolean) | null = null;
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
    const self = this;
    return {
      doc: (id: string) => this.ref(`${name}/${id}`),
      where: (field: string, _op: '==', value: unknown) => ({
        async get() {
          const docs = [...self.docs.entries()]
            .filter(([p, d]) => p.startsWith(`${name}/`) && d[field] === value)
            .map(([p, d]) => ({ id: p.slice(name.length + 1), ref: self.ref(p), data: () => structuredClone(d) }));
          return { docs, empty: docs.length === 0, size: docs.length };
        },
      }),
    };
  }

  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const run = this.queue.then(() => this.execute(fn));
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async execute<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    const writes: Write[] = [];
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: (ref) => {
        if (writes.length > 0) throw new Error(SDK_READ_AFTER_WRITE);
        if (this.failGet?.(path(ref))) return Promise.reject(new Error('injected_read_failure'));
        const data = this.docs.get(path(ref));
        return Promise.resolve({ exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) });
      },
      set: (ref, data) => {
        if (this.failSet?.(path(ref))) throw new Error('injected_write_failure');
        writes.push({ op: 'set', path: path(ref), data: structuredClone(data) });
      },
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

/**
 * OPTIMISTIC-CONCURRENCY MOCK (model of Firestore transactions, not
 * Firestore): transactions run concurrently; at commit every read version
 * must be unchanged, else the callback is re-run (bounded). The validate +
 * apply step is synchronous, so exactly one of two conflicting commits wins.
 */
class RacingStore extends StrictStore {
  private readonly versions = new Map<string, number>();
  retries = 0;

  override runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return this.optimistic(fn, 0);
  }

  private async optimistic<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>, attempt: number): Promise<T> {
    const reads = new Map<string, number>();
    const writes: Write[] = [];
    const path = (ref: unknown) => (ref as { path: string }).path;
    const tx: FirestoreTransactionLike = {
      get: async (ref) => {
        if (writes.length > 0) throw new Error(SDK_READ_AFTER_WRITE);
        await new Promise((r) => setTimeout(r, 0)); // yield: let the other transaction interleave
        const p = path(ref);
        reads.set(p, this.versions.get(p) ?? 0);
        const data = this.docs.get(p);
        return { exists: data !== undefined, data: () => (data ? structuredClone(data) : undefined) };
      },
      set: (ref, data) => { writes.push({ op: 'set', path: path(ref), data: structuredClone(data) }); },
      update: (ref, data) => { writes.push({ op: 'update', path: path(ref), data: structuredClone(data) }); },
      delete: (ref) => { writes.push({ op: 'delete', path: path(ref) }); },
    };
    const result = await fn(tx);
    const stale = [...reads].some(([p, v]) => (this.versions.get(p) ?? 0) !== v);
    if (stale) {
      if (attempt >= 8) throw new Error('aborted_too_often');
      this.retries += 1;
      return this.optimistic(fn, attempt + 1);
    }
    for (const w of writes) {
      this.versions.set(w.path, (this.versions.get(w.path) ?? 0) + 1);
      if (w.op === 'delete') this.docs.delete(w.path);
      else if (w.op === 'set') this.docs.set(w.path, w.data!);
      else this.docs.set(w.path, { ...(this.docs.get(w.path) ?? {}), ...w.data });
    }
    this.commits.push(writes);
    return result;
  }
}

const snapshot = (s: StrictStore) => JSON.stringify([...s.docs.entries()].sort());
const prefixed = (s: StrictStore, prefix: string) => JSON.stringify([...s.docs.entries()].filter(([p]) => p.startsWith(prefix)).sort());

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (findAccountDeletedError(e)) return 'account_deleted';
    if (e instanceof SpendError) return e.code;
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

// ---------------------------------------------------------------- fixtures

/** D-210 §6: SYNTHETIC kind evidence (test runner context only). */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

function seedOperation(store: StrictStore, operationId: string) {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: A, readingType: 'coffee', language: 'tr', status: 'waiting',
    createdAtMs: T0 - 60_000, readyAtMs: T0 - 59_000, updatedAtMs: T0 - 60_000, sourceRequestId: `src-${operationId.slice(0, 8)}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
    executionMode: null, coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
}

const setOp = (store: StrictStore, operationId: string, patch: Doc) =>
  store.docs.set(`readingOperations/${operationId}`, { ...store.docs.get(`readingOperations/${operationId}`)!, ...patch });
const setStage = (store: StrictStore, operationId: string, state: string) =>
  store.docs.set(`readingProviderStages/${operationId}`, { operationId, ownerUserId: A, state, attemptCount: 1 });
const seedResult = (store: StrictStore, operationId: string) =>
  store.docs.set(`readingOperationResults/${operationId}`, { ownerUserId: A, operationId, readingType: 'coffee', resultId: RESULT_ID });
/** Late provider success as the reading layer would persist it (TEST DOUBLE of persistOnce + ready). */
const lateSuccess = (store: StrictStore, operationId: string) => {
  seedResult(store, operationId);
  setOp(store, operationId, { status: 'ready', resultId: RESULT_ID });
  setStage(store, operationId, 'persisted');
};

function seedEnergy(store: StrictStore, units: number) {
  const sourceRef = 'synthetic\0d213-held-lot';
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

const standIn = (adapterId: 'reading_commerce' | 'deep_tarot_pass'): ProtectedRightAdapter => Object.freeze({
  adapterId, supports: () => false, prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); }, getHolding: async () => 0,
});

/** E-07 transition port TEST DOUBLE (operation document only; no admission slot in this mock). */
function transitionDouble(store: StrictStore): OperationTransitionPort {
  return {
    async prepareTransitionWithin(tx, input, apply) {
      const ref = store.collection('readingOperations').doc(input.operationId);
      const current = parseStoredRecord((await tx.get(ref)).data());
      if (!current || current.ownerUserId !== input.ownerUserId) throw new Error('transition_not_found');
      const next = apply(current);
      return Object.freeze({ next, apply: () => tx.set(ref, toStoredDocument(next)) });
    },
  };
}

const toReady = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'ready', resultId: RESULT_ID, failureCode: null, updatedAtMs: T0 });

type WorldOptions = { store?: StrictStore; fortune?: boolean; commerce?: ProtectedRightAdapter; credits?: number; energy?: number };

async function world(opts: WorldOptions = {}) {
  const store = opts.store ?? new StrictStore();
  let nowMs = T0;
  const clock = { now: () => new Date(nowMs) };
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  if (opts.fortune && !opts.store) await ledger.grant({ ownerUserId: A, units: (opts.credits ?? 3) as 1 | 3, grantKey: 'g1' });
  if (!opts.store) seedEnergy(store, opts.energy ?? 13);
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d213', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [new FortunePackAdapter(ledger), opts.commerce ?? standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: { coffee: opts.commerce ? ['reading_commerce'] : opts.fortune ? ['fortune_pack'] : [] },
    operationKindEvidence: coffeeV3Evidence,
  };
  const heldCandidates = async () => [...store.docs.entries()]
    .filter(([p, d]) => p.startsWith('spendDecisions/') && d.state === 'held_unknown')
    .map(([, d]) => ({ decisionId: d.decisionId as string, identityKey: d.identityKey as string, operationId: d.operationId as string }))
    .sort((x, y) => (x.decisionId < y.decisionId ? -1 : 1));
  const port = createSpendOrchestrator(store, clock, deps);
  const flowSettle = createSpendReadingFlowSettle(store, clock, deps);
  const transition = transitionDouble(store);
  const settle = bindPaidReadingSettlement(store, clock, ledger, flowSettle, transition);
  const worker = createHeldReconcileWorker(store, clock, { ...deps, candidates: heldCandidates });
  const operator = createHeldOperatorPort(store, clock, { ...deps, operationTransition: transition });
  const hold = (operationId: string) => holdUnknownPaidReading(store, clock, ledger, flowSettle, { ownerUserId: A, operationId });
  return {
    store, ledger, deps, port, flowSettle, settle, worker, operator, hold, clock,
    setNow: (ms: number) => { nowMs = ms; },
  };
}

type World = Awaited<ReturnType<typeof world>>;

/** Reserved decision (energy or fortune) on a `processing` operation whose provider outcome is unknown. */
async function reservedUnknown(w: World, n: number) {
  const operationId = op(n);
  seedOperation(w.store, operationId);
  await w.port.reserve({ identityKey: A }, { operationId });
  setOp(w.store, operationId, { status: 'processing', executionStartedAtMs: T0 - 30_000 });
  setStage(w.store, operationId, 'provider_outcome_unknown');
  return { operationId, decisionId: decisionIdFor(A, operationId) };
}

const decisionOf = (s: StrictStore, id: string) => s.docs.get(`spendDecisions/${id}`)!;
const reviewOf = (s: StrictStore, id: string) => s.docs.get(`${SPEND_HELD_REVIEWS}/${id}`);
const creditOf = (s: StrictStore, operationId: string) => {
  const link = s.docs.get(`readingCreditByOperation/${operationId}`);
  return link ? s.docs.get(`readingCredits/${link.creditId as string}`) : undefined;
};
const balance = (s: StrictStore) => s.docs.get(`energyBalances/${balanceId(A)}`);
const reservation = (s: StrictStore, operationId: string) => s.docs.get(`energyReservations/${reservationIdFor(A, operationId)}`);
const authority = () => issueHeldOperatorAuthority('operator:night-desk');
const refundInput = (operationId: string) => ({ identityKey: A, operationId, reasonCode: REASON_CODE, reason: REASON });

// ================================================================ PO-2 hold

describe('D-213 PO-2 — atomic server hold (decision + fortune ledger + durable record, one transaction)', () => {
  it('fortune: credit held_unknown + decision held + hold event + durable record in ONE commit; operation unchanged (processing)', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 1);
    const opBefore = JSON.stringify(w.store.docs.get(`readingOperations/${operationId}`));
    const commits = w.store.commits.length;
    expect(await w.hold(operationId)).toBe('held');
    expect(w.store.commits.length - commits).toBe(1);
    const paths = w.store.commits[w.store.commits.length - 1].map((x) => x.path.replace(/^readingCreditEvents\/.*/, 'readingCreditEvents/*'));
    expect(paths).toEqual(expect.arrayContaining([
      `spendDecisions/${decisionId}`, `spendEvents/${spendEventIdFor(decisionId, 'hold')}`, `${SPEND_HELD_REVIEWS}/${decisionId}`,
      `readingOperations/${operationId}`,
    ]));
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: T0 });
    expect(decisionOf(w.store, decisionId)).toMatchObject({ state: 'held_unknown', heldAtMs: T0, settledAtMs: null });
    expect(JSON.parse(opBefore)).toMatchObject({ status: 'processing' });
    expect(w.store.docs.get(`readingOperations/${operationId}`)).toMatchObject({ status: 'processing', resultId: null });
    expect(w.store.docs.get(`readingOperations/${operationId}`)).toEqual(JSON.parse(opBefore));
    const review = reviewOf(w.store, decisionId)!;
    expect(review).toEqual({
      schemaVersion: 2, decisionId, readingKind: 'coffee', kind: 'protected', adapterId: 'fortune_pack',
      sourceKind: 'fortune_pack', sourceUnits: 1, firstHeldAtMs: T0, enqueuedAtMs: T0,
      autoDueAtMs: T0 + HOUR, manualDueAtMs: T0 + 72 * HOUR, evidenceWindowEndsAtMs: T0 + WINDOW,
      snapshot: {
        evidenceBasisAtHold: 'provider_outcome_unknown', stageStateAtHold: 'provider_outcome_unknown',
        stageAttemptCountAtHold: 1, operationStatusAtHold: 'processing', resultPresentAtHold: false,
      },
      status: 'open', closure: null,
    });
    // identity-free
    const json = JSON.stringify(review);
    expect(json).not.toContain(A);
    expect(json).not.toContain(operationId);
    expect(PO_D213_HELD_DEADLINES).toEqual({ autoReconcileMs: HOUR, manualReviewMs: 72 * HOUR, evidenceWindowMs: WINDOW });
  });

  it('energy: decision held + durable record; the reservation stays reserved; no energy-ledger write', async () => {
    const w = await world();
    const { operationId, decisionId } = await reservedUnknown(w, 2);
    const energyBefore = prefixed(w.store, 'energy');
    expect(await w.hold(operationId)).toBe('held');
    expect(prefixed(w.store, 'energy')).toBe(energyBefore);
    expect(reservation(w.store, operationId)).toMatchObject({ state: 'reserved', amount: 3 });
    expect(reviewOf(w.store, decisionId)).toMatchObject({ sourceKind: 'energy', sourceUnits: 3, kind: 'energy', adapterId: null, status: 'open' });
  });

  it('fault injection: the durable record (or the decision) cannot be written → NOTHING is written (no partial hold)', async () => {
    for (const target of [SPEND_HELD_REVIEWS, 'spendDecisions', 'readingCredits']) {
      const w = await world({ fortune: true });
      const { operationId, decisionId } = await reservedUnknown(w, 3);
      const before = snapshot(w.store);
      w.store.failSet = (p) => p.startsWith(`${target}/`);
      expect(await code(w.hold(operationId)), target).not.toBe('ok');
      expect(snapshot(w.store), target).toBe(before);
      expect(creditOf(w.store, operationId)?.state).toBe('reserved');
      expect(decisionOf(w.store, decisionId).state).toBe('reserved');
    }
  });

  it('server preconditions: stage not unknown / in_flight, stored result, fence, operation not processing → refused, nothing written', async () => {
    const w = await world({ energy: 30 });
    const cases: Array<[string, (operationId: string) => void, string]> = [
      ['no stage', (o) => w.store.docs.delete(`readingProviderStages/${o}`), 'invalid_state'],
      ['stage completed', (o) => setStage(w.store, o, 'provider_completed'), 'invalid_state'],
      ['stored result', (o) => seedResult(w.store, o), 'invalid_state'],
      ['fence', (o) => w.store.docs.set(`readingCreditFences/${o}`, { schemaVersion: 1, ownerUserId: A, operationId: o, reason: 'refund', atMs: 1 }), 'invalid_state'],
      ['operation failed', (o) => setOp(w.store, o, { status: 'failed', failureCode: 'unavailable' }), 'invalid_state'],
    ];
    let n = 10;
    for (const [label, mutate, expected] of cases) {
      const { operationId } = await reservedUnknown(w, n++);
      mutate(operationId);
      const before = snapshot(w.store);
      expect(await code(w.hold(operationId)), label).toBe(expected);
      expect(snapshot(w.store), label).toBe(before);
    }
    // in_flight is accepted (a call may be running; the outcome is not known)
    const { operationId } = await reservedUnknown(w, 20);
    setStage(w.store, operationId, 'in_flight');
    expect(await w.hold(operationId)).toBe('held');
  });

  it('repeated hold writes nothing; heldAtMs / firstHeldAtMs never reset (clock moved, retries)', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 4);
    await w.hold(operationId);
    const after = snapshot(w.store);
    for (const later of [T0 + HOUR, T0 + 100 * HOUR, T0 + 10 * WINDOW]) {
      w.setNow(later);
      const commits = w.store.commits.length;
      expect(await w.hold(operationId)).toBe('replayed');
      expect(w.store.commits.slice(commits).flat()).toEqual([]);
    }
    expect(snapshot(w.store)).toBe(after);
    expect(reviewOf(w.store, decisionId)).toMatchObject({ firstHeldAtMs: T0, evidenceWindowEndsAtMs: T0 + WINDOW });
    expect(decisionOf(w.store, decisionId).heldAtMs).toBe(T0);
  });

  it('B-1 time manipulation: the hold time comes from the engine clock; a caller nowMs beyond the tolerance is refused (nothing written)', async () => {
    const w = await world();
    const { operationId, decisionId } = await reservedUnknown(w, 7);
    const holdAt = (ms: number) => holdUnknownPaidReading(w.store, { now: () => new Date(ms) }, w.ledger, w.flowSettle, { ownerUserId: A, operationId });
    const before = snapshot(w.store);
    for (const ms of [T0 - 10 * WINDOW, T0 - WINDOW, T0 - 61_000, T0 + 61_000]) {
      expect(await code(holdAt(ms)), String(ms)).toBe('invalid_input');
      expect(snapshot(w.store)).toBe(before);
    }
    // within the tolerance: accepted, but the stored times are the ENGINE clock
    expect(await holdAt(T0 - 30_000)).toBe('held');
    expect(decisionOf(w.store, decisionId).heldAtMs).toBe(T0);
    expect(reviewOf(w.store, decisionId)).toMatchObject({ firstHeldAtMs: T0, evidenceWindowEndsAtMs: T0 + WINDOW });
    w.setNow(T0 + WINDOW - 1);
    expect(await code(w.operator.controlledRefundHeld(authority(), refundInput(operationId)))).toBe('evidence_window_open');
  });

  it('the client cannot hold or settle a held decision: user port has no hold; commit / release → reservation_held / settled_by_reading_flow', async () => {
    const w = await world();
    const { operationId } = await reservedUnknown(w, 5);
    await w.hold(operationId);
    expect(Object.keys(w.port).sort()).toEqual(['commit', 'release', 'reserve']);
    const before = snapshot(w.store);
    expect(await code(w.port.release({ identityKey: A, operationId }))).toBe('reservation_held');
    setOp(w.store, operationId, { status: 'ready', resultId: RESULT_ID });
    const mid = snapshot(w.store);
    expect(await code(w.port.commit({ identityKey: A, operationId }))).toBe('reservation_held');
    expect(snapshot(w.store)).toBe(mid);
    setOp(w.store, operationId, { status: 'processing', resultId: null });
    expect(snapshot(w.store)).toBe(before);
    // a client body carrying anything but operationId is refused
    expect(await code(w.port.reserve({ identityKey: A }, { operationId, action: 'hold' }))).toBe('invalid_input');
  });

  it('D-209 TTL path (reserved + operation gone) writes the durable record in the same transaction; it stays unknown', async () => {
    const w = await world();
    const operationId = op(6);
    seedOperation(w.store, operationId);
    await w.port.reserve({ identityKey: A }, { operationId });
    w.store.docs.delete(`readingOperations/${operationId}`);
    expect(await code(w.port.release({ identityKey: A, operationId }))).toBe('operation_gone');
    const decisionId = decisionIdFor(A, operationId);
    expect(reviewOf(w.store, decisionId)).toMatchObject({
      firstHeldAtMs: T0, status: 'open',
      snapshot: { evidenceBasisAtHold: 'operation_missing', operationStatusAtHold: null, resultPresentAtHold: false },
    });
    // worker: missing record is never evidence → still held, nothing written (any age)
    w.setNow(T0 + 10 * WINDOW);
    const before = snapshot(w.store);
    expect((await w.worker.runBatch({ limit: 5 })).items).toEqual([{ decisionId, outcome: 'still_held', code: null }]);
    expect(snapshot(w.store)).toBe(before);
    expect(balance(w.store)).toMatchObject({ available: 10, reserved: 3 });
  });
});

// ================================================================ PO-5 evidence / late success

describe('D-213 PO-5 — live evidence only; late provider success', () => {
  it('energy: held → late result persisted + ready → worker delivered → commit (review closed); never refunded', async () => {
    const w = await world();
    const { operationId, decisionId } = await reservedUnknown(w, 30);
    await w.hold(operationId);
    // K19: processing + stored result is NOT delivered → still held, nothing written
    seedResult(w.store, operationId);
    let before = snapshot(w.store);
    expect((await w.worker.runBatch({ limit: 5 })).items[0]).toMatchObject({ outcome: 'still_held' });
    expect(snapshot(w.store)).toBe(before);
    lateSuccess(w.store, operationId);
    w.setNow(T0 + 2 * HOUR);
    expect((await w.worker.runBatch({ limit: 5 })).items[0]).toMatchObject({ decisionId, outcome: 'committed' });
    expect(reservation(w.store, operationId)?.state).toBe('committed');
    expect(balance(w.store)).toMatchObject({ available: 10, reserved: 0 });
    expect(reviewOf(w.store, decisionId)).toMatchObject({ status: 'closed', firstHeldAtMs: T0, closure: { type: 'evidence', resolution: 'consume', decidedAtMs: T0 + 2 * HOUR } });
    // idempotent worker
    before = snapshot(w.store);
    expect((await w.worker.runBatch({ limit: 5 })).items).toEqual([]);
    expect(snapshot(w.store)).toBe(before);
  });

  it('the snapshot is never evidence: a held energy decision whose reservation is already final → corrupt_state, no repair', async () => {
    const w = await world();
    const { operationId } = await reservedUnknown(w, 31);
    await w.hold(operationId);
    const path = `energyReservations/${reservationIdFor(A, operationId)}`;
    w.store.docs.set(path, { ...w.store.docs.get(path)!, state: 'released' });
    const before = snapshot(w.store);
    expect((await w.worker.runBatch({ limit: 5 })).items[0]).toMatchObject({ outcome: 'failed', code: 'corrupt_state' });
    expect(snapshot(w.store)).toBe(before);
  });
});

// ================================================================ P1-2 held completion (PO-5 delivered → consumption)

describe('D-213 P1-2 — a held decision is committed by its reading-flow completion carrying the delivery proof (no permanent lock)', () => {
  /** Late persist of the reading layer (TEST DOUBLE): result stored, stage persisted, operation still processing. */
  const persistResult = (store: StrictStore, operationId: string) => {
    seedResult(store, operationId);
    setStage(store, operationId, 'persisted');
  };

  it('energy: held + persisted result + completion → ONE commit: op ready, decision committed, energy consumed, review closed (evidence)', async () => {
    const w = await world();
    const { operationId, decisionId } = await reservedUnknown(w, 120);
    await w.hold(operationId);
    persistResult(w.store, operationId);
    w.setNow(T0 + 3 * HOUR);
    const commits = w.store.commits.length;
    const next = await w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' });
    expect(next?.status).toBe('ready');
    expect(w.store.commits.length - commits).toBe(1);
    expect(w.store.docs.get(`readingOperations/${operationId}`)).toMatchObject({ status: 'ready', resultId: RESULT_ID });
    expect(decisionOf(w.store, decisionId)).toMatchObject({ state: 'committed', settledAtMs: T0 + 3 * HOUR });
    expect(reservation(w.store, operationId)?.state).toBe('committed');
    expect(balance(w.store)).toMatchObject({ available: 10, reserved: 0 });
    expect(w.store.docs.get(`spendRecoveries/${decisionId}`)).toMatchObject({
      resolution: 'consume', previousState: 'held_unknown', via: 'evidence', evidenceBasis: 'result_present',
    });
    expect(w.store.docs.has(`spendEvents/${spendEventIdFor(decisionId, 'resolve_consume')}`)).toBe(true);
    expect(reviewOf(w.store, decisionId)).toMatchObject({
      status: 'closed', firstHeldAtMs: T0, closure: { type: 'evidence', resolution: 'consume', evidenceBasis: 'result_present' },
    });
    // afterwards the controlled refund can never apply (recorded consume → replay_mismatch), nothing written
    w.setNow(T0 + 2 * WINDOW);
    const after = snapshot(w.store);
    expect(await code(w.operator.controlledRefundHeld(authority(), refundInput(operationId)))).toBe('replay_mismatch');
    expect(snapshot(w.store)).toBe(after);
    expect(balance(w.store)).toMatchObject({ available: 10, reserved: 0 });
  });

  it('fortune: held credit + persisted result + completion → ledger consumes the held credit and the decision commits in the same transaction', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 121);
    await w.hold(operationId);
    persistResult(w.store, operationId);
    const commits = w.store.commits.length;
    expect((await w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' }))?.status).toBe('ready');
    expect(w.store.commits.length - commits).toBe(1);
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'consumed' });
    expect(decisionOf(w.store, decisionId).state).toBe('committed');
    expect(reviewOf(w.store, decisionId)).toMatchObject({ status: 'closed', closure: { type: 'evidence' } });
    expect(await w.ledger.availableCount(A)).toBe(2);
  });

  it('refused, nothing written: no result, mismatched result, fence, legacy hold without durable record, release, user port', async () => {
    const w = await world({ energy: 30 });
    const make = async (n: number) => {
      const r = await reservedUnknown(w, n);
      await w.hold(r.operationId);
      return r;
    };
    const noResult = await make(130);
    const mismatch = await make(131);
    const fenced = await make(132);
    const legacy = await make(133);
    w.store.docs.set(`readingOperationResults/${mismatch.operationId}`, { ownerUserId: A, operationId: mismatch.operationId, readingType: 'coffee', resultId: 'other-result' });
    persistResult(w.store, fenced.operationId);
    w.store.docs.set(`readingCreditFences/${fenced.operationId}`, { schemaVersion: 1, ownerUserId: A, operationId: fenced.operationId, reason: 'controlled_refund', atMs: 1 });
    persistResult(w.store, legacy.operationId);
    w.store.docs.delete(`${SPEND_HELD_REVIEWS}/${legacy.decisionId}`);
    const before = snapshot(w.store);
    const complete = (operationId: string) => code(w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' }));
    expect(await complete(noResult.operationId)).toBe('invalid_state');
    expect(await complete(mismatch.operationId)).toBe('invalid_state');
    expect(await complete(fenced.operationId)).toBe('operation_closed');
    expect(await complete(legacy.operationId)).toBe('reservation_held');
    const toFailed = (c: ReadingOperationRecord): ReadingOperationRecord => ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: T0 });
    expect(await code(w.settle({ ownerUserId: A, operationId: noResult.operationId, apply: toFailed, disposition: 'refund' }))).toBe('reservation_held');
    setOp(w.store, legacy.operationId, { status: 'ready', resultId: RESULT_ID });
    const mid = snapshot(w.store);
    expect(await code(w.port.commit({ identityKey: A, operationId: legacy.operationId }))).toBe('reservation_held');
    expect(snapshot(w.store)).toBe(mid);
    setOp(w.store, legacy.operationId, { status: 'processing', resultId: null });
    expect(snapshot(w.store)).toBe(before);
  });

  for (const first of ['refund', 'completion'] as const) {
    it(`race (optimistic MOCK store), ${first} first: controlled refund vs late persist + completion — exactly one winner`, async () => {
      const store = new RacingStore();
      const seed = await world();
      for (const [k, v] of seed.store.docs) store.docs.set(k, v);
      const r = await world({ store });
      const { operationId, decisionId } = await reservedUnknown(r, 140);
      await r.hold(operationId);
      r.setNow(T0 + WINDOW);
      const persist = () => store.runTransaction(async (tx) => {
        if ((await tx.get(store.ref(`readingCreditFences/${operationId}`))).exists) throw new Error('fenced');
        tx.set(store.ref(`readingOperationResults/${operationId}`), { ownerUserId: A, operationId, readingType: 'coffee', resultId: RESULT_ID });
        tx.set(store.ref(`readingProviderStages/${operationId}`), { operationId, ownerUserId: A, state: 'persisted', attemptCount: 1 });
      });
      const refund = () => r.operator.controlledRefundHeld(authority(), refundInput(operationId));
      const completion = async () => {
        await persist();
        return r.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' });
      };
      const settled = await Promise.allSettled(first === 'refund' ? [refund(), completion()] : [completion(), refund()]);
      expect(settled.filter((s) => s.status === 'fulfilled').length).toBe(1);
      const state = decisionOf(store, decisionId).state;
      expect(['committed', 'released']).toContain(state);
      expect(reservation(store, operationId)?.state).toBe(state === 'committed' ? 'committed' : 'released');
      expect(balance(store)).toMatchObject({ available: state === 'committed' ? 10 : 13, reserved: 0 });
      expect(store.docs.get(`readingOperations/${operationId}`)?.status).toBe(state === 'committed' ? 'ready' : 'failed');
    });
  }
});

// ================================================================ PO-4 ledger sync

describe('D-213 PO-4 — fortune decision follows the FINAL ledger outcome (one direction)', () => {
  it('ledger evidence refund of the held credit → worker sync → released; second sync is a no-op (E-07 time-based reconcile writes nothing, P1-1)', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 40);
    await w.hold(operationId);
    // the worker alone never changes a held fortune decision while the credit is open
    let before = snapshot(w.store);
    expect((await w.worker.runBatch({ limit: 5 })).items[0]).toMatchObject({ outcome: 'still_held' });
    expect(snapshot(w.store)).toBe(before);
    // reading-layer P1-1: an elapsed time never refunds a spend-decision credit
    w.setNow(T0 + 10 * WINDOW);
    expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId })).toMatchObject({ disposition: 'still_unknown', changed: false });
    expect(snapshot(w.store)).toBe(before);
    // D-214: the legacy evidence settlement refuses a spend-decision credit (nothing written);
    // the FINAL ledger outcome comes from the ledger's controlled-refund writer (spend path).
    await expect(w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId, decision: 'refund' })).rejects.toThrow('reading_credit_unavailable');
    expect(snapshot(w.store)).toBe(before);
    const bindId = w.store.docs.get(`readingCreditByOperation/${operationId}`)?.bindId as string;
    expect(await w.store.runTransaction(async (tx) => {
      const refund = await w.ledger.prepareControlledRefundWithin(tx, { ownerUserId: A, operationId, bindId, now: T0 + 10 * WINDOW });
      refund.apply();
      return refund.disposition;
    })).toBe('refunded');
    const ledgerAfter = prefixed(w.store, 'readingCredit');
    expect((await w.worker.runBatch({ limit: 5 })).items[0]).toMatchObject({ decisionId, outcome: 'released' });
    expect(prefixed(w.store, 'readingCredit')).toBe(ledgerAfter); // the decision never writes the ledger
    expect(decisionOf(w.store, decisionId)).toMatchObject({ state: 'released' });
    expect(w.store.docs.get(`spendRecoveries/${decisionId}`)).toMatchObject({
      resolution: 'refund', previousState: 'held_unknown', via: 'ledger_sync', ledgerDisposition: 'refunded',
    });
    expect(w.store.docs.has(`spendEvents/${spendEventIdFor(decisionId, 'sync_release')}`)).toBe(true);
    expect(reviewOf(w.store, decisionId)).toMatchObject({ status: 'closed', closure: { type: 'ledger_sync', ledgerDisposition: 'refunded' } });
    before = snapshot(w.store);
    expect(await w.worker.syncFromLedger({ identityKey: A, operationId })).toEqual({ decisionId, outcome: 'replayed' });
    expect((await w.worker.runBatch({ limit: 5 })).items).toEqual([]);
    expect(snapshot(w.store)).toBe(before);
    expect(await w.ledger.availableCount(A)).toBe(3);
  });

  it('late success on a held fortune credit: E-07 reconcile writes nothing (D-214); the completion commits; a final ledger consume → sync → committed', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 41);
    await w.hold(operationId);
    seedResult(w.store, operationId);
    // D-214 P2-c: the E-07 reconcile never consumes a spend-decision credit without its decision.
    const before = snapshot(w.store);
    expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId })).toMatchObject({ disposition: 'still_unknown', changed: false });
    expect(snapshot(w.store)).toBe(before);
    // The late success is committed by the reading-flow completion: decision + ledger consume + ready, one transaction.
    expect(await w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' })).toMatchObject({ status: 'ready' });
    expect(decisionOf(w.store, decisionId)).toMatchObject({ state: 'committed' });
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'consumed' });
    expect(await w.ledger.availableCount(A)).toBe(2);
    // Sync coverage kept: a FINAL ledger consume (settlement read phase alone, no decision write) → sync → committed.
    const second = await reservedUnknown(w, 44);
    await w.hold(second.operationId);
    seedResult(w.store, second.operationId);
    await w.store.runTransaction(async (tx) => {
      (await w.ledger.prepareSettleOperationWithin(tx, { ownerUserId: A, operationId: second.operationId }, toReady, 'consume', T0)).apply();
    });
    expect(await w.worker.syncFromLedger({ identityKey: A, operationId: second.operationId }))
      .toEqual({ decisionId: second.decisionId, outcome: 'committed' });
    expect(w.store.docs.get(`spendRecoveries/${second.decisionId}`)).toMatchObject({ resolution: 'consume', via: 'ledger_sync', ledgerDisposition: 'consumed' });
    expect(await w.ledger.availableCount(A)).toBe(1);
  });

  it('reserved (not held) decision also follows a final ledger; open credit → unchanged; wrong bind id → corrupt_state', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 42);
    let before = snapshot(w.store);
    expect(await w.worker.syncFromLedger({ identityKey: A, operationId })).toEqual({ decisionId, outcome: 'unchanged' });
    expect(snapshot(w.store)).toBe(before);
    const link = `readingCreditByOperation/${operationId}`;
    const original = w.store.docs.get(link)!;
    w.store.docs.set(link, { ...original, bindId: 'f'.repeat(64) });
    before = snapshot(w.store);
    expect(await code(w.worker.syncFromLedger({ identityKey: A, operationId }))).toBe('corrupt_state');
    expect(snapshot(w.store)).toBe(before);
    w.store.docs.set(link, original);
    // abandon by the ledger (fence + return, no recovery record) → released with previousState reserved
    // D-214 P2-c: the legacy releaseReservation refuses a spend-decision credit (nothing written);
    // the ledger abandon is reached through its in-transaction release (same fence + return).
    before = snapshot(w.store);
    expect(await code(w.ledger.releaseReservation({ ownerUserId: A, operationId, idempotencyKey: 'd213-abandon' })))
      .toContain('reading_credit_unavailable');
    expect(snapshot(w.store)).toBe(before);
    await w.store.runTransaction(async (tx) => {
      (await w.ledger.prepareReleaseReservedWithin(tx, { ownerUserId: A, operationId, bindId: original.bindId as string, now: T0 })).apply();
    });
    expect(await w.worker.syncFromLedger({ identityKey: A, operationId })).toEqual({ decisionId, outcome: 'released' });
    expect(w.store.docs.get(`spendRecoveries/${decisionId}`)).toMatchObject({ previousState: 'reserved', via: 'ledger_sync', ledgerDisposition: 'fenced' });
  });

  it('energy decision: ledger sync out of scope', async () => {
    const w = await world();
    const { operationId } = await reservedUnknown(w, 43);
    expect(await code(w.worker.syncFromLedger({ identityKey: A, operationId }))).toBe('out_of_scope');
  });
});

// ================================================================ PO-5 (b) controlled refund

describe('D-213 PO-5 (b) — controlled refund after the 5-day window (operator, policy exception)', () => {
  it('energy: refused before the window (server time; caller time ignored); after: one transaction refunds ONLY the reservation and closes the operation', async () => {
    const w = await world();
    const { operationId, decisionId } = await reservedUnknown(w, 50);
    await w.hold(operationId);
    const auth = authority();
    for (const at of [T0, T0 + 72 * HOUR, T0 + WINDOW - 1]) {
      w.setNow(at);
      const before = snapshot(w.store);
      // an injected caller time is never read
      expect(await code(w.operator.controlledRefundHeld(auth, { ...refundInput(operationId), nowMs: T0 + 10 * WINDOW } as never))).toBe('evidence_window_open');
      expect(snapshot(w.store)).toBe(before);
    }
    w.setNow(T0 + WINDOW);
    expect(await w.operator.controlledRefundHeld(auth, refundInput(operationId))).toMatchObject({ state: 'released', replayed: false, resolved: true });
    expect(reservation(w.store, operationId)?.state).toBe('released');
    expect(balance(w.store)).toMatchObject({ available: 13, reserved: 0 });
    expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toEqual({
      schemaVersion: 1, ownerUserId: A, operationId, reason: 'controlled_refund', atMs: T0 + WINDOW,
    });
    expect(w.store.docs.get(`readingOperations/${operationId}`)).toMatchObject({ status: 'failed', failureCode: 'unavailable' });
    expect(w.store.docs.get(`spendRecoveries/${decisionId}`)).toMatchObject({
      resolution: 'refund', previousState: 'held_unknown', via: 'controlled_refund', operatorId: 'operator:night-desk',
      reason: REASON, evidenceBasis: 'provider_outcome_unknown',
    });
    const review = reviewOf(w.store, decisionId)!;
    expect(review).toMatchObject({
      status: 'closed', firstHeldAtMs: T0,
      closure: {
        type: 'controlled_refund', operatorId: 'operator:night-desk', reasonCode: REASON_CODE, decidedAtMs: T0 + WINDOW,
        evidenceRecheck: 'provider_outcome_unknown', firstHeldAtMs: T0, evidenceWindowEndsAtMs: T0 + WINDOW, policy: 'PO-D213',
      },
    });
    expect(JSON.stringify(review)).not.toContain(REASON); // free text only on the owner-bound recovery
    expect(w.store.docs.get(`${SPEND_COMMERCIAL_RISK}/2026-12-14_coffee_energy`)).toEqual({
      schemaVersion: 1, dayKey: '2026-12-14', readingKind: 'coffee', sourceKind: 'energy', count: 1, units: 3, updatedAtMs: T0 + WINDOW,
    });
    expect(w.store.docs.has(`spendEvents/${spendEventIdFor(decisionId, 'controlled_refund')}`)).toBe(true);
    // idempotent: same request replays; a different resolution is replay_mismatch
    const after = snapshot(w.store);
    expect(await w.operator.controlledRefundHeld(auth, refundInput(operationId))).toMatchObject({ state: 'released', replayed: true });
    expect(await code(w.operator.settleHeld(auth, { identityKey: A, operationId, resolution: 'consume', reason: REASON }))).toBe('replay_mismatch');
    expect(await code(w.operator.settleHeld(auth, { identityKey: A, operationId, resolution: 'refund', reason: REASON }))).toBe('replay_mismatch');
    expect(snapshot(w.store)).toBe(after);
  });

  it('late success after the refund cannot be consumed or published: reading-flow commit → operation_closed; worker writes nothing; no double refund', async () => {
    const w = await world();
    const { operationId } = await reservedUnknown(w, 51);
    await w.hold(operationId);
    w.setNow(T0 + WINDOW);
    await w.operator.controlledRefundHeld(authority(), refundInput(operationId));
    const after = snapshot(w.store);
    expect(await code(w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' }))).toBe('operation_closed');
    expect(snapshot(w.store)).toBe(after);
    expect((await w.worker.runBatch({ limit: 5 })).items).toEqual([]);
    expect(await code(w.port.commit({ identityKey: A, operationId }))).toBe('reservation_released');
    expect(snapshot(w.store)).toBe(after);
    expect(balance(w.store)).toMatchObject({ available: 13, reserved: 0 });
  });

  it('fortune: real ledger controlled refund (fence written by the ledger) + decision released; late consume refused by the fence', async () => {
    const w = await world({ fortune: true });
    const { operationId, decisionId } = await reservedUnknown(w, 52);
    await w.hold(operationId);
    expect(await w.ledger.availableCount(A)).toBe(2);
    w.setNow(T0 + WINDOW + 1);
    expect(await w.operator.controlledRefundHeld(authority(), refundInput(operationId))).toMatchObject({ state: 'released' });
    expect(await w.ledger.availableCount(A)).toBe(3);
    expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ ownerUserId: A, reason: 'controlled_refund' });
    expect(w.store.docs.get(`${READING_CREDIT_RECOVERIES_COLLECTION}/${operationId}`)).toMatchObject({ disposition: 'refunded' });
    expect(w.store.docs.has(`readingCreditByOperation/${operationId}`)).toBe(false);
    expect(reviewOf(w.store, decisionId)).toMatchObject({ status: 'closed', closure: { type: 'controlled_refund' } });
    expect(w.store.docs.get(`${SPEND_COMMERCIAL_RISK}/2026-12-14_coffee_fortune_pack`)).toMatchObject({ count: 1, units: 1 });
    // energy untouched (only the related source is refunded)
    expect(balance(w.store)).toMatchObject({ available: 13, reserved: 0 });
    const after = snapshot(w.store);
    expect(await code(w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' }))).toBe('operation_closed');
    expect(snapshot(w.store)).toBe(after);
    // the ledger sync afterwards agrees (released ↔ returned) and writes nothing
    expect(await w.worker.syncFromLedger({ identityKey: A, operationId })).toEqual({ decisionId, outcome: 'replayed' });
    expect(snapshot(w.store)).toBe(after);
  });

  it('refusals (nothing written): delivered / not_delivered evidence, stored result, completed stage, fence, missing record, not held, unauthorized', async () => {
    const w = await world({ energy: 30 });
    const auth = authority();
    const make = async (n: number) => {
      const r = await reservedUnknown(w, n);
      await w.hold(r.operationId);
      return r;
    };
    const delivered = await make(60);
    const notDelivered = await make(61);
    const result = await make(62);
    const completed = await make(63);
    const fenced = await make(64);
    const legacy = await make(65);
    const reserved = await reservedUnknown(w, 66);
    lateSuccess(w.store, delivered.operationId);
    setOp(w.store, notDelivered.operationId, { status: 'failed', failureCode: 'unavailable' });
    w.store.docs.delete(`readingProviderStages/${notDelivered.operationId}`);
    seedResult(w.store, result.operationId);
    setStage(w.store, completed.operationId, 'provider_completed');
    w.store.docs.set(`readingCreditFences/${fenced.operationId}`, { schemaVersion: 1, ownerUserId: A, operationId: fenced.operationId, reason: 'refund', atMs: 1 });
    w.store.docs.delete(`${SPEND_HELD_REVIEWS}/${legacy.decisionId}`);
    w.setNow(T0 + 2 * WINDOW);
    const before = snapshot(w.store);
    const expectations: Array<[string, string]> = [
      [delivered.operationId, 'invalid_state'],
      [notDelivered.operationId, 'evidence_not_unknown'],
      [result.operationId, 'invalid_state'],
      [completed.operationId, 'invalid_state'],
      [fenced.operationId, 'operation_closed'],
      [legacy.operationId, 'held_record_missing'],
      [reserved.operationId, 'not_held'],
    ];
    for (const [operationId, expected] of expectations) {
      expect(await code(w.operator.controlledRefundHeld(auth, refundInput(operationId))), operationId).toBe(expected);
    }
    for (const bad of [A, { identityKey: A }, { kind: 'held_operator', operatorId: 'operator:night-desk' }, { ...auth }, null]) {
      expect(await code(w.operator.controlledRefundHeld(bad, refundInput(notDelivered.operationId)))).toBe('operator_not_authorized');
    }
    expect(await code(w.operator.controlledRefundHeld(auth, { ...refundInput(notDelivered.operationId), reason: 'short' }))).toBe('invalid_input');
    expect(await code(w.operator.controlledRefundHeld(auth, { ...refundInput(notDelivered.operationId), reasonCode: 'Bad Code' }))).toBe('invalid_input');
    expect(snapshot(w.store)).toBe(before);
    // without the E-07 transition port the exception is not configured
    const bare = createHeldOperatorPort(w.store, w.clock, w.deps);
    expect(await code(bare.controlledRefundHeld(auth, refundInput(notDelivered.operationId)))).toBe('not_configured');
  });

  it('closure cannot be read / written → no refund (unavailable), review stays open', async () => {
    for (const fault of ['read', 'write'] as const) {
      const w = await world();
      const { operationId, decisionId } = await reservedUnknown(w, 70);
      await w.hold(operationId);
      w.setNow(T0 + WINDOW);
      const before = snapshot(w.store);
      if (fault === 'read') w.store.failGet = (p) => p.startsWith('readingCreditFences/');
      else w.store.failSet = (p) => p.startsWith('readingCreditFences/');
      expect(await code(w.operator.controlledRefundHeld(authority(), refundInput(operationId))), fault).toBe('unavailable');
      expect(snapshot(w.store), fault).toBe(before);
      expect(reviewOf(w.store, decisionId)?.status).toBe('open');
      expect(reservation(w.store, operationId)?.state).toBe('reserved');
    }
  });

  it('TTL: operation record gone → unknown; after the window the controlled refund applies (no transition, fence written)', async () => {
    const w = await world();
    const operationId = op(71);
    seedOperation(w.store, operationId);
    await w.port.reserve({ identityKey: A }, { operationId });
    w.store.docs.delete(`readingOperations/${operationId}`);
    expect(await code(w.port.release({ identityKey: A, operationId }))).toBe('operation_gone');
    w.setNow(T0 + WINDOW);
    expect(await w.operator.controlledRefundHeld(authority(), refundInput(operationId))).toMatchObject({ state: 'released' });
    expect(w.store.docs.has(`readingOperations/${operationId}`)).toBe(false);
    expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ reason: 'controlled_refund' });
    expect(w.store.docs.get(`spendRecoveries/${decisionIdFor(A, operationId)}`)).toMatchObject({ evidenceBasis: 'operation_missing' });
  });

  it('restart: a NEW engine (fresh factories, same store) continues from the durable record', async () => {
    const w = await world();
    const { operationId, decisionId } = await reservedUnknown(w, 72);
    await w.hold(operationId);
    const w2 = await world({ store: w.store });
    w2.setNow(T0 + WINDOW - 1);
    expect(await code(w2.operator.controlledRefundHeld(authority(), refundInput(operationId)))).toBe('evidence_window_open');
    w2.setNow(T0 + WINDOW);
    expect(await w2.operator.controlledRefundHeld(authority(), refundInput(operationId))).toMatchObject({ state: 'released' });
    expect(reviewOf(w.store, decisionId)).toMatchObject({ firstHeldAtMs: T0 });
  });
});

// ================================================================ races (RacingStore)

describe('D-213 concurrency (optimistic MOCK store): refund vs late consumption — exactly one winner', () => {
  /** TEST DOUBLE of the reading layer's persistOnce: refuses a fenced operation, else stores result + ready + persisted stage. */
  const latePersist = (store: StrictStore, operationId: string) => store.runTransaction(async (tx) => {
    if ((await tx.get(store.ref(`readingCreditFences/${operationId}`))).exists) throw new Error('fenced');
    const opDoc = (await tx.get(store.ref(`readingOperations/${operationId}`))).data()!;
    if ((await tx.get(store.ref(`readingOperationResults/${operationId}`))).exists) throw new Error('already_persisted');
    tx.set(store.ref(`readingOperationResults/${operationId}`), { ownerUserId: A, operationId, readingType: 'coffee', resultId: RESULT_ID });
    tx.set(store.ref(`readingOperations/${operationId}`), { ...opDoc, status: 'ready', resultId: RESULT_ID });
    tx.set(store.ref(`readingProviderStages/${operationId}`), { operationId, ownerUserId: A, state: 'persisted', attemptCount: 1 });
  });

  for (const first of ['refund', 'persist'] as const) {
    it(`${first} started first: never both refunded and consumed`, async () => {
      const store = new RacingStore();
      const w = await world({ store: undefined });
      // move the seeded world into the racing store
      for (const [k, v] of w.store.docs) store.docs.set(k, v);
      const r = await world({ store });
      const { operationId, decisionId } = await reservedUnknown(r, 80);
      await r.hold(operationId);
      r.setNow(T0 + WINDOW);
      const refund = () => r.operator.controlledRefundHeld(authority(), refundInput(operationId));
      const persist = () => latePersist(store, operationId);
      const [a, b] = first === 'refund' ? [refund(), persist()] : [persist(), refund()];
      const settled = await Promise.allSettled([a, b]);
      expect(settled.filter((s) => s.status === 'fulfilled').length).toBe(1);
      await r.worker.runBatch({ limit: 5 });
      const decision = decisionOf(store, decisionId);
      const res = reservation(store, operationId);
      const refunded = decision.state === 'released';
      const consumed = decision.state === 'committed';
      expect(refunded !== consumed).toBe(true);
      expect(res?.state).toBe(refunded ? 'released' : 'committed');
      expect(store.docs.has(`readingOperationResults/${operationId}`)).toBe(consumed);
      expect(balance(store)).toMatchObject({ available: refunded ? 13 : 10, reserved: 0 });
    });
  }

  it('two concurrent controlled refunds: one refund, one replay; the source is refunded once', async () => {
    const store = new RacingStore();
    const w = await world();
    for (const [k, v] of w.store.docs) store.docs.set(k, v);
    const r = await world({ store });
    const { operationId } = await reservedUnknown(r, 81);
    await r.hold(operationId);
    r.setNow(T0 + WINDOW);
    const auth = authority();
    const results = await Promise.all([
      r.operator.controlledRefundHeld(auth, refundInput(operationId)),
      r.operator.controlledRefundHeld(auth, refundInput(operationId)),
    ]);
    expect(results.map((x) => x.replayed).sort()).toEqual([false, true]);
    expect(balance(store)).toMatchObject({ available: 13, reserved: 0 });
    expect(store.docs.get(`${SPEND_COMMERCIAL_RISK}/2026-12-14_coffee_energy`)).toMatchObject({ count: 1, units: 3 });
  });
});

// ================================================================ scope / deletion / production

describe('D-213 scope, account deletion and the production boundary', () => {
  it('reading commerce: hold → null (no error), controlled refund / sync → out_of_scope; entitlement documents byte-equal', async () => {
    let self: ProtectedRightAdapter;
    const holder = { store: null as StrictStore | null };
    const commerce: ProtectedRightAdapter = {
      adapterId: 'reading_commerce',
      supports: (k) => k === 'coffee',
      async prepareReserve(tx, input) {
        return issueAdapterHold(createHash('sha256').update(`d213-commerce\0${input.decisionId}`).digest('hex'), () => {
          tx.set(holder.store!.collection('readingEntitlementByOperation').doc(input.operationId), { holdId: 'own', ownerUserId: input.identityKey });
        }, self);
      },
      async prepareSettle() { return issueAdapterSettle(() => undefined, self); },
      getHolding: async () => 1,
    };
    self = commerce;
    const store = new StrictStore();
    holder.store = store;
    const w = await world({ store, commerce });
    seedEnergy(store, 13);
    const { operationId, decisionId } = await reservedUnknown(w, 90);
    w.setNow(T0 + 2 * WINDOW);
    const before = snapshot(store);
    const entitlement = prefixed(store, 'readingEntitlement');
    expect(await w.hold(operationId)).toBeNull();
    expect(await code(w.operator.controlledRefundHeld(authority(), refundInput(operationId)))).toBe('out_of_scope');
    expect(await code(w.worker.syncFromLedger({ identityKey: A, operationId }))).toBe('out_of_scope');
    expect(snapshot(store)).toBe(before);
    expect(prefixed(store, 'readingEntitlement')).toBe(entitlement);
    expect(decisionOf(store, decisionId).state).toBe('reserved');
  });

  it('account deletion barrier: hold, worker, sync and controlled refund write nothing; the owner sweep deletes the review, the risk counter stays', async () => {
    const w = await world();
    const a = await reservedUnknown(w, 100);
    const b = await reservedUnknown(w, 101);
    await w.hold(a.operationId);
    w.setNow(T0 + WINDOW);
    await w.operator.controlledRefundHeld(authority(), refundInput(a.operationId));
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(w.store);
    expect(await code(w.hold(b.operationId))).toBe('account_deleted');
    expect(await code(w.operator.controlledRefundHeld(authority(), refundInput(b.operationId)))).toBe('account_deleted');
    expect((await w.worker.runBatch({ limit: 5 })).items.every((i) => i.outcome !== 'committed' && i.outcome !== 'released')).toBe(true);
    expect(snapshot(w.store)).toBe(before);
    await sweepOwnerSpendRecords(w.store as unknown as CommerceSweepStore, A);
    expect(w.store.docs.has(`${SPEND_HELD_REVIEWS}/${a.decisionId}`)).toBe(false);
    expect(w.store.docs.has(`spendDecisions/${a.decisionId}`)).toBe(false);
    const risk = w.store.docs.get(`${SPEND_COMMERCIAL_RISK}/2026-12-14_coffee_energy`);
    expect(risk).toMatchObject({ count: 1 });
    expect(JSON.stringify(risk)).not.toContain(A);
    expect(JSON.stringify(risk)).not.toContain(a.decisionId);
  });

  it('B-4 owner sweep: a decision whose stored decisionId is not its document id never deletes another review', async () => {
    const w = await world();
    const { decisionId } = await reservedUnknown(w, 102);
    const foreignId = 'a'.repeat(64);
    const foreignReview = { schemaVersion: 2, decisionId: foreignId, status: 'open', marker: 'other-account' };
    w.store.docs.set(`${SPEND_HELD_REVIEWS}/${foreignId}`, foreignReview);
    const path = `spendDecisions/${decisionId}`;
    w.store.docs.set(path, { ...w.store.docs.get(path)!, decisionId: foreignId });
    const result = await sweepOwnerSpendRecords(w.store as unknown as CommerceSweepStore, A);
    expect(result.reviewMismatches).toBe(1);
    expect(w.store.docs.has(path)).toBe(false); // the owner's decision itself is still deleted
    expect(w.store.docs.get(`${SPEND_HELD_REVIEWS}/${foreignId}`)).toEqual(foreignReview);
    // a clean sweep reports no mismatch field
    expect(await sweepOwnerSpendRecords(w.store as unknown as CommerceSweepStore, A)).toEqual({ deletedDocuments: 0 });
  });

  it('user-visible status from the durable record (held → under_review after 1 h) and readDecisionState (read only)', async () => {
    const w = await world();
    const { operationId } = await reservedUnknown(w, 110);
    expect(await readDecisionState(w.store, { identityKey: A, operationId })).toBe('reserved');
    expect(await readDecisionState(w.store, { identityKey: A, operationId: op(111) })).toBeNull();
    await w.hold(operationId);
    const before = snapshot(w.store);
    expect(await readDecisionState(w.store, { identityKey: A, operationId })).toBe('held_unknown');
    const at = (nowMs: number) => ({ nowMs, sla: PO_D213_HELD_DEADLINES });
    expect((await readSpendUserStatus(w.store, { identityKey: A, operationId }, at(T0 + HOUR - 1))).status).toBe('held');
    expect((await readSpendUserStatus(w.store, { identityKey: A, operationId }, at(T0 + HOUR))).status).toBe('under_review');
    expect(snapshot(w.store)).toBe(before);
  });

  it('production context: worker and operator port (incl. controlled refund) and operator authority refused', () => {
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    const store = new StrictStore();
    const clock = { now: () => new Date(T0) };
    const deps: Partial<SpendOrchestratorDeps> = {
      energyLedger: new FirestoreEnergyLedger(store, clock),
      costTable: { version: 'synthetic-d213', energyCost: () => 3 },
      weeklyFreeKinds: new Set(),
      adapters: [],
    };
    const sync = (fn: () => unknown) => { try { fn(); return 'ok'; } catch (e) { return e instanceof SpendError ? e.code : 'other'; } };
    expect(sync(() => createHeldOperatorPort(store, clock, deps))).toBe('test_factory_not_allowed');
    expect(sync(() => createHeldReconcileWorker(store, clock, { ...deps, candidates: async () => [] }))).toBe('test_factory_not_allowed');
    expect(sync(() => issueHeldOperatorAuthority('operator:night-desk'))).toBe('test_factory_not_allowed');
  });

  it('drift: mirrored ledger recovery collection name', () => {
    const ledger = readFileSync(new URL('../src/reading/reading-credit-ledger.ts', import.meta.url), 'utf8');
    expect(ledger).toContain(`const RECOVERIES = '${READING_CREDIT_RECOVERIES_COLLECTION}';`);
    const orchestrator = readFileSync(new URL('../src/energy/orchestrator/spend-orchestrator.ts', import.meta.url), 'utf8');
    expect(orchestrator.includes('\r\n')).toBe(false);
  });
});
