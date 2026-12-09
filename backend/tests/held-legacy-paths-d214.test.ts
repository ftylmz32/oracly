/**
 * D-214 KOL P2-c — legacy reconciliation entries of the fortune credit ledger
 * are CLOSED for a credit bound through a spend decision; the spend settlement
 * paths keep working; legacy (independent) credits behave exactly as before.
 *
 * LOCAL ONLY: in-memory MOCK stores (StrictStore: serialized, read-after-write
 * refused; RacingStore: optimistic-concurrency model). Real ledger, real spend
 * orchestrator, real settlement / hold / operator ports. No provider, no route,
 * no scheduler, no production data.
 */
import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
  findAccountDeletedError,
} from '../src/account/deletion-barrier.js';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { FortunePackAdapter } from '../src/energy/orchestrator/adapters/index.js';
import { issueHeldOperatorAuthority } from '../src/energy/orchestrator/held-reconcile-worker.js';
import type { ProtectedRightAdapter } from '../src/energy/orchestrator/protected-right-adapter.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  createHeldOperatorPort,
  createSpendOrchestrator,
  createSpendReadingFlowSettle,
  type SpendOrchestratorDeps,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import {
  COFFEE_V3_CAPTURE_CONTRACT,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import { createOperationTransitionPort, FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { bindPaidReadingSettlement, fortunePackBindIdFor, holdUnknownPaidReading } from '../src/reading/paid-reading-settlement.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { ReadingCreditUnavailableError } from '../src/reading/reading-credit-policy.js';

const SDK_READ_AFTER_WRITE = 'Firestore transactions require all reads to be executed before all writes.';
const A = 'sub:d214-legacy-owner';
const HOUR = 3_600_000;
const WINDOW = 120 * HOUR;
const T0 = Date.parse('2026-12-11T09:00:00Z');
const RESULT_ID = 'result-d214-0001';
const REFUSED = 'reading_credit_unavailable';
const op = (n: number) => n.toString(16).padStart(32, 'd');

type Doc = Record<string, unknown>;
type Write = { op: 'set' | 'update' | 'delete'; path: string; data?: Doc };

/** Serialized MOCK store; buffered writes; read after write refused; `where` for audit queries. */
class StrictStore implements FirestoreLike {
  readonly docs = new Map<string, Doc>();
  readonly commits: Write[][] = [];
  readAfterWrite = 0;
  protected queue: Promise<unknown> = Promise.resolve();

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
        if (writes.length > 0) {
          this.readAfterWrite += 1;
          throw new Error(SDK_READ_AFTER_WRITE);
        }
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

/** OPTIMISTIC-CONCURRENCY MOCK: concurrent transactions; stale reads re-run; one winner per conflict. */
class RacingStore extends StrictStore {
  private readonly versions = new Map<string, number>();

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
        await new Promise((r) => setTimeout(r, 0));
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
    if ([...reads].some(([p, v]) => (this.versions.get(p) ?? 0) !== v)) {
      if (attempt >= 8) throw new Error('aborted_too_often');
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

// ---------------------------------------------------------------- fixtures

const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

function seedOperation(store: StrictStore, operationId: string, status = 'waiting') {
  store.docs.set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: A, readingType: 'coffee', language: 'tr', status,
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
const toReady = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'ready', resultId: RESULT_ID, failureCode: null, updatedAtMs: T0 });
const toFailed = (c: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...c, status: 'failed', failureCode: 'unavailable', updatedAtMs: T0 });

const standIn = (adapterId: 'reading_commerce' | 'deep_tarot_pass'): ProtectedRightAdapter => Object.freeze({
  adapterId, supports: () => false, prepareReserve: async () => null,
  prepareSettle: async () => { throw new Error('stand_in_called'); }, getHolding: async () => 0,
});

async function world(store: StrictStore = new StrictStore(), opts: { purchaseStoreKey?: string } = {}) {
  let nowMs = T0;
  const clock = { now: () => new Date(nowMs) };
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  if (opts.purchaseStoreKey) {
    // Verified store pack (synthetic key): the credits can later be revoked by the store.
    await ledger.grantPurchasedPack({
      ownerUserId: A, platform: 'android', productId: 'synthetic.fortune.pack3', units: 3, storeKey: opts.purchaseStoreKey,
    });
  } else {
    await ledger.grant({ ownerUserId: A, units: 3, grantKey: 'd214-g1' });
  }
  const deps: Partial<SpendOrchestratorDeps> = {
    energyLedger: new FirestoreEnergyLedger(store, clock),
    costTable: { version: 'synthetic-d214', energyCost: (k) => (k === 'coffee' ? 3 : null) },
    weeklyFreeKinds: new Set(),
    adapters: [new FortunePackAdapter(ledger), standIn('reading_commerce'), standIn('deep_tarot_pass')],
    protectedOrder: { coffee: ['fortune_pack'] },
    operationKindEvidence: coffeeV3Evidence,
  };
  const port = createSpendOrchestrator(store, clock, deps);
  const flowSettle = createSpendReadingFlowSettle(store, clock, deps);
  const transition = createOperationTransitionPort(new FirestoreReadingOperationRepository(store));
  const settle = bindPaidReadingSettlement(store, clock, ledger, flowSettle, transition);
  const operator = createHeldOperatorPort(store, clock, { ...deps, operationTransition: transition });
  const hold = (operationId: string) => holdUnknownPaidReading(store, clock, ledger, flowSettle, { ownerUserId: A, operationId });
  return { store, clock, ledger, port, settle, operator, hold, setNow: (ms: number) => { nowMs = ms; } };
}
type World = Awaited<ReturnType<typeof world>>;

/** Spend-bound fortune credit: reserved decision on a processing operation (stage unknown). */
async function spendReserved(w: World, n: number) {
  const operationId = op(n);
  seedOperation(w.store, operationId);
  await w.port.reserve({ identityKey: A }, { operationId });
  setOp(w.store, operationId, { status: 'processing', executionStartedAtMs: T0 - 30_000 });
  setStage(w.store, operationId, 'provider_outcome_unknown');
  return operationId;
}

/** Spend-bound fortune credit HELD through the orchestrator's hold (ledger hold in the same transaction). */
async function spendHeld(w: World, n: number) {
  const operationId = await spendReserved(w, n);
  expect(await w.hold(operationId)).toBe('held');
  return operationId;
}

/** Independent (legacy) fortune credit bound by `reserveForCreate`; processing operation. */
async function legacyReserved(w: World, n: number) {
  const operationId = op(n);
  seedOperation(w.store, operationId, 'processing');
  await w.ledger.reserveForCreate({ ownerUserId: A, readingType: 'coffee', idempotencyKey: `legacy-${n}`, proposedOperationId: operationId });
  return operationId;
}

const snapshot = (s: StrictStore) => JSON.stringify([...s.docs.entries()].sort(([a], [b]) => a.localeCompare(b)));
const creditOf = (s: StrictStore, operationId: string) => {
  const link = s.docs.get(`readingCreditByOperation/${operationId}`);
  return link ? s.docs.get(`readingCredits/${link.creditId as string}`) : undefined;
};
const creditPathOf = (s: StrictStore, operationId: string) =>
  [...s.docs.entries()].find(([p, d]) => p.startsWith('readingCredits/') && d.operationId === operationId)![0];
const lastWrites = (s: StrictStore) => s.commits.at(-1)!.map((x) => `${x.op}:${x.path.split('/')[0]}`);

/**
 * How a legacy entry refuses a spend-bound credit:
 *  - `throws`: `ReadingCreditUnavailableError` (`reading_credit_unavailable`);
 *  - `still_unknown`: `reconcileOperation` answers `{ still_unknown, changed: false }` (a read-only answer, never a write).
 * `barred`: the exact refusal when the owner's account-deletion barrier exists
 * (every throwing entry reads the barrier first and throws `AccountDeletedError` —
 * `consume` too since D-215 P2-2; reconcile answers `deleted`).
 */
type LegacyCall = Readonly<{
  name: string;
  call: () => Promise<unknown>;
  refusal: 'throws' | 'still_unknown';
  barred: 'account_deleted' | 'reading_credit_unavailable' | 'deleted';
}>;

/** Every legacy entry that could consume / return / hold / resolve the credit of `operationId`. */
function legacyCalls(w: World, operationId: string): LegacyCall[] {
  const L = w.ledger;
  const input = { ownerUserId: A, operationId };
  const t = (name: string, call: () => Promise<unknown>, barred: LegacyCall['barred'] = 'account_deleted'): LegacyCall =>
    ({ name, call, refusal: 'throws', barred });
  return [
    t('settleHeldFromEvidence(consume)', () => L.settleHeldFromEvidence({ ...input, decision: 'consume' })),
    t('settleHeldFromEvidence(refund)', () => L.settleHeldFromEvidence({ ...input, decision: 'refund' })),
    t('settleHeldFromEvidence(unknown)', () => L.settleHeldFromEvidence({ ...input, decision: 'unknown' })),
    t('resolveHeld(consume)', () => L.resolveHeld({ ...input, decision: 'consume' })),
    t('resolveHeld(refund)', () => L.resolveHeld({ ...input, decision: 'refund' })),
    t('settleOperation(consume)', () => L.settleOperation(input, toReady, 'consume')),
    t('settleOperation(refund)', () => L.settleOperation(input, toFailed, 'refund')),
    t('settleOperation(hold)', () => L.settleOperation(input, (c) => c, 'hold')),
    // D-215 P2-2: consume reads the deletion barrier first as well.
    t('consume', () => L.consume(input)),
    t('refund', () => L.refund(input)),
    t('releaseReservation', () => L.releaseReservation({ ...input, idempotencyKey: 'd214-release' })),
    t('holdUnknown', () => L.holdUnknown(input)),
    { name: 'reconcileOperation', call: () => L.reconcileOperation(input), refusal: 'still_unknown', barred: 'deleted' },
  ];
}

/** Exact refusal class of a rejected call ('resolved' when it did not throw). */
async function refusalOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'resolved';
  } catch (error) {
    if (error instanceof AccountDeletedError && findAccountDeletedError(error) === error) return 'account_deleted';
    if (error instanceof ReadingCreditUnavailableError) return 'reading_credit_unavailable';
    return `other:${error instanceof Error ? `${error.name}:${error.message}` : String(error)}`;
  }
}

async function expectRefused(entry: LegacyCall, label: string) {
  if (entry.refusal === 'throws') {
    await expect(entry.call(), label).rejects.toThrow(REFUSED);
  } else {
    expect(await entry.call(), label).toEqual({ disposition: 'still_unknown', changed: false });
  }
}

async function expectAllRefused(w: World, operationId: string, rounds = 2) {
  const before = snapshot(w.store);
  for (let round = 0; round < rounds; round++) {
    for (const entry of legacyCalls(w, operationId)) {
      await expectRefused(entry, `${entry.name} (round ${round + 1})`);
      expect(snapshot(w.store), entry.name).toBe(before);
    }
  }
}

// ================================================================ 1. spend-bound: every legacy entry refused

describe('D-214 — a spend-bound credit never goes through a legacy entry (consume / refund / hold / resolve)', () => {
  it('HELD spend credit: every legacy entry refused, nothing written; repeated calls refused the same way (idempotent)', async () => {
    const w = await world();
    const operationId = await spendHeld(w, 1);
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'held_unknown' });
    await expectAllRefused(w, operationId);
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'held_unknown' });
    expect(w.store.docs.has(`readingCreditFences/${operationId}`)).toBe(false);
  });

  it('RESERVED spend credit: every legacy entry refused, nothing written', async () => {
    const w = await world();
    const operationId = await spendReserved(w, 2);
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'reserved' });
    await expectAllRefused(w, operationId);
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'reserved' });
  });

  it('the spend paths still work: hold (ledger hold in the settlement) → completion commit / controlled refund', async () => {
    const w = await world();
    const done = await spendHeld(w, 3);
    seedResult(w.store, done);
    const ready = await w.settle({ ownerUserId: A, operationId: done, apply: toReady, disposition: 'consume' });
    expect(ready).toMatchObject({ status: 'ready', resultId: RESULT_ID });
    expect(creditOf(w.store, done)).toMatchObject({ state: 'consumed' });
    expect(w.store.docs.get(`spendDecisions/${decisionIdFor(A, done)}`)).toMatchObject({ state: 'committed' });

    const refunded = await spendHeld(w, 4);
    w.setNow(T0 + WINDOW + 60_000);
    expect(await w.operator.controlledRefundHeld(issueHeldOperatorAuthority('operator:d214'), {
      identityKey: A, operationId: refunded, reasonCode: 'provider_outcome_unresolved',
      reason: 'synthetic: provider log has no outcome after the evidence window',
    })).toMatchObject({ state: 'released' });
    expect(w.store.docs.get(`readingCreditFences/${refunded}`)).toMatchObject({ reason: 'controlled_refund' });
    expect(w.store.readAfterWrite).toBe(0);
  });
});

// ================================================================ 2. legacy independent credits unchanged

describe('D-214 — independent (legacy) credits: same behaviour and the same write list', () => {
  it('holdUnknown → resolveHeld(refund): credit + event, then fence / credit / pool / bind / link / event', async () => {
    const w = await world();
    const operationId = await legacyReserved(w, 10);
    await w.ledger.holdUnknown({ ownerUserId: A, operationId });
    expect(lastWrites(w.store)).toEqual(['set:readingCredits', 'set:readingCreditEvents']);
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'held_unknown', heldAtMs: T0 });
    await w.ledger.resolveHeld({ ownerUserId: A, operationId, decision: 'refund' });
    expect(lastWrites(w.store)).toEqual([
      'set:readingCreditFences', 'set:readingCredits', 'set:readingCreditPools',
      'delete:readingCreditBinds', 'delete:readingCreditByOperation', 'set:readingCreditEvents',
    ]);
    expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ reason: 'resolve_refund' });
  });

  it('holdUnknown → settleHeldFromEvidence(consume): credit + event + recovery; a repeat replays (no write)', async () => {
    const w = await world();
    const operationId = await legacyReserved(w, 11);
    await w.ledger.holdUnknown({ ownerUserId: A, operationId });
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId, decision: 'consume' }))
      .toEqual({ disposition: 'consumed', changed: true });
    expect(lastWrites(w.store)).toEqual(['set:readingCredits', 'set:readingCreditEvents', 'set:readingCreditRecoveries']);
    const before = snapshot(w.store);
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId, decision: 'refund' }))
      .toEqual({ disposition: 'consumed', changed: false });
    expect(snapshot(w.store)).toBe(before);
  });

  it('releaseReservation / consume / settleOperation(consume) on legacy credits: unchanged writes', async () => {
    const w = await world();
    const released = await legacyReserved(w, 12);
    await w.ledger.releaseReservation({ ownerUserId: A, operationId: released, idempotencyKey: 'x' });
    expect(lastWrites(w.store)).toEqual([
      'set:readingCreditFences', 'set:readingCredits', 'set:readingCreditPools',
      'delete:readingCreditBinds', 'delete:readingCreditByOperation', 'set:readingCreditEvents',
    ]);
    const consumed = await legacyReserved(w, 13);
    await w.ledger.consume({ ownerUserId: A, operationId: consumed });
    expect(lastWrites(w.store)).toEqual(['set:readingCredits', 'set:readingCreditEvents']);
    const settled = await legacyReserved(w, 14);
    seedResult(w.store, settled);
    expect(await w.ledger.settleOperation({ ownerUserId: A, operationId: settled }, toReady, 'consume'))
      .toMatchObject({ status: 'ready' });
    const writes = lastWrites(w.store);
    expect(writes[0]).toBe('set:readingCredits');
    expect(writes[1]).toBe('set:readingCreditEvents');
    expect(writes.at(-1)).toBe('set:readingOperations');
    expect(w.store.readAfterWrite).toBe(0);
  });
});

// ================================================================ 3. late provider success

describe('D-214 — late provider success on a held spend credit', () => {
  it('stored result: legacy consume entries refused; ONLY the spend completion commits (credit consumed + decision committed + op ready)', async () => {
    const w = await world();
    const operationId = await spendHeld(w, 20);
    seedResult(w.store, operationId);
    const before = snapshot(w.store);
    await expect(w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId, decision: 'consume' })).rejects.toThrow(REFUSED);
    await expect(w.ledger.resolveHeld({ ownerUserId: A, operationId, decision: 'consume' })).rejects.toThrow(REFUSED);
    await expect(w.ledger.settleOperation({ ownerUserId: A, operationId }, toReady, 'consume')).rejects.toThrow(REFUSED);
    await expect(w.ledger.consume({ ownerUserId: A, operationId })).rejects.toThrow(REFUSED);
    expect(snapshot(w.store)).toBe(before);
    await w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' });
    expect(creditOf(w.store, operationId)).toMatchObject({ state: 'consumed' });
    expect(w.store.docs.get(`spendDecisions/${decisionIdFor(A, operationId)}`)).toMatchObject({ state: 'committed' });
    expect(w.store.docs.get(`readingOperations/${operationId}`)).toMatchObject({ status: 'ready', resultId: RESULT_ID });
  });
});

// ================================================================ 4. concurrency (optimistic MOCK store)

describe('D-214 — concurrent reconciliation (optimistic MOCK store): the spend path wins, the legacy entry always refused', () => {
  for (const first of ['legacy', 'spend'] as const) {
    it(`legacy refund ↔ operator controlled refund (${first} first)`, async () => {
      const w = await world(new RacingStore());
      const operationId = await spendHeld(w, 30);
      w.setNow(T0 + WINDOW + 60_000);
      const legacy = () => w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId, decision: 'refund' });
      const spend = () => w.operator.controlledRefundHeld(issueHeldOperatorAuthority('operator:d214'), {
        identityKey: A, operationId, reasonCode: 'provider_outcome_unresolved',
        reason: 'synthetic: provider log has no outcome after the evidence window',
      });
      const [a, b] = await Promise.allSettled(first === 'legacy' ? [legacy(), spend()] : [spend(), legacy()]);
      const legacyResult = first === 'legacy' ? a : b;
      const spendResult = first === 'legacy' ? b : a;
      expect(spendResult.status).toBe('fulfilled');
      // After the controlled refund the replay answer is the recorded one (read only); before it, refused.
      if (legacyResult.status === 'fulfilled') {
        expect(legacyResult.value).toMatchObject({ changed: false });
      } else {
        expect(String((legacyResult as PromiseRejectedResult).reason)).toContain(REFUSED);
      }
      expect(w.store.docs.get(`readingCreditRecoveries/${operationId}`)).toMatchObject({ disposition: 'refunded' });
      expect(w.store.commits.filter((c) => c.some((x) => x.path === `readingCreditFences/${operationId}`))).toHaveLength(1);
      expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ reason: 'controlled_refund' });
    });

    it(`legacy consume ↔ spend completion (${first} first)`, async () => {
      const w = await world(new RacingStore());
      const operationId = await spendHeld(w, 31);
      seedResult(w.store, operationId);
      const legacy = () => w.ledger.resolveHeld({ ownerUserId: A, operationId, decision: 'consume' });
      const spend = () => w.settle({ ownerUserId: A, operationId, apply: toReady, disposition: 'consume' });
      const [a, b] = await Promise.allSettled(first === 'legacy' ? [legacy(), spend()] : [spend(), legacy()]);
      const legacyResult = first === 'legacy' ? a : b;
      const spendResult = first === 'legacy' ? b : a;
      expect(legacyResult.status).toBe('rejected');
      expect(spendResult.status).toBe('fulfilled');
      expect(w.store.docs.get(`spendDecisions/${decisionIdFor(A, operationId)}`)).toMatchObject({ state: 'committed' });
      expect(creditOf(w.store, operationId)).toMatchObject({ state: 'consumed' });
      expect(creditOf(w.store, operationId)?.resolvedConsumeAtMs).toBeUndefined(); // never the legacy consume
    });
  }
});

// ================================================================ 5. missing / mismatched binding

describe('D-214 — missing or mismatched bind information fails closed', () => {
  it('link bind ≠ credit bind (one of them the spend bind) → every legacy entry refused, nothing written', async () => {
    for (const which of ['link', 'credit'] as const) {
      const w = await world();
      const operationId = await spendHeld(w, which === 'link' ? 40 : 41);
      if (which === 'link') {
        const link = `readingCreditByOperation/${operationId}`;
        w.store.docs.set(link, { ...w.store.docs.get(link)!, bindId: 'f'.repeat(64) });
      } else {
        const path = creditPathOf(w.store, operationId);
        w.store.docs.set(path, { ...w.store.docs.get(path)!, bindId: 'f'.repeat(64) });
      }
      await expectAllRefused(w, operationId, 1);
    }
  });

  it('spend decision document missing (bind still the spend bind) → refused; never re-opened as legacy', async () => {
    const w = await world();
    const operationId = await spendHeld(w, 42);
    expect(w.store.docs.get(`readingCreditByOperation/${operationId}`)?.bindId)
      .toBe(fortunePackBindIdFor(decisionIdFor(A, operationId)));
    w.store.docs.delete(`spendDecisions/${decisionIdFor(A, operationId)}`);
    await expectAllRefused(w, operationId, 1);
  });

  it('operation gone + consumed spend credit + no evidence: the owner sweep never returns it (PO §2); legacy credit still returned', async () => {
    const w = await world();
    const spend = await spendHeld(w, 43);
    const legacy = await legacyReserved(w, 44);
    for (const operationId of [spend, legacy]) {
      const path = creditPathOf(w.store, operationId);
      w.store.docs.set(path, { ...w.store.docs.get(path)!, state: 'consumed' });
      w.store.docs.delete(`readingOperations/${operationId}`);
    }
    await w.ledger.listOpenPaidOperations(A);
    expect(creditOf(w.store, spend)).toMatchObject({ state: 'consumed' });
    expect(w.store.docs.has(`readingCreditFences/${spend}`)).toBe(false);
    expect(w.store.docs.has(`readingCreditFences/${legacy}`)).toBe(true);
    expect(w.store.docs.get(`readingCreditRecoveries/${legacy}`)).toMatchObject({ disposition: 'refunded' });
  });
});

// ================================================================ 6. account deletion barrier

describe('D-214 — account deletion barrier', () => {
  it('spend credit: every legacy entry refused with its EXACT refusal, nothing written; legacy credit: AccountDeletedError, nothing written', async () => {
    const w = await world();
    const spend = await spendHeld(w, 50);
    const legacy = await legacyReserved(w, 51);
    await w.ledger.holdUnknown({ ownerUserId: A, operationId: legacy });
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    const before = snapshot(w.store);
    for (const entry of legacyCalls(w, spend)) {
      // Every throwing entry reads the barrier first (D-215 P2-2: consume included)
      // → AccountDeletedError; reconcile answers `deleted`.
      if (entry.barred === 'deleted') {
        expect(await entry.call(), entry.name).toEqual({ disposition: 'deleted', changed: false });
      } else {
        expect(await refusalOf(entry.call()), entry.name).toBe(entry.barred);
      }
      expect(snapshot(w.store), entry.name).toBe(before);
    }
    for (const call of [
      () => w.ledger.resolveHeld({ ownerUserId: A, operationId: legacy, decision: 'refund' }),
      () => w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId: legacy, decision: 'refund' }),
      () => w.ledger.holdUnknown({ ownerUserId: A, operationId: legacy }),
    ]) {
      expect(await refusalOf(call())).toBe('account_deleted');
    }
    expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId: legacy })).toEqual({ disposition: 'deleted', changed: false });
    expect(snapshot(w.store)).toBe(before);
  });
});

// ================================================================ 7. E-07 reconcile matrix (T1)

const AGES: Array<[string, number]> = [['not_due', 0], ['31_min', 31 * 60_000], ['30_days', 30 * 24 * HOUR]];

describe('D-214 T1 — E-07 reconcileOperation: spend credit never settled; legacy credit unchanged', () => {
  for (const state of ['held', 'reserved'] as const) {
    for (const withResult of [true, false]) {
      for (const [age, offset] of AGES) {
        it(`spend ${state} × ${withResult ? 'result' : 'no result'} × ${age} → still_unknown, changed:false, nothing written`, async () => {
          const w = await world();
          const operationId = state === 'held' ? await spendHeld(w, 70) : await spendReserved(w, 70);
          if (withResult) seedResult(w.store, operationId);
          w.setNow(T0 + offset);
          const before = snapshot(w.store);
          expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId })).toEqual({ disposition: 'still_unknown', changed: false });
          expect(snapshot(w.store)).toBe(before);
          // A repeat is the same read-only answer.
          expect(await w.ledger.reconcileOperation({ ownerUserId: A, operationId })).toEqual({ disposition: 'still_unknown', changed: false });
          expect(snapshot(w.store)).toBe(before);
        });

        it(`legacy ${state} × ${withResult ? 'result' : 'no result'} × ${age} → unchanged E-07 behaviour`, async () => {
          const w = await world();
          const operationId = await legacyReserved(w, 71);
          if (state === 'held') await w.ledger.holdUnknown({ ownerUserId: A, operationId });
          if (withResult) seedResult(w.store, operationId);
          w.setNow(T0 + offset);
          const outcome = await w.ledger.reconcileOperation({ ownerUserId: A, operationId });
          if (withResult) {
            expect(outcome).toMatchObject({ disposition: 'consumed', changed: true });
            expect(creditOf(w.store, operationId)).toMatchObject({ state: 'consumed', deliveredAtMs: T0 + offset });
            expect(w.store.docs.get(`readingOperations/${operationId}`)).toMatchObject({ status: 'ready', resultId: RESULT_ID });
          } else if (offset === 0) {
            expect(outcome).toMatchObject({ disposition: 'not_due', changed: false });
            expect(creditOf(w.store, operationId)).toMatchObject({ state: state === 'held' ? 'held_unknown' : 'reserved' });
          } else {
            expect(outcome).toMatchObject({ disposition: 'refunded', changed: true });
            expect(w.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ reason: 'reconcile_refund' });
            expect(w.store.docs.get(`readingOperations/${operationId}`)).toMatchObject({ status: 'failed' });
            expect(w.store.docs.get(`readingCreditRecoveries/${operationId}`)).toMatchObject({ disposition: 'refunded' });
          }
          expect(w.store.readAfterWrite).toBe(0);
        });
      }
    }
  }
});

// ================================================================ 8. pendingRevocation (store revocation) on a spend credit (T1)

describe('D-214 T1 — store revocation (pendingRevocation) on a spend credit', () => {
  const STORE_KEY = 'synthetic-d214-store-key-1';
  const poolIds = (w: World) =>
    ([...w.store.docs.entries()].find(([p]) => p.startsWith('readingCreditPools/'))?.[1].availableIds ?? []) as string[];

  it('held spend credit marked pendingRevocation: legacy entries still refused; the operator controlled refund REVOKES it (never back to the user), no negative balance', async () => {
    const w = await world(new StrictStore(), { purchaseStoreKey: STORE_KEY });
    const operationId = await spendHeld(w, 80);
    expect(await w.ledger.revokeUnusedFromPurchase({ ownerUserId: A, storeKey: STORE_KEY })).toEqual({ revoked: 2, retained: 1 });
    const creditPath = creditPathOf(w.store, operationId);
    const creditId = creditPath.split('/')[1]!;
    expect(w.store.docs.get(creditPath)).toMatchObject({ state: 'held_unknown', pendingRevocation: true });
    await expectAllRefused(w, operationId, 1);
    w.setNow(T0 + WINDOW + 60_000);
    expect(await w.operator.controlledRefundHeld(issueHeldOperatorAuthority('operator:d214'), {
      identityKey: A, operationId, reasonCode: 'provider_outcome_unresolved',
      reason: 'synthetic: provider log has no outcome after the evidence window',
    })).toMatchObject({ state: 'released' });
    expect(w.store.docs.get(creditPath)).toMatchObject({ state: 'revoked', pendingRevocation: false, operationId: null });
    expect(w.store.docs.get(`readingCreditRecoveries/${operationId}`)).toMatchObject({ disposition: 'revoked' });
    expect(poolIds(w)).not.toContain(creditId);
    expect(await w.ledger.availableCount(A)).toBe(0);
    const summary = await w.ledger.accountSummary(A);
    expect(summary.available).toBeGreaterThanOrEqual(0);
    expect(summary).toEqual({ available: 0, reserved: 0, held: 0 });
    expect(w.store.readAfterWrite).toBe(0);
  });

  it('reserved spend credit marked pendingRevocation: legacy entries refused; the spend refund (settlement release) REVOKES it, no negative balance', async () => {
    const w = await world(new StrictStore(), { purchaseStoreKey: STORE_KEY });
    const operationId = await spendReserved(w, 81);
    await w.ledger.revokeUnusedFromPurchase({ ownerUserId: A, storeKey: STORE_KEY });
    const creditPath = creditPathOf(w.store, operationId);
    const creditId = creditPath.split('/')[1]!;
    expect(w.store.docs.get(creditPath)).toMatchObject({ state: 'reserved', pendingRevocation: true });
    await expectAllRefused(w, operationId, 1);
    expect(await w.settle({ ownerUserId: A, operationId, apply: toFailed, disposition: 'refund' })).toMatchObject({ status: 'failed' });
    expect(w.store.docs.get(creditPath)).toMatchObject({ state: 'revoked', pendingRevocation: false });
    expect(w.store.docs.get(`spendDecisions/${decisionIdFor(A, operationId)}`)).toMatchObject({ state: 'released' });
    expect(poolIds(w)).not.toContain(creditId);
    expect(await w.ledger.accountSummary(A)).toEqual({ available: 0, reserved: 0, held: 0 });
    expect(w.store.readAfterWrite).toBe(0);
  });
});
