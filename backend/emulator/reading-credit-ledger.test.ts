/**
 * E-07 — paid fortune credit ledger against the real Firestore emulator (real
 * transactions, real contention). Not part of the mock suite: the in-memory
 * store serializes every transaction, so it cannot prove concurrency.
 * Fails closed unless the emulator is local and the project is `demo-`.
 * Fake identities only; every id carries a per-run prefix.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { FieldValue, Firestore } from '@google-cloud/firestore';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import {
  SCHEMA_VERSION,
  toStoredDocument,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import {
  FirestoreReadingCreditLedger,
  ReadingCreditPurchaseError,
} from '../src/reading/reading-credit-ledger.js';
import {
  ReadingCreditRequiredError,
  ReadingCreditUnavailableError,
  type CreditReadingType,
} from '../src/reading/reading-credit-policy.js';

import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import { ReadingFencedError, READING_CREDIT_FENCES } from '../src/reading/reading-credit-fence.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import { FirestoreProviderStageRepository } from '../src/reading/provider-stage-repository.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingStagedImageService } from '../src/reading/operation-staged-image-service.js';
import { PROCESSING_LEASE_MS } from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { ReadingWorkerFailure } from '../src/reading/reading-worker-telemetry.js';
import { createOwnerReconcileSweep } from '../src/billing/fortune-reconcile-sweep.js';
import { FirestoreSharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { fakeJpeg, testConfig } from '../tests/helpers.js';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');
if (!/^(localhost|127\.0\.0\.1|\[::1\]):\d+$/.test(host)) throw new Error('firestore_emulator_not_local');
const projectId = 'demo-oracly';
const firestore = new Firestore({ projectId, host, ssl: false });
const store = firestore as unknown as FirestoreLike;

const run = `e07-${Date.now().toString(36)}`;
const h = (v: string) => createHash('sha256').update(`${run}-${v}`).digest('hex');
const owner = (n: string) => `sub:${h(`owner-${n}`).slice(0, 24)}`;
const opId = (n: string) => h(`op-${n}`).slice(0, 32);
const storeKey = (n: string) => `gp:${h(`store-${n}`)}`;
const resultIdOf = (operationId: string) => `coffee_${operationId}`;

const ledger = new FirestoreReadingCreditLedger(store, { now: () => new Date() });

async function buy(who: string, n: string, units: 1 | 3 | 10) {
  return ledger.grantPurchasedPack({
    ownerUserId: who, platform: 'android', productId: `fortune_pack_${units}`, units, storeKey: storeKey(n),
  });
}

async function reserve(who: string, n: string, readingType: CreditReadingType = 'coffee') {
  return ledger.reserveForCreate({
    ownerUserId: who, readingType, idempotencyKey: `${run}-idem-${n}`, proposedOperationId: opId(n),
  });
}

/** The operation document the paid create writes next to its reservation. */
async function seedOperation(
  who: string,
  operationId: string,
  status: 'processing' | 'waiting' = 'processing',
  agoMs = 0,
) {
  const now = Date.now() - agoMs;
  const record: ReadingOperationRecord = {
    schemaVersion: SCHEMA_VERSION, operationId, ownerUserId: who, readingType: 'coffee', language: 'tr',
    status, createdAtMs: now, readyAtMs: now, updatedAtMs: now, sourceRequestId: `${run}-src-${operationId}`,
    resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null,
    executionStartedAtMs: status === 'processing' ? now : null, executionMode: null,
    coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null,
  };
  await firestore.collection('readingOperations').doc(operationId).set(toStoredDocument(record));
}

async function seedResult(who: string, operationId: string) {
  await firestore.collection('readingOperationResults').doc(operationId).set({
    ownerUserId: who, operationId, readingType: 'coffee', resultId: resultIdOf(operationId),
  });
}

const toReady = (operationId: string) => (r: ReadingOperationRecord): ReadingOperationRecord =>
  r.status === 'ready' && r.resultId === resultIdOf(operationId)
    ? r
    : { ...r, status: 'ready', resultId: resultIdOf(operationId), failureCode: null, updatedAtMs: Date.now() };
const toFailed = (r: ReadingOperationRecord): ReadingOperationRecord =>
  ({ ...r, status: 'failed', failureCode: 'unavailable', updatedAtMs: Date.now() });

const creditState = async (operationId: string) => (await ledger.inspectByOperation(operationId))?.state ?? null;
const opStatus = async (operationId: string) =>
  (await firestore.collection('readingOperations').doc(operationId).get()).data()?.status;

async function eventCount(operationId: string, action: string): Promise<number> {
  const snap = await firestore.collection('readingCreditEvents')
    .where('operationId', '==', operationId).where('action', '==', action).get();
  return snap.size;
}

/** Transaction contention (ABORTED) is retried like a real client retry with
 * the SAME idempotency key; a definitive ledger answer is returned. */
async function untilDefinitive<T>(call: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      return { ok: true, value: await call() };
    } catch (error) {
      if (error instanceof ReadingCreditRequiredError || error instanceof ReadingCreditUnavailableError ||
          error instanceof ReadingCreditPurchaseError || error instanceof AccountDeletedError ||
          error instanceof ReadingFencedError) {
        return { ok: false, error };
      }
      if ((error as { code?: unknown }).code !== 10) throw error; // only ABORTED is retried
    }
  }
  throw new Error('contention_not_resolved');
}

describe('paid fortune credit ledger on the Firestore emulator (E-07)', () => {
  it('one store transaction grants one pack once, to one owner, even under concurrent replay', async () => {
    const a = owner('p-a');
    const b = owner('p-b');
    const results = await Promise.all(Array.from({ length: 6 }, () => untilDefinitive(() => buy(a, 'p1', 3))));
    const values = results.map((r) => {
      if (!r.ok) throw r.error;
      return r.value;
    });
    expect(values.filter((v) => v.created)).toHaveLength(1);
    const ids = values[0]!.creditIds;
    expect(ids).toHaveLength(3);
    for (const v of values) expect(v.creditIds).toEqual(ids);
    expect(await ledger.availableCount(a)).toBe(3);

    await expect(buy(b, 'p1', 3)).rejects.toMatchObject({ code: 'owned_by_other' });
    await expect(buy(a, 'p1', 10)).rejects.toMatchObject({ code: 'replay_mismatch' });
    expect(await ledger.availableCount(a)).toBe(3);
    expect(await ledger.availableCount(b)).toBe(0);
  });

  it('K available credits and N>K concurrent reservations: exactly K succeed, no credit twice', async () => {
    const a = owner('c-a');
    await buy(a, 'c1', 3);
    const n = 7;
    const results = await Promise.all(Array.from({ length: n }, (_, i) => untilDefinitive(() => reserve(a, `c-${i}`))));
    const ok = results.filter((r): r is { ok: true; value: Awaited<ReturnType<typeof reserve>> } => r.ok);
    const refused = results.filter((r) => !r.ok);
    expect(ok).toHaveLength(3);
    expect(new Set(ok.map((r) => r.value.creditId)).size).toBe(3);
    expect(refused).toHaveLength(n - 3);
    for (const r of refused) if (!r.ok) expect(r.error).toBeInstanceOf(ReadingCreditRequiredError);
    expect(await ledger.availableCount(a)).toBe(0);
    expect(await ledger.accountSummary(a)).toMatchObject({ available: 0, reserved: 3, held: 0 });
  });

  it('a replayed create (same idempotency key, concurrent) never reserves a second credit', async () => {
    const a = owner('r-a');
    await buy(a, 'r1', 3);
    const results = await Promise.all(Array.from({ length: 5 }, () => untilDefinitive(() => reserve(a, 'r-same'))));
    const values = results.map((r) => {
      if (!r.ok) throw r.error;
      return r.value;
    });
    expect(new Set(values.map((v) => v.creditId)).size).toBe(1);
    expect(new Set(values.map((v) => v.operationId))).toEqual(new Set([opId('r-same')]));
    expect(values.filter((v) => !v.replayed)).toHaveLength(1);
    expect(await ledger.availableCount(a)).toBe(2);
  });

  it('consume settles once: a repeated or concurrent consume does not spend again', async () => {
    const a = owner('s-a');
    await buy(a, 's1', 3);
    const r = await reserve(a, 's-op');
    await seedOperation(a, r.operationId);
    await seedResult(a, r.operationId);
    const settles = await Promise.all(Array.from({ length: 4 }, () =>
      untilDefinitive(() => ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toReady(r.operationId), 'consume'))));
    for (const s of settles) expect(s.ok).toBe(true);
    await ledger.consume({ ownerUserId: a, operationId: r.operationId });
    expect(await creditState(r.operationId)).toBe('consumed');
    expect(await opStatus(r.operationId)).toBe('ready');
    expect(await eventCount(r.operationId, 'consume')).toBe(1);
    expect(await ledger.availableCount(a)).toBe(2);
  });

  it('consume without the matching stored result is refused; the credit stays reserved', async () => {
    const a = owner('n-a');
    await buy(a, 'n1', 1);
    const r = await reserve(a, 'n-op');
    await seedOperation(a, r.operationId);
    await expect(ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toReady(r.operationId), 'consume'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await creditState(r.operationId)).toBe('reserved');
    expect(await opStatus(r.operationId)).toBe('processing');
  });

  it('a refund is refused once a result exists, also when it races the consume', async () => {
    const a = owner('x-a');
    await buy(a, 'x1', 3);
    const r = await reserve(a, 'x-op');
    await seedOperation(a, r.operationId);
    await seedResult(a, r.operationId);
    const [consume, refund] = await Promise.all([
      untilDefinitive(() => ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toReady(r.operationId), 'consume')),
      untilDefinitive(() => ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'refund')),
    ]);
    expect(consume!.ok).toBe(true);
    expect(refund!.ok).toBe(false);
    expect(await creditState(r.operationId)).toBe('consumed');
    expect(await ledger.availableCount(a)).toBe(2);
    // The non-transactional refund helper cannot give a consumed credit back either.
    await ledger.refund({ ownerUserId: a, operationId: r.operationId });
    expect(await creditState(r.operationId)).toBe('consumed');
    expect(await ledger.availableCount(a)).toBe(2);
  });

  it('a failed reading returns exactly its own reserved credit, once', async () => {
    const a = owner('f-a');
    const bought = await buy(a, 'f1', 3);
    const r = await reserve(a, 'f-op');
    await seedOperation(a, r.operationId);
    expect(await ledger.availableCount(a)).toBe(2);
    const refunds = await Promise.all(Array.from({ length: 3 }, () =>
      untilDefinitive(() => ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'refund'))));
    for (const s of refunds) expect(s.ok).toBe(true);
    expect(await ledger.availableCount(a)).toBe(3);
    expect(await opStatus(r.operationId)).toBe('failed');
    expect(await ledger.inspectByOperation(r.operationId)).toBeNull();
    const pool = await ledger.accountSummary(a);
    expect(pool).toMatchObject({ available: 3, reserved: 0, held: 0 });
    const credit = (await firestore.collection('readingCredits').doc(r.creditId).get()).data();
    expect(credit).toMatchObject({ state: 'available', operationId: null, ownerUserId: a });
    expect(bought.creditIds).toContain(r.creditId);
    expect(await eventCount(r.operationId, 'refund')).toBe(1);
  });

  it('another owner cannot consume, refund, settle or recover a foreign operation', async () => {
    const a = owner('o-a');
    const b = owner('o-b');
    await buy(a, 'o1', 1);
    await buy(b, 'o2', 1);
    const r = await reserve(a, 'o-op');
    await seedOperation(a, r.operationId);
    await seedResult(a, r.operationId);

    await expect(ledger.settleOperation({ ownerUserId: b, operationId: r.operationId }, toReady(r.operationId), 'consume'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    await expect(ledger.settleOperation({ ownerUserId: b, operationId: r.operationId }, toFailed, 'refund'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    await expect(ledger.consume({ ownerUserId: b, operationId: r.operationId }))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    await ledger.refund({ ownerUserId: b, operationId: r.operationId }); // silent no-op
    await expect(ledger.resolveHeld({ ownerUserId: b, operationId: r.operationId, decision: 'refund' }))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await ledger.settleHeldFromEvidence({ ownerUserId: b, operationId: r.operationId, decision: 'refund' }))
      .toEqual({ disposition: 'still_unknown', changed: false });
    // B cannot replay A's create key to take A's reservation.
    await expect(ledger.reserveForCreate({
      ownerUserId: b, readingType: 'coffee', idempotencyKey: `${run}-idem-o-op`, proposedOperationId: opId('o-b-op'),
    })).rejects.toBeInstanceOf(ReadingCreditUnavailableError);

    expect(await creditState(r.operationId)).toBe('reserved');
    expect(await opStatus(r.operationId)).toBe('processing');
    expect(await ledger.availableCount(a)).toBe(0);
    expect(await ledger.availableCount(b)).toBe(1);
  });

  it('the deletion barrier refuses settlement in the same transaction; nothing changes', async () => {
    const a = owner('d-a');
    await buy(a, 'd1', 3);
    const consumeOp = await reserve(a, 'd-op1');
    const refundOp = await reserve(a, 'd-op2');
    for (const op of [consumeOp, refundOp]) await seedOperation(a, op.operationId);
    await seedResult(a, consumeOp.operationId);
    await firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(a)).set({
      receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    await expect(ledger.settleOperation({ ownerUserId: a, operationId: consumeOp.operationId }, toReady(consumeOp.operationId), 'consume'))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(ledger.settleOperation({ ownerUserId: a, operationId: refundOp.operationId }, toFailed, 'refund'))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(ledger.settleOperation({ ownerUserId: a, operationId: refundOp.operationId }, toFailed, 'hold'))
      .rejects.toBeInstanceOf(AccountDeletedError);
    expect(await creditState(consumeOp.operationId)).toBe('reserved');
    expect(await creditState(refundOp.operationId)).toBe('reserved');
    expect(await opStatus(consumeOp.operationId)).toBe('processing');
    expect(await opStatus(refundOp.operationId)).toBe('processing');
    expect(await ledger.availableCount(a)).toBe(1);
  });

  it('hold → unknown evidence writes nothing → one refund, never flipped by a replay', async () => {
    const a = owner('h-a');
    await buy(a, 'h1', 3);
    const r = await reserve(a, 'h-op');
    await seedOperation(a, r.operationId);
    await ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'hold');
    expect(await creditState(r.operationId)).toBe('held_unknown');
    expect(await opStatus(r.operationId)).toBe('failed');
    expect(await ledger.accountSummary(a)).toMatchObject({ available: 2, reserved: 0, held: 1 });
    expect(await ledger.listHeldOperations(a)).toEqual([{ operationId: r.operationId, readingType: 'coffee' }]);
    // Held is neither spendable nor refundable by the normal paths.
    await expect(ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'refund'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);

    expect(await ledger.settleHeldFromEvidence({ ownerUserId: a, operationId: r.operationId, decision: 'unknown' }))
      .toEqual({ disposition: 'still_unknown', changed: false });
    expect(await creditState(r.operationId)).toBe('held_unknown');

    const recoveries = await Promise.all(Array.from({ length: 3 }, () =>
      untilDefinitive(() => ledger.settleHeldFromEvidence({ ownerUserId: a, operationId: r.operationId, decision: 'refund' }))));
    const values = recoveries.map((x) => {
      if (!x.ok) throw x.error;
      return x.value;
    });
    expect(values.filter((v) => v.changed)).toHaveLength(1);
    for (const v of values) expect(v.disposition).toBe('refunded');
    expect(await ledger.settleHeldFromEvidence({ ownerUserId: a, operationId: r.operationId, decision: 'consume' }))
      .toEqual({ disposition: 'refunded', changed: false });
    expect(await ledger.availableCount(a)).toBe(3);
    expect(await ledger.listHeldOperations(a)).toEqual([]);
  });

  it('the deletion barrier refuses a reservation and a purchased pack in the same transaction', async () => {
    const a = owner('db-a');
    await buy(a, 'db1', 1);
    await firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(a)).set({
      receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    await expect(reserve(a, 'db-op')).rejects.toBeInstanceOf(AccountDeletedError);
    expect(await ledger.inspectByOperation(opId('db-op'))).toBeNull();
    expect(await ledger.availableCount(a)).toBe(1);
    await expect(buy(a, 'db2', 3)).rejects.toBeInstanceOf(AccountDeletedError);
    expect(await ledger.inspectPurchase(storeKey('db2'))).toBeNull();
    expect(await ledger.availableCount(a)).toBe(1);
  });

  it('client claim and fail are refused on a paid operation; the worker claim is unchanged', async () => {
    const a = owner('cl-a');
    await buy(a, 'cl1', 1);
    const r = await reserve(a, 'cl-op');
    await seedOperation(a, r.operationId, 'waiting');
    const clock = { now: () => new Date() };
    const flow = new ReadingFlow(store, clock,
      new ReadingOperationService(new FirestoreReadingOperationRepository(store), clock, provisionalWaitPolicy()),
      null, null, ledger);
    await expect(flow.claimFromClient(a, r.operationId)).rejects.toMatchObject({ code: 'conflict' });
    await expect(flow.failFromClient({ ownerUserId: a, operationId: r.operationId })).rejects.toMatchObject({ code: 'conflict' });
    expect(await opStatus(r.operationId)).toBe('waiting');
    expect(await creditState(r.operationId)).toBe('reserved');
    expect((await flow.claim(a, r.operationId)).execute).toBe(true);
    expect(await opStatus(r.operationId)).toBe('processing');
  });

  it('hold → resolveHeld consume keeps the credit spent; a second resolve is refused', async () => {
    const a = owner('k-a');
    await buy(a, 'k1', 1);
    const r = await reserve(a, 'k-op');
    await seedOperation(a, r.operationId);
    await ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'hold');
    await ledger.resolveHeld({ ownerUserId: a, operationId: r.operationId, decision: 'consume' });
    expect(await creditState(r.operationId)).toBe('consumed');
    await expect(ledger.resolveHeld({ ownerUserId: a, operationId: r.operationId, decision: 'refund' }))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await ledger.availableCount(a)).toBe(0);
  });
});

// E-07 (D-32) — fence, reconciliation and races on real transactions.
const results = new ReadingResultRepository(store);
const stages = new FirestoreProviderStageRepository(store);
const TWO_HOURS = 2 * 60 * 60 * 1000;
const persist = (who: string, operationId: string) => results.persistOnce({
  schemaVersion: 1, operationId, ownerUserId: who, readingType: 'coffee', resultId: resultIdOf(operationId),
  data: { overall: 'emulator' }, persistedAtMs: Date.now(), notificationSentAtMs: null,
});
const fenceExists = async (operationId: string) =>
  (await firestore.collection(READING_CREDIT_FENCES).doc(operationId).get()).exists;
const resultExists = async (operationId: string) =>
  (await firestore.collection('readingOperationResults').doc(operationId).get()).exists;

describe('E-07 D-32 fence and reconciliation on the Firestore emulator', () => {
  it('[4][6] reconcile (fence + refund) racing a late persistOnce: exactly one outcome, never both', async () => {
    for (let i = 0; i < 6; i += 1) {
      const a = owner(`rr-a-${i}`);
      await buy(a, `rr-${i}`, 1);
      const r = await reserve(a, `rr-op-${i}`);
      await seedOperation(a, r.operationId, 'processing', TWO_HOURS);
      const [rec, late] = await Promise.all([
        untilDefinitive(() => ledger.reconcileOperation({ ownerUserId: a, operationId: r.operationId })),
        untilDefinitive(() => persist(a, r.operationId)),
      ]);
      expect(rec.ok).toBe(true);
      const hasResult = await resultExists(r.operationId);
      const fenced = await fenceExists(r.operationId);
      expect(hasResult).not.toBe(fenced);
      if (hasResult) {
        expect(late.ok).toBe(true);
        // The reconcile either consumed it in the same race or a re-run does.
        await ledger.reconcileOperation({ ownerUserId: a, operationId: r.operationId });
        expect(await creditState(r.operationId)).toBe('consumed');
        expect(await opStatus(r.operationId)).toBe('ready');
        expect(await ledger.availableCount(a)).toBe(0);
      } else {
        expect(late.ok).toBe(false);
        if (!late.ok) expect(late.error).toBeInstanceOf(ReadingFencedError);
        expect(await ledger.inspectByOperation(r.operationId)).toBeNull();
        expect(await opStatus(r.operationId)).toBe('failed');
        expect(await ledger.availableCount(a)).toBe(1);
      }
    }
  });

  it('[3] worker consume racing reconcile: one consume, no refund', async () => {
    const a = owner('cr-a');
    await buy(a, 'cr1', 1);
    const r = await reserve(a, 'cr-op');
    await seedOperation(a, r.operationId, 'processing', TWO_HOURS);
    await persist(a, r.operationId);
    const outcomes = await Promise.all([
      untilDefinitive(() => ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toReady(r.operationId), 'consume')),
      untilDefinitive(() => ledger.reconcileOperation({ ownerUserId: a, operationId: r.operationId })),
    ]);
    for (const o of outcomes) expect(o.ok).toBe(true);
    expect(await creditState(r.operationId)).toBe('consumed');
    expect(await fenceExists(r.operationId)).toBe(false);
    expect(await eventCount(r.operationId, 'consume') + await eventCount(r.operationId, 'reconcile_consume')).toBe(1);
    expect(await ledger.availableCount(a)).toBe(0);
  });

  it('[8] concurrent reconciliations: one refund, one fence, no extra credit', async () => {
    const a = owner('cc-a');
    await buy(a, 'cc1', 1);
    const r = await reserve(a, 'cc-op');
    await seedOperation(a, r.operationId, 'processing', TWO_HOURS);
    const outcomes = await Promise.all(Array.from({ length: 5 }, () =>
      untilDefinitive(() => ledger.reconcileOperation({ ownerUserId: a, operationId: r.operationId }))));
    const values = outcomes.map((o) => {
      if (!o.ok) throw o.error;
      return o.value;
    });
    expect(values.filter((v) => v.changed)).toHaveLength(1);
    for (const v of values) expect(v.disposition).toBe('refunded');
    expect(await ledger.availableCount(a)).toBe(1);
    expect(await eventCount(r.operationId, 'reconcile_refund')).toBe(1);
    expect(await fenceExists(r.operationId)).toBe(true);
  });

  it('[12][S2] below the threshold nothing is written; a fenced operation starts no provider attempt', async () => {
    const a = owner('th-a');
    await buy(a, 'th1', 1);
    const r = await reserve(a, 'th-op');
    await seedOperation(a, r.operationId, 'processing');
    expect((await ledger.reconcileOperation({ ownerUserId: a, operationId: r.operationId })).disposition).toBe('not_due');
    expect(await fenceExists(r.operationId)).toBe(false);
    expect(await creditState(r.operationId)).toBe('reserved');
    await ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'refund');
    expect(await fenceExists(r.operationId)).toBe(true);
    await expect(stages.claimAttempt(r.operationId, a)).rejects.toBeInstanceOf(ReadingFencedError);
    await expect(persist(a, r.operationId)).rejects.toBeInstanceOf(ReadingFencedError);
  });

  it('[16] account deletion racing a purchased pack: granted before the barrier or refused, never half', async () => {
    for (let i = 0; i < 4; i += 1) {
      const a = owner(`dg-a-${i}`);
      const [, grant] = await Promise.allSettled([
        firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(a)).set({
          receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
        }),
        untilDefinitive(() => buy(a, `dg-${i}`, 3)),
      ]);
      expect(grant.status).toBe('fulfilled');
      const purchase = await ledger.inspectPurchase(storeKey(`dg-${i}`));
      if (grant.status === 'fulfilled' && grant.value.ok) {
        expect(purchase?.ownerUserId).toBe(a); // committed before the barrier: the deletion sweep removes it
        expect(await ledger.availableCount(a)).toBe(3);
      } else {
        if (grant.status === 'fulfilled' && !grant.value.ok) expect(grant.value.error).toBeInstanceOf(AccountDeletedError);
        expect(purchase).toBeNull();
        expect(await ledger.availableCount(a)).toBe(0);
      }
    }
  });

  it('[16][F5] deterministic: barrier committed first → pack and reservation are always refused', async () => {
    const a = owner('dg-seq-a');
    await buy(a, 'dg-seq-0', 1);
    await firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(a)).set({
      receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    await expect(buy(a, 'dg-seq-1', 3)).rejects.toBeInstanceOf(AccountDeletedError);
    await expect(reserve(a, 'dg-seq-op')).rejects.toBeInstanceOf(AccountDeletedError);
    expect(await ledger.inspectPurchase(storeKey('dg-seq-1'))).toBeNull();
    expect(await ledger.inspectByOperation(opId('dg-seq-op'))).toBeNull();
    expect(await ledger.availableCount(a)).toBe(1);
  });

  it('[F2] after the barrier, refund / abandon / resolveHeld / evidence recovery write nothing (real tx)', async () => {
    const a = owner('f2-a');
    await buy(a, 'f2-1', 3);
    const r = await reserve(a, 'f2-op');
    const held = await reserve(a, 'f2-held');
    await seedOperation(a, held.operationId);
    await ledger.settleOperation({ ownerUserId: a, operationId: held.operationId }, (x) => x, 'hold');
    await firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(a)).set({
      receiptId: accountDeletionReceiptId(a), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    await expect(ledger.refund({ ownerUserId: a, operationId: r.operationId })).rejects.toBeInstanceOf(AccountDeletedError);
    await expect(ledger.releaseReservation({ ownerUserId: a, operationId: r.operationId, idempotencyKey: 'x' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(ledger.resolveHeld({ ownerUserId: a, operationId: held.operationId, decision: 'refund' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(ledger.settleHeldFromEvidence({ ownerUserId: a, operationId: held.operationId, decision: 'refund' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    expect(await fenceExists(r.operationId)).toBe(false);
    expect(await fenceExists(held.operationId)).toBe(false);
    expect(await creditState(r.operationId)).toBe('reserved');
    expect(await creditState(held.operationId)).toBe('held_unknown');
  });

  it('[F3] a pre-fence refund is found by the real event query: result hidden, not free', async () => {
    const a = owner('f3-a');
    await buy(a, 'f3-1', 1);
    const r = await reserve(a, 'f3-op');
    await ledger.refund({ ownerUserId: a, operationId: r.operationId });
    await firestore.collection(READING_CREDIT_FENCES).doc(r.operationId).delete(); // as before E-07
    expect(await ledger.resultVisibility(r.operationId)).toBe('hidden');
    expect(await ledger.resultVisibility(opId('f3-never-paid'))).toBe('free');
  });

  it('[F7] markCompleted refuses a fenced operation (real tx)', async () => {
    const a = owner('f7-a');
    await buy(a, 'f7-1', 1);
    const r = await reserve(a, 'f7-op');
    await seedOperation(a, r.operationId);
    await ledger.settleOperation({ ownerUserId: a, operationId: r.operationId }, toFailed, 'refund');
    await expect(stages.markCompleted(r.operationId, a, { overall: 'late' })).rejects.toBeInstanceOf(ReadingFencedError);
  });

  it('[S4] the client SDK can neither read nor write a fence (rules deny-all)', async () => {
    const rulesBase = `http://${host}/v1/projects/${projectId}/databases/(default)/documents`;
    const read = await fetch(`${rulesBase}/${READING_CREDIT_FENCES}/${opId('rules-op')}`);
    const write = await fetch(`${rulesBase}/${READING_CREDIT_FENCES}/${opId('rules-op')}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { ownerUserId: { stringValue: 'intruder' } } }),
    });
    expect(read.status).toBe(403);
    expect(write.status).toBe(403);
  });
});

// E-07 Step 3b — the PO rule: transaction / race scenarios proven on real
// Firestore, not only on the serialized in-memory store. The worker harness
// below runs the real processor, flow, ledger and repositories against the
// emulator; only the provider and the image bytes store are local fakes.
class StepClock {
  constructor(public ms: number) {}
  now(): Date { return new Date(this.ms); }
}

const HALF_HOUR_MS = 30 * 60 * 1000;
const stagingConfig = testConfig({ READING_STAGING_BUCKET: 'test-bucket' });
const objectStore = new MemoryStagedObjectStore();

/** Fresh objects over the SAME emulator: nothing survives in memory between instances. */
function workerInstance(clock: StepClock, ai: { calls: number; mode: 'ok' | 'throw' }) {
  const ledgerN = new FirestoreReadingCreditLedger(store, clock);
  const repository = new FirestoreReadingOperationRepository(store);
  const plain = new ReadingOperationService(repository, clock, provisionalWaitPolicy());
  const paid = new ReadingOperationService(repository, clock, provisionalWaitPolicy(), undefined, ledgerN);
  const flow = new ReadingFlow(store, clock, plain, null, null, ledgerN);
  const stagedRepository = new FirestoreReadingStagedImageRepository(store);
  const stagedImages = new ReadingStagedImageService(stagedRepository, objectStore, plain, clock, stagingConfig);
  const resultsN = new ReadingResultRepository(store);
  const stagesN = new FirestoreProviderStageRepository(store, clock);
  const provider = {
    async handle() {
      ai.calls += 1;
      if (ai.mode === 'throw') throw new Error('transient_provider_failure');
      return { overall: 'emulator paid result', symbols: [], themes: [] };
    },
  };
  const scheduled: Array<{ operationId: string; atMs: number; trigger: string }> = [];
  const processor = new ReadingProcessor(
    repository, flow, stagedRepository, stagedImages, resultsN, provider, clock, undefined, false, stagesN,
  );
  processor.setPaidReconcileScheduler({ async schedule(input) { scheduled.push(input); } });
  return { ledger: ledgerN, repository, paid, flow, stagedImages, results: resultsN, stages: stagesN, processor, scheduled };
}

async function createStagedPaid(w: ReturnType<typeof workerInstance>, who: string, n: string) {
  await w.ledger.grantPurchasedPack({
    ownerUserId: who, platform: 'android', productId: 'fortune_pack_3', units: 3, storeKey: storeKey(`w-${n}`),
  });
  const operation = await w.paid.create({
    ownerUserId: who, readingType: 'palm', sourceRequestId: `${run}-w-${n}`.slice(0, 64),
    idempotencyScope: 'paid', instant: true,
  });
  await w.flow.remember(operation);
  await w.stagedImages.stage({
    ownerUserId: who, operationId: operation.operationId, mimeType: 'image/jpeg',
    imageBase64: fakeJpeg().toString('base64'), handSide: 'right',
  });
  return operation.operationId;
}

const persistPalm = (r: ReadingResultRepository, who: string, operationId: string, atMs: number) => r.persistOnce({
  schemaVersion: 1, operationId, ownerUserId: who, readingType: 'palm', resultId: `palm_${operationId}`,
  data: { overall: 'late emulator result' }, persistedAtMs: atMs, notificationSentAtMs: null,
});

/** Unknown provider outcome on real Firestore: delivery 1 dies mid-call, delivery 2 finds in_flight. */
async function heldOnEmulator(w: ReturnType<typeof workerInstance>, ai: { calls: number; mode: 'ok' | 'throw' }, who: string, n: string) {
  const operationId = await createStagedPaid(w, who, n);
  ai.mode = 'throw';
  await expect(w.processor.process(operationId)).rejects.toBeTruthy();
  ai.mode = 'ok';
  expect(await w.processor.process(operationId)).toBe('failed');
  return operationId;
}

describe('E-07 Step 3b — worker, hold and reconcile races on the Firestore emulator', () => {
  it('[10] unknown outcome: held_unknown, operation processing, redelivery a no-op, one provider call', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('s10-a');
    const operationId = await heldOnEmulator(w, ai, a, 's10');
    expect(ai.calls).toBe(1);
    expect(await creditState(operationId)).toBe('held_unknown');
    expect(await opStatus(operationId)).toBe('processing');
    expect(await fenceExists(operationId)).toBe(false);
    expect(await ledger.availableCount(a)).toBe(2);
    clock.ms += PROCESSING_LEASE_MS + 1;
    expect(await w.processor.process(operationId)).toBe('noop');
    expect(ai.calls).toBe(1);
    expect(w.scheduled.filter((s) => s.trigger === 'reconcile')).toHaveLength(1);
  });

  it('[5] old lease vs new attempt, concurrent: no second provider call, one delivery, one consume', async () => {
    for (let i = 0; i < 3; i += 1) {
      const clock = new StepClock(Date.now());
      const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
      const w = workerInstance(clock, ai);
      const a = owner(`s5-a-${i}`);
      const operationId = await createStagedPaid(w, a, `s5-${i}`);
      // Worker A: claimed and inside the provider call.
      expect((await w.flow.claim(a, operationId)).execute).toBe(true);
      expect((await w.stages.claimAttempt(operationId, a)).initiate).toBe(true);
      clock.ms += PROCESSING_LEASE_MS + 1;
      // Worker B (lease expired) races A's late persist + complete.
      const [b, late] = await Promise.allSettled([
        w.processor.process(operationId),
        (async () => {
          await persistPalm(w.results, a, operationId, clock.ms);
          return w.flow.complete({ ownerUserId: a, operationId, resultId: `palm_${operationId}` });
        })(),
      ]);
      expect(ai.calls).toBe(0); // B never called the provider
      if (late.status === 'rejected') {
        // A lost a transaction race: the stored result is still delivered by reconciliation.
        expect(await w.ledger.reconcileOperation({ ownerUserId: a, operationId })).toMatchObject({ disposition: 'consumed' });
      }
      if (b.status === 'fulfilled') expect(['noop', 'failed']).toContain(b.value);
      expect(await creditState(operationId)).toBe('consumed');
      expect(await opStatus(operationId)).toBe('ready');
      expect(await fenceExists(operationId)).toBe(false);
      expect(await ledger.availableCount(a)).toBe(2);
      expect(await w.ledger.resultVisibility(operationId)).toBe('visible');
    }
  });

  it('[7] stuck reservation (no task left): due → reconcileOperation fences and refunds on real Firestore', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('s7-a');
    const operationId = await createStagedPaid(w, a, 's7');
    await w.flow.claim(a, operationId); // the worker died right after the claim
    expect((await w.ledger.reconcileOperation({ ownerUserId: a, operationId })).disposition).toBe('not_due');
    expect(await fenceExists(operationId)).toBe(false);
    clock.ms += HALF_HOUR_MS;
    expect(await w.ledger.reconcileOperation({ ownerUserId: a, operationId })).toEqual({ disposition: 'refunded', changed: true });
    expect(await fenceExists(operationId)).toBe(true);
    expect(await opStatus(operationId)).toBe('failed');
    expect(await ledger.availableCount(a)).toBe(3);
    await expect(w.stages.claimAttempt(operationId, a)).rejects.toBeInstanceOf(ReadingFencedError);
    expect(ai.calls).toBe(0);
  });

  it('[11] held late success vs due reconcile, concurrent: result first → consume/ready; fence first → result refused', async () => {
    for (let i = 0; i < 4; i += 1) {
      const clock = new StepClock(Date.now());
      const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
      const w = workerInstance(clock, ai);
      const a = owner(`s11-a-${i}`);
      const operationId = await heldOnEmulator(w, ai, a, `s11-${i}`);
      clock.ms += HALF_HOUR_MS;
      const [rec, late] = await Promise.all([
        untilDefinitive(() => w.ledger.reconcileOperation({ ownerUserId: a, operationId })),
        untilDefinitive(() => persistPalm(w.results, a, operationId, clock.ms)),
      ]);
      expect(rec.ok).toBe(true);
      const delivered = await resultExists(operationId);
      expect(delivered).not.toBe(await fenceExists(operationId));
      if (delivered) {
        expect(late.ok).toBe(true);
        await w.ledger.reconcileOperation({ ownerUserId: a, operationId });
        expect(await creditState(operationId)).toBe('consumed');
        expect(await opStatus(operationId)).toBe('ready');
        expect(await ledger.availableCount(a)).toBe(2);
      } else {
        expect(late.ok).toBe(false);
        if (!late.ok) expect(late.error).toBeInstanceOf(ReadingFencedError);
        expect(await opStatus(operationId)).toBe('failed');
        expect(await ledger.availableCount(a)).toBe(3);
        expect(await w.ledger.resultVisibility(operationId)).toBe('hidden');
      }
      expect(ai.calls).toBe(1);
    }
  });

  it('[13][14] restart / new instance: fresh ledger + flow + processor settle the held reading from Firestore alone', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const first = workerInstance(clock, ai);
    const a = owner('s13-a');
    const operationId = await heldOnEmulator(first, ai, a, 's13');
    clock.ms += HALF_HOUR_MS;
    // A brand-new instance (another Cloud Run instance / after a restart).
    const second = workerInstance(clock, ai);
    expect(second.scheduled).toHaveLength(0);
    expect(await second.processor.process(operationId, undefined, 'reconcile')).toBe('noop');
    expect(await second.ledger.inspectByOperation(operationId)).toBeNull();
    expect(await fenceExists(operationId)).toBe(true);
    expect(await opStatus(operationId)).toBe('failed');
    expect(await ledger.availableCount(a)).toBe(3);
    // A third instance sees the settled state and changes nothing.
    const third = workerInstance(clock, ai);
    expect(await third.ledger.reconcileOperation({ ownerUserId: a, operationId })).toEqual({ disposition: 'refunded', changed: false });
    expect(ai.calls).toBe(1);
  });

  it('[F10] consumed-but-not-ready is listed for the owner sweep and settled once on real Firestore', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('s10b-a');
    const operationId = await heldOnEmulator(w, ai, a, 's10b');
    await forceConsumedOnEmulator(operationId);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([operationId]);
    clock.ms += HALF_HOUR_MS;
    const sweep = createOwnerReconcileSweep(w.ledger, { shared: new FirestoreSharedWindowStore(firestore), max: 10, windowMs: 60 * 60 * 1000 });
    const runs = await Promise.all(Array.from({ length: 3 }, () => untilDefinitive(() => sweep.sweep(a))));
    for (const r of runs) expect(r.ok).toBe(true);
    expect(await opStatus(operationId)).toBe('failed');
    expect(await fenceExists(operationId)).toBe(true);
    expect(await eventCount(operationId, 'reconcile_refund')).toBe(1);
    expect(await ledger.availableCount(a)).toBe(3);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
  });

  it('[15] retries exhausted → concurrent owner sweeps (real FirestoreSharedWindowStore): limited, each op refunded once', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('s15-a');
    const ops: string[] = [];
    for (let i = 0; i < 3; i += 1) {
      const operationId = await createStagedPaid(w, a, `s15-${i}`);
      await w.flow.claim(a, operationId); // every task already gave up
      ops.push(operationId);
    }
    const before = await ledger.availableCount(a);
    clock.ms += HALF_HOUR_MS;
    const shared = new FirestoreSharedWindowStore(firestore);
    const hourMs = 60 * 60 * 1000;
    // (a) Concurrent sweeps settle every operation exactly once.
    const wide = createOwnerReconcileSweep(w.ledger, { shared, max: 10, windowMs: hourMs });
    const runs = await Promise.all(Array.from({ length: 4 }, () => untilDefinitive(() => wide.sweep(a))));
    for (const r of runs) expect(r.ok).toBe(true);
    for (const operationId of ops) {
      expect(await fenceExists(operationId)).toBe(true);
      expect(await opStatus(operationId)).toBe('failed');
      expect(await eventCount(operationId, 'reconcile_refund')).toBe(1);
    }
    expect(await ledger.availableCount(a)).toBe(before + 3);
    // (b) The shared limiter admits exactly `max` of concurrent calls (real transactions).
    const b = owner('s15-limit');
    const limited = createOwnerReconcileSweep(w.ledger, { shared, max: 2, windowMs: hourMs });
    const admitted = await Promise.all(Array.from({ length: 5 }, () => untilDefinitive(() => limited.sweep(b))));
    expect(admitted.filter((r) => r.ok && r.value === true)).toHaveLength(2);
    expect(await limited.sweep(b)).toBe(false);
    // Recovery keeps its own budget after the access budget is spent.
    expect(await limited.admitRecover(b)).toBe(true);
    expect(ai.calls).toBe(0);
  });
});

// E-07 Step 3e — F11b writes (deliveredAtMs, markConsumeChecked) on real Firestore.
async function deliverOnEmulator(w: ReturnType<typeof workerInstance>, clock: StepClock, who: string, n: string) {
  clock.ms += 2 * 60 * 1000; // inside the unchanged create-rate guard
  const operationId = await createStagedPaid(w, who, n);
  await w.flow.claim(who, operationId);
  await persistPalm(w.results, who, operationId, clock.ms);
  await w.flow.complete({ ownerUserId: who, operationId, resultId: `palm_${operationId}` });
  return operationId;
}

async function ownerCredits(who: string) {
  return (await firestore.collection('readingCredits').where('ownerUserId', '==', who).get()).docs;
}

/** Corruption fixture on real Firestore: `state: 'consumed'` only — no audit
 * event, no RECOVERIES record, no decision / delivery mark. */
async function forceConsumedOnEmulator(operationId: string) {
  const link = (await firestore.collection('readingCreditByOperation').doc(operationId).get()).data();
  await firestore.collection('readingCredits').doc(String(link?.creditId)).update({ state: 'consumed' });
}

async function stripDeliveredMarks(who: string) {
  for (const doc of await ownerCredits(who)) {
    if (doc.data().deliveredAtMs != null) await doc.ref.update({ deliveredAtMs: FieldValue.delete() });
  }
}

const markedCount = async (who: string) =>
  (await ownerCredits(who)).filter((d) => d.data().state === 'consumed' && typeof d.data().deliveredAtMs === 'number').length;

describe('E-07 Step 3e — F11 delivered marks and the bounded consumed window on the Firestore emulator', () => {
  it('[F11] (a) a real consume with the ready transition writes deliveredAtMs on real Firestore', async () => {
    const clock = new StepClock(Date.now());
    const w = workerInstance(clock, { calls: 0, mode: 'ok' });
    const a = owner('f11a-a');
    const operationId = await deliverOnEmulator(w, clock, a, 'f11a');
    const link = (await firestore.collection('readingCreditByOperation').doc(operationId).get()).data();
    const credit = (await firestore.collection('readingCredits').doc(String(link?.creditId)).get()).data();
    expect(credit).toMatchObject({ state: 'consumed', operationId });
    expect(typeof credit?.deliveredAtMs).toBe('number');
    expect(await opStatus(operationId)).toBe('ready');
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
  });

  it('[F11] (b) >20 consumed ready credits: the old inconsistent consumed credit is listed and settled once on real Firestore', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f11b-a');
    const inconsistent = await heldOnEmulator(w, ai, a, 'f11b-held');
    await forceConsumedOnEmulator(inconsistent);
    for (let i = 0; i < 22; i += 1) await deliverOnEmulator(w, clock, a, `f11b-${i}`);
    expect(await markedCount(a)).toBe(22);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([inconsistent]);
    clock.ms += HALF_HOUR_MS;
    const sweep = createOwnerReconcileSweep(w.ledger, { shared: new FirestoreSharedWindowStore(firestore), max: 10, windowMs: 60 * 60 * 1000 });
    expect(await sweep.sweep(a)).toBe(true);
    expect(await opStatus(inconsistent)).toBe('failed');
    expect(await fenceExists(inconsistent)).toBe(true);
    expect(await eventCount(inconsistent, 'reconcile_refund')).toBe(1);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
  });

  it('[F11] (c) unmarked legacy credits are marked by markConsumeChecked; with the deletion barrier nothing is written', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f11c-a');
    for (let i = 0; i < 3; i += 1) await deliverOnEmulator(w, clock, a, `f11c-${i}`);
    await stripDeliveredMarks(a);
    expect(await markedCount(a)).toBe(0);
    // Barrier first: the listing reads, the marking transaction writes nothing.
    const b = owner('f11c-b');
    for (let i = 0; i < 2; i += 1) await deliverOnEmulator(w, clock, b, `f11c-b-${i}`);
    await stripDeliveredMarks(b);
    await firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(accountDeletionReceiptId(b)).set({
      receiptId: accountDeletionReceiptId(b), status: 'deleting', deletionStartedAt: new Date().toISOString(),
    });
    const before = JSON.stringify((await ownerCredits(b)).map((d) => d.data()).sort((x, y) => String(x.creditId).localeCompare(String(y.creditId))));
    expect(await w.ledger.listOpenPaidOperations(b)).toEqual([]);
    const after = JSON.stringify((await ownerCredits(b)).map((d) => d.data()).sort((x, y) => String(x.creditId).localeCompare(String(y.creditId))));
    expect(after).toBe(before);
    expect(await markedCount(b)).toBe(0);
    // No barrier: the same listing marks every legacy ready credit.
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
    expect(await markedCount(a)).toBe(3);
  });

  it('[F11] (d) two concurrent sweeps over legacy marks + one inconsistent credit: one refund, every mark once, no extra credit', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f11d-a');
    for (let i = 0; i < 6; i += 1) await deliverOnEmulator(w, clock, a, `f11d-${i}`);
    await stripDeliveredMarks(a);
    clock.ms += 2 * 60 * 1000;
    const inconsistent = await heldOnEmulator(w, ai, a, 'f11d-held');
    await forceConsumedOnEmulator(inconsistent);
    const availableBefore = await ledger.availableCount(a);
    clock.ms += HALF_HOUR_MS;
    const sweep = createOwnerReconcileSweep(w.ledger, { shared: new FirestoreSharedWindowStore(firestore), max: 10, windowMs: 60 * 60 * 1000 });
    const runs = await Promise.all([
      untilDefinitive(() => sweep.sweep(a)),
      untilDefinitive(() => sweep.sweep(a)),
    ]);
    for (const r of runs) expect(r.ok).toBe(true);
    expect(await eventCount(inconsistent, 'reconcile_refund')).toBe(1);
    expect(await fenceExists(inconsistent)).toBe(true);
    expect(await ledger.availableCount(a)).toBe(availableBefore + 1);
    expect(await markedCount(a)).toBe(6);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
  });
});

describe('E-07 Step 3f — F12 gone / unparsable operation records on the Firestore emulator', () => {
  it('[F12] (a) operation record gone + undelivered consume: one fence + refund (real query + tx); a delivered one is only marked', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f12a-a');
    const undelivered = await heldOnEmulator(w, ai, a, 'f12a-held');
    await forceConsumedOnEmulator(undelivered);
    await firestore.collection('readingOperations').doc(undelivered).delete();
    const delivered = await deliverOnEmulator(w, clock, a, 'f12a-done');
    await stripDeliveredMarks(a);
    await firestore.collection('readingOperations').doc(delivered).delete();
    const before = await ledger.availableCount(a);
    const events: Array<Record<string, unknown>> = [];
    const runs = await Promise.all([
      untilDefinitive(() => w.ledger.listOpenPaidOperations(a, 20, (f) => { events.push(f); })),
      untilDefinitive(() => w.ledger.listOpenPaidOperations(a, 20, (f) => { events.push(f); })),
    ]);
    for (const r of runs) expect(r.ok).toBe(true);
    expect(await fenceExists(undelivered)).toBe(true);
    expect(await eventCount(undelivered, 'reconcile_refund')).toBe(1);
    expect(await ledger.availableCount(a)).toBe(before + 1);
    expect(events.filter((e) => e.event === 'paid_reconcile_operation_gone')).toEqual([
      { event: 'paid_reconcile_operation_gone', operationId: undelivered },
    ]);
    expect(await fenceExists(delivered)).toBe(false);
    const deliveredCredit = (await ownerCredits(a)).map((d) => d.data()).find((d) => d.operationId === delivered);
    expect(typeof deliveredCredit?.operationGoneAtMs).toBe('number');
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
    expect(await ledger.availableCount(a)).toBe(before + 1);
  });

  it('[F12] (b) an existing but unparsable operation document: no state / pool / money write on real Firestore', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f12b-a');
    const operationId = await heldOnEmulator(w, ai, a, 'f12b-held');
    await forceConsumedOnEmulator(operationId);
    await firestore.collection('readingOperations').doc(operationId).set({ corrupted: true });
    const available = await ledger.availableCount(a);
    const events: Array<Record<string, unknown>> = [];
    expect(await w.ledger.listOpenPaidOperations(a, 20, (f) => { events.push(f); })).toEqual([]);
    const credit = (await ownerCredits(a)).map((d) => d.data()).find((d) => d.operationId === operationId);
    expect(credit).toMatchObject({ state: 'consumed', reconcileSkipReason: 'unparsable' });
    expect(await fenceExists(operationId)).toBe(false);
    expect(await ledger.availableCount(a)).toBe(available);
    expect(events).toEqual([{ event: 'paid_reconcile_inconsistent', operationId }]);
  });
});

describe('E-07 Step 3g — F13 explicit consume decisions are never reversed (Firestore emulator)', () => {
  it('[F13] (a) resolveHeld / settleHeldFromEvidence consume + operation record gone: no refund, RECOVERIES `consumed` kept', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f13a-a');
    const viaResolve = await heldOnEmulator(w, ai, a, 'f13a-resolve');
    await w.ledger.resolveHeld({ ownerUserId: a, operationId: viaResolve, decision: 'consume' });
    const viaEvidence = await heldOnEmulator(w, ai, a, 'f13a-evidence');
    await w.ledger.settleHeldFromEvidence({ ownerUserId: a, operationId: viaEvidence, decision: 'consume' });
    for (const operationId of [viaResolve, viaEvidence]) {
      await firestore.collection('readingOperations').doc(operationId).delete();
    }
    // Remove the decision mark on one credit: the audit event / recovery record still protects it.
    const evidenceCredit = (await ownerCredits(a)).find((d) => d.data().operationId === viaEvidence)!;
    await evidenceCredit.ref.update({ resolvedConsumeAtMs: FieldValue.delete() });
    const available = await ledger.availableCount(a);
    const runs = await Promise.all([
      untilDefinitive(() => w.ledger.listOpenPaidOperations(a)),
      untilDefinitive(() => w.ledger.listOpenPaidOperations(a)),
    ]);
    for (const r of runs) expect(r.ok).toBe(true);
    for (const operationId of [viaResolve, viaEvidence]) {
      expect(await fenceExists(operationId)).toBe(false);
      expect(await eventCount(operationId, 'reconcile_refund')).toBe(0);
    }
    expect((await firestore.collection('readingCreditRecoveries').doc(viaEvidence).get()).data())
      .toMatchObject({ disposition: 'consumed' });
    expect(await ledger.availableCount(a)).toBe(available);
    // Reconciliation of a still-open explicit consume ends the operation, never refunds.
    const c = owner('f13a-c');
    const open = await heldOnEmulator(w, ai, c, 'f13a-open');
    await w.ledger.settleHeldFromEvidence({ ownerUserId: c, operationId: open, decision: 'consume' });
    clock.ms += HALF_HOUR_MS;
    const availableC = await ledger.availableCount(c);
    expect(await w.ledger.reconcileOperation({ ownerUserId: c, operationId: open }))
      .toEqual({ disposition: 'consumed', changed: true, anomaly: 'resolved_consume' });
    expect(await opStatus(open)).toBe('failed');
    expect(await creditState(open)).toBe('consumed');
    expect(await ledger.availableCount(c)).toBe(availableC);
  });
});

describe('E-07 F14 — optional generationTrace is never written as undefined (Firestore emulator)', () => {
  const TRACE = {
    pipelineVersion: 'f14-pipeline', interpretationContractVersion: 'f14-contract',
    promptRulesVersion: 'f14-rules', modelIdentifier: 'f14-model',
  };
  const stageData = async (operationId: string) =>
    (await firestore.collection('readingProviderStages').doc(operationId).get()).data()!;
  const resultData = async (operationId: string) =>
    (await firestore.collection('readingOperationResults').doc(operationId).get()).data()!;
  const palmRecord = (who: string, operationId: string) => ({
    schemaVersion: 1 as const, operationId, ownerUserId: who, readingType: 'palm' as const,
    resultId: `palm_${operationId}`, data: { overall: 'f14 emulator' }, persistedAtMs: Date.now(), notificationSentAtMs: null,
  });

  it('[F14] claimAttempt without trace writes in_flight with no generationTrace field', async () => {
    const a = owner('f14-claim-none');
    const operationId = opId('f14-claim-none');
    const claim = await stages.claimAttempt(operationId, a);
    expect(claim).toMatchObject({ state: 'in_flight', attemptCount: 1, initiate: true });
    const data = await stageData(operationId);
    expect(data.state).toBe('in_flight');
    expect('generationTrace' in data).toBe(false);
  });

  it('[F14] claimAttempt with trace writes generationTrace verbatim', async () => {
    const a = owner('f14-claim-trace');
    const operationId = opId('f14-claim-trace');
    expect(await stages.claimAttempt(operationId, a, TRACE)).toMatchObject({ state: 'in_flight', initiate: true, generationTrace: TRACE });
    expect((await stageData(operationId)).generationTrace).toEqual(TRACE);
  });

  it('[F14] rejected_retryable re-claim: no trace stays absent, stored trace is kept verbatim', async () => {
    const a = owner('f14-retry');
    for (const [n, trace] of [['f14-retry-none', undefined], ['f14-retry-trace', TRACE]] as const) {
      const operationId = opId(n);
      await firestore.collection('readingProviderStages').doc(operationId).set({
        operationId, ownerUserId: a, state: 'rejected_retryable', attemptId: `${operationId}:provider:1`,
        attemptCount: 1, maxAttempts: 3, retryNotBeforeMs: 0, providerErrorCode: 'rate_limited',
        startedAtMs: 1, updatedAtMs: 1, ...(trace ? { generationTrace: trace } : {}),
      });
      const claim = await stages.claimAttempt(operationId, a);
      expect(claim).toMatchObject({ state: 'in_flight', attemptCount: 2, initiate: true });
      const data = await stageData(operationId);
      expect(data.state).toBe('in_flight');
      expect(data.attemptId).toBe(`${operationId}:provider:2`);
      if (trace) expect(data.generationTrace).toEqual(trace);
      else expect('generationTrace' in data).toBe(false);
    }
  });

  it('[F14] persistOnce without trace has no generationTrace field; with trace writes it verbatim', async () => {
    const a = owner('f14-persist');
    const none = opId('f14-persist-none');
    await results.persistOnce({ ...palmRecord(a, none), generationTrace: undefined });
    const noneData = await resultData(none);
    expect(noneData.resultId).toBe(`palm_${none}`);
    expect('generationTrace' in noneData).toBe(false);
    const traced = opId('f14-persist-trace');
    await results.persistOnce({ ...palmRecord(a, traced), generationTrace: TRACE });
    expect((await resultData(traced)).generationTrace).toEqual(TRACE);
    expect((await results.get(traced))?.generationTrace).toEqual(TRACE);
  });
});

describe('E-07 F14b — notification writes on a trace-less result (Firestore emulator)', () => {
  it('[F14b] claimNotificationDispatch + markNotificationSent succeed; no generationTrace field, null kept until sent', async () => {
    const a = owner('f14b-notify');
    const operationId = opId('f14b-notify');
    await results.persistOnce({
      schemaVersion: 1, operationId, ownerUserId: a, readingType: 'palm', resultId: `palm_${operationId}`,
      data: { overall: 'f14b emulator' }, persistedAtMs: Date.now(), notificationSentAtMs: null,
    });
    const read = async () => (await firestore.collection('readingOperationResults').doc(operationId).get()).data()!;
    expect(await results.claimNotificationDispatch(operationId, 1_000)).toBe('claimed');
    const claimed = await read();
    expect('generationTrace' in claimed).toBe(false);
    expect(claimed.notificationSentAtMs).toBeNull();
    expect(claimed.notificationDispatchClaimedAtMs).toBe(1_000);
    expect(await results.markNotificationSent(operationId, 2_000)).toBe(true);
    const sent = await read();
    expect('generationTrace' in sent).toBe(false);
    expect(sent).toMatchObject({ notificationDispatchClaimedAtMs: 1_000, notificationSentAtMs: 2_000 });
    expect(await results.claimNotificationDispatch(operationId, 3_000)).toBe('already_sent');
  });
});

// E-07 F14b EK — explicit-cause versions of scenarios whose setup used to pass for
// the wrong reason (`rejects.toBeTruthy()` was satisfied by the F14 undefined write).
// The original tests are kept unchanged; these only ADD stronger assertions.
describe('E-07 F14b EK — explicit causes and exact credit deltas (Firestore emulator)', () => {
  it('F14b-EK held setup: delivery 1 rejects with the provider failure itself (not a Firestore undefined error), one provider call', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f14b-ek-held');
    const operationId = await createStagedPaid(w, a, 'f14b-ek-held');
    ai.mode = 'throw';
    const failure = await w.processor.process(operationId).then(
      () => { throw new Error('expected_rejection'); },
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(ReadingWorkerFailure);
    expect((failure as ReadingWorkerFailure).message).toBe('transient_provider_failure');
    expect((failure as ReadingWorkerFailure).safeCode).toBe('transient_provider_failure');
    expect((failure as Error).message).not.toMatch(/undefined.*Firestore value/);
    expect(ai.calls).toBe(1);
    const stage = (await firestore.collection('readingProviderStages').doc(operationId).get()).data()!;
    expect(stage.state).toBe('in_flight');
    expect('generationTrace' in stage).toBe(false);
    ai.mode = 'ok';
    expect(await w.processor.process(operationId)).toBe('failed');
    expect(ai.calls).toBe(1);
    expect(await creditState(operationId)).toBe('held_unknown');
  });

  it('F14b-EK F11 (b) >20 consumed ready credits: sweep refunds the inconsistent one exactly once (+1 credit, one event, fence)', async () => {
    const clock = new StepClock(Date.now());
    const ai = { calls: 0, mode: 'ok' as 'ok' | 'throw' };
    const w = workerInstance(clock, ai);
    const a = owner('f14b-ek-f11b');
    const inconsistent = await heldOnEmulator(w, ai, a, 'f14b-ek-f11b-held');
    await forceConsumedOnEmulator(inconsistent);
    for (let i = 0; i < 22; i += 1) await deliverOnEmulator(w, clock, a, `f14b-ek-f11b-${i}`);
    expect(await markedCount(a)).toBe(22);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([inconsistent]);
    const availableBefore = await ledger.availableCount(a);
    clock.ms += HALF_HOUR_MS;
    const sweep = createOwnerReconcileSweep(w.ledger, { shared: new FirestoreSharedWindowStore(firestore), max: 10, windowMs: 60 * 60 * 1000 });
    expect(await sweep.sweep(a)).toBe(true);
    expect(await ledger.availableCount(a)).toBe(availableBefore + 1);
    expect(await eventCount(inconsistent, 'reconcile_refund')).toBe(1);
    expect(await fenceExists(inconsistent)).toBe(true);
    expect(await opStatus(inconsistent)).toBe('failed');
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
    // Second sweep really runs: 2 calls stay inside this sweep's budget
    // (max 10 per 60 min for a fresh per-run owner), so `true` means admitted.
    expect(await sweep.sweep(a)).toBe(true);
    expect(await w.ledger.listOpenPaidOperations(a)).toEqual([]);
    expect(await ledger.availableCount(a)).toBe(availableBefore + 1);
    expect(await eventCount(inconsistent, 'reconcile_refund')).toBe(1);
  });
});
