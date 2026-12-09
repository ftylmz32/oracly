/**
 * E-07 — paid fortune credit lifecycle on the in-memory store.
 * Covers settlement paths that had no direct unit test: foreign owner,
 * deletion barrier, refund after a stored result, consume without a result,
 * and held-credit recovery. The memory store serializes transactions, so
 * concurrency is proven only by emulator/reading-credit-ledger.test.ts.
 */
import { describe, expect, it, vi } from 'vitest';
import { contractFortunePackIds, FORTUNE_PACK_CONTRACT } from '../src/billing/fortune-pack-contract.js';
import { loadFortunePackCatalog } from '../src/billing/fortune-pack-catalog.js';
import { createFortunePackService } from '../src/billing/fortune-pack-service.js';
import type { FortunePackVerifier } from '../src/billing/fortune-pack-store.js';
import {
  ACCOUNT_DELETION_RECEIPTS,
  AccountDeletedError,
  accountDeletionReceiptId,
} from '../src/account/deletion-barrier.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  SCHEMA_VERSION,
  toStoredDocument,
  type ReadingOperationRecord,
} from '../src/reading/operation-model.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { ReadingCreditUnavailableError } from '../src/reading/reading-credit-policy.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import Fastify from 'fastify';
import { COMMERCE_DELETE_BY_OWNER } from '../src/account/owner-commerce-sweep.js';
import { createOwnerReconcileSweep } from '../src/billing/fortune-reconcile-sweep.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingStagedImageService } from '../src/reading/operation-staged-image-service.js';
import { FirestoreProviderStageRepository } from '../src/reading/provider-stage-repository.js';
import {
  PAID_RECONCILE_FLOOR_MS,
  ReadingFencedError,
  resolvePaidReconcileMs,
} from '../src/reading/reading-credit-fence.js';
import { PROCESSING_LEASE_MS } from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { ReadingWorkerFailure } from '../src/reading/reading-worker-telemetry.js';
import { registerReadingWorkerRoutes } from '../src/routes/reading-worker-routes.js';
import { registerFortunePackRecoveryRoute } from '../src/routes/fortune-pack-recovery.js';
import { CloudTasksReadingTaskScheduler } from '../src/reading/reading-task-scheduler.js';
import {
  StaticAppCheckVerifier,
  appCheckHeader,
  authHeader,
  fakeJpeg,
  signHs256,
  testApp,
  testConfig,
} from './helpers.js';

const SECRET = 'e07-paid-lifecycle-jwt-secret';
const NOW = Date.parse('2026-11-30T09:00:00.000Z');
const A = 'sub:e07-owner-a';
const B = 'sub:e07-owner-b';
const op = (n: number) => n.toString(16).padStart(32, '0');
const resultIdOf = (operationId: string) => `coffee_${operationId}`;

function world() {
  const store = new MemoryDocumentStore();
  const ledger = new FirestoreReadingCreditLedger(store, { now: () => new Date(NOW) });
  const buy = (owner: string, key: string, units: 1 | 3 | 10) => ledger.grantPurchasedPack({
    ownerUserId: owner, platform: 'android', productId: `fortune_pack_${units}`, units, storeKey: key,
  });
  const reserve = (owner: string, n: number) => ledger.reserveForCreate({
    ownerUserId: owner, readingType: 'coffee', idempotencyKey: `e07-idem-${owner}-${n}`, proposedOperationId: op(n),
  });
  const seedOperation = (owner: string, operationId: string) => {
    const record: ReadingOperationRecord = {
      schemaVersion: SCHEMA_VERSION, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr',
      status: 'processing', createdAtMs: NOW, readyAtMs: NOW, updatedAtMs: NOW, sourceRequestId: `e07-${operationId}`,
      resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: NOW,
      executionMode: null, coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: null,
    };
    store.docs.set(`readingOperations/${operationId}`, toStoredDocument(record));
  };
  const seedResult = (owner: string, operationId: string) => {
    store.docs.set(`readingOperationResults/${operationId}`, {
      ownerUserId: owner, operationId, readingType: 'coffee', resultId: resultIdOf(operationId),
    });
  };
  const toReady = (operationId: string) => (r: ReadingOperationRecord): ReadingOperationRecord =>
    r.status === 'ready' ? r : { ...r, status: 'ready', resultId: resultIdOf(operationId), failureCode: null };
  const toFailed = (r: ReadingOperationRecord): ReadingOperationRecord =>
    ({ ...r, status: 'failed', failureCode: 'unavailable' });
  const state = async (operationId: string) => (await ledger.inspectByOperation(operationId))?.state ?? null;
  const status = (operationId: string) => store.docs.get(`readingOperations/${operationId}`)?.status;
  const events = (operationId: string, action: string) =>
    [...store.docs.entries()].filter(([p, d]) =>
      p.startsWith('readingCreditEvents/') && d.operationId === operationId && d.action === action).length;
  return { store, ledger, buy, reserve, seedOperation, seedResult, toReady, toFailed, state, status, events };
}

/** Real routes over the in-memory store; the worker is simulated by direct flow calls. */
async function routeWorld(subject: string) {
  const config = testConfig({
    AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true', AI_RATE_LIMIT_MAX: '200', ORACLY_PAID_READING_CREDITS: 'true',
  });
  const w = world();
  const clock = { now: () => new Date(NOW) };
  const operationsRepo = new FirestoreReadingOperationRepository(w.store);
  const operations = new ReadingOperationService(operationsRepo, clock, provisionalWaitPolicy());
  const flow = new ReadingFlow(w.store, clock, operations, null, null, w.ledger);
  const app = await testApp(config, async () => { throw new Error('no provider call'); }, {
    appCheck: new StaticAppCheckVerifier('good-token'), readingClock: clock,
    readingOperationRepository: operationsRepo, readingFlow: flow, fortuneLedger: w.ledger,
  });
  const owner = identityKeyFromSubject(subject);
  const headers = {
    ...authHeader(signHs256(SECRET, { sub: subject })), ...appCheckHeader('good-token'), 'content-type': 'application/json',
  };
  const post = (url: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: 'POST', url, headers, payload });
  const createPaid = async (sourceRequestId: string) => {
    const res = await post('/v1/reading-operations/paid', { readingType: 'palm', sourceRequestId, language: 'tr' });
    expect(res.statusCode).toBe(200);
    return String((res.json() as { data: { operationId: string } }).data.operationId);
  };
  return { ...w, app, flow, operations, owner, post, createPaid };
}

describe('paid fortune credit lifecycle (E-07, in-memory)', () => {
  it('consume needs the matching stored result; then it spends once and refund is refused', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-1', 3);
    const r = await w.reserve(A, 1);
    w.seedOperation(A, r.operationId);
    await expect(w.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, w.toReady(r.operationId), 'consume'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await w.state(r.operationId)).toBe('reserved');
    w.seedResult(A, r.operationId);
    for (let i = 0; i < 3; i += 1) {
      await w.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, w.toReady(r.operationId), 'consume');
    }
    expect(w.events(r.operationId, 'consume')).toBe(1);
    await expect(w.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, w.toFailed, 'refund'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    await w.ledger.refund({ ownerUserId: A, operationId: r.operationId });
    expect(await w.state(r.operationId)).toBe('consumed');
    expect(w.status(r.operationId)).toBe('ready');
    expect(await w.ledger.availableCount(A)).toBe(2);
  });

  it('a failure returns exactly the reserved credit, once', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-2', 3);
    const r = await w.reserve(A, 2);
    w.seedOperation(A, r.operationId);
    for (let i = 0; i < 3; i += 1) {
      await w.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, w.toFailed, 'refund');
    }
    expect(w.events(r.operationId, 'refund')).toBe(1);
    expect(await w.ledger.availableCount(A)).toBe(3);
    expect(w.store.docs.get(`readingCredits/${r.creditId}`)).toMatchObject({ state: 'available', operationId: null });
  });

  it('another owner cannot consume, refund, settle, recover or replay a foreign operation', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-3a', 1);
    await w.buy(B, 'gp:e07-3b', 1);
    const r = await w.reserve(A, 3);
    w.seedOperation(A, r.operationId);
    w.seedResult(A, r.operationId);
    await expect(w.ledger.settleOperation({ ownerUserId: B, operationId: r.operationId }, w.toReady(r.operationId), 'consume'))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    await expect(w.ledger.consume({ ownerUserId: B, operationId: r.operationId }))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    await w.ledger.refund({ ownerUserId: B, operationId: r.operationId });
    await expect(w.ledger.resolveHeld({ ownerUserId: B, operationId: r.operationId, decision: 'refund' }))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: B, operationId: r.operationId, decision: 'refund' }))
      .toEqual({ disposition: 'still_unknown', changed: false });
    await expect(w.ledger.reserveForCreate({
      ownerUserId: B, readingType: 'coffee', idempotencyKey: `e07-idem-${A}-3`, proposedOperationId: op(33),
    })).rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await w.state(r.operationId)).toBe('reserved');
    expect(await w.ledger.availableCount(A)).toBe(0);
    expect(await w.ledger.availableCount(B)).toBe(1);
  });

  it('the deletion barrier refuses consume, refund and hold; nothing changes', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-4', 3);
    const r = await w.reserve(A, 4);
    w.seedOperation(A, r.operationId);
    w.seedResult(A, r.operationId);
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    for (const d of ['consume', 'refund', 'hold'] as const) {
      await expect(w.ledger.settleOperation(
        { ownerUserId: A, operationId: r.operationId }, d === 'consume' ? w.toReady(r.operationId) : w.toFailed, d,
      )).rejects.toBeInstanceOf(AccountDeletedError);
    }
    expect(await w.state(r.operationId)).toBe('reserved');
    expect(w.status(r.operationId)).toBe('processing');
    expect(await w.ledger.availableCount(A)).toBe(2);
  });

  it('held: unknown evidence writes nothing, refund applies once, a later consume cannot flip it', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-5', 3);
    const r = await w.reserve(A, 5);
    w.seedOperation(A, r.operationId);
    await w.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, w.toFailed, 'hold');
    expect(await w.ledger.accountSummary(A)).toEqual({ available: 2, reserved: 0, held: 1 });
    expect(await w.ledger.listHeldOperations(A)).toEqual([{ operationId: r.operationId, readingType: 'coffee' }]);
    expect(await w.ledger.listHeldOperations(B)).toEqual([]);
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId: r.operationId, decision: 'unknown' }))
      .toEqual({ disposition: 'still_unknown', changed: false });
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId: r.operationId, decision: 'refund' }))
      .toEqual({ disposition: 'refunded', changed: true });
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId: r.operationId, decision: 'refund' }))
      .toEqual({ disposition: 'refunded', changed: false });
    expect(await w.ledger.settleHeldFromEvidence({ ownerUserId: A, operationId: r.operationId, decision: 'consume' }))
      .toEqual({ disposition: 'refunded', changed: false });
    expect(await w.ledger.availableCount(A)).toBe(3);
  });

  it('client /fail cannot refund a paid operation the worker is running; the worker settles it', async () => {
    const config = testConfig({
      AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true', AI_RATE_LIMIT_MAX: '200', ORACLY_PAID_READING_CREDITS: 'true',
    });
    const w = world();
    const clock = { now: () => new Date(NOW) };
    const operationsRepo = new FirestoreReadingOperationRepository(w.store);
    const operations = new ReadingOperationService(operationsRepo, clock, provisionalWaitPolicy());
    const flow = new ReadingFlow(w.store, clock, operations, null, null, w.ledger);
    const app = await testApp(config, async () => { throw new Error('no provider call'); }, {
      appCheck: new StaticAppCheckVerifier('good-token'), readingClock: clock,
      readingOperationRepository: operationsRepo, readingFlow: flow, fortuneLedger: w.ledger,
    });
    const subject = 'e07-route-a';
    const owner = identityKeyFromSubject(subject);
    const headers = { ...authHeader(signHs256(SECRET, { sub: subject })), ...appCheckHeader('good-token') };
    await w.buy(owner, 'gp:e07-7', 1);
    const created = await app.inject({
      method: 'POST', url: '/v1/reading-operations/paid',
      headers: { ...headers, 'content-type': 'application/json' },
      payload: { readingType: 'palm', sourceRequestId: 'e07-route-request-1', language: 'tr' },
    });
    expect(created.statusCode).toBe(200);
    const operationId = String((created.json() as { data: { operationId: string } }).data.operationId);
    expect(await w.state(operationId)).toBe('reserved');
    // The worker claimed it and its provider call is in flight.
    const path = `readingOperations/${operationId}`;
    w.store.docs.set(path, { ...w.store.docs.get(path)!, status: 'processing', executionStartedAtMs: NOW });

    const fail = await app.inject({
      method: 'POST', url: `/v1/reading-operations/${operationId}/fail`,
      headers: { ...headers, 'content-type': 'application/json' }, payload: {},
    });
    expect(fail.statusCode).toBe(409);
    const foreign = await app.inject({
      method: 'POST', url: `/v1/reading-operations/${operationId}/fail`,
      headers: { ...authHeader(signHs256(SECRET, { sub: 'e07-route-b' })), ...appCheckHeader('good-token'), 'content-type': 'application/json' },
      payload: {},
    });
    expect(foreign.statusCode).toBe(404);
    expect(await w.state(operationId)).toBe('reserved');
    expect(w.status(operationId)).toBe('processing');
    expect(await w.ledger.availableCount(owner)).toBe(0);

    // The worker persists and completes: one credit is spent, nothing comes back.
    await new ReadingResultRepository(w.store).persistOnce({
      schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'palm', resultId: `palm_${operationId}`,
      data: { text: 'fixture' }, persistedAtMs: NOW, notificationSentAtMs: null,
    });
    await flow.complete({ ownerUserId: owner, operationId, resultId: `palm_${operationId}` });
    expect(await w.state(operationId)).toBe('consumed');
    expect(await w.ledger.availableCount(owner)).toBe(0);
    await app.close();
  });

  it('client /fail still settles a free operation exactly as before', async () => {
    const config = testConfig({ AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true', AI_RATE_LIMIT_MAX: '200' });
    const w = world();
    const clock = { now: () => new Date(NOW) };
    const operationsRepo = new FirestoreReadingOperationRepository(w.store);
    const operations = new ReadingOperationService(operationsRepo, clock, provisionalWaitPolicy());
    const flow = new ReadingFlow(w.store, clock, operations, null, null, w.ledger);
    const app = await testApp(config, async () => { throw new Error('no provider call'); }, {
      appCheck: new StaticAppCheckVerifier('good-token'), readingClock: clock,
      readingOperationRepository: operationsRepo, readingFlow: flow, fortuneLedger: w.ledger,
    });
    const subject = 'e07-route-free';
    const owner = identityKeyFromSubject(subject);
    const record = await operations.create({ ownerUserId: owner, readingType: 'soulmate', sourceRequestId: 'e07-free-1' });
    const path = `readingOperations/${record.operationId}`;
    w.store.docs.set(path, { ...w.store.docs.get(path)!, status: 'processing' });
    const fail = await app.inject({
      method: 'POST', url: `/v1/reading-operations/${record.operationId}/fail`,
      headers: { ...authHeader(signHs256(SECRET, { sub: subject })), ...appCheckHeader('good-token'), 'content-type': 'application/json' },
      payload: {},
    });
    expect(fail.statusCode).toBe(200);
    expect(w.status(record.operationId)).toBe('failed');
    await app.close();
  });

  it('client /claim is refused on a paid operation; nothing changes; the worker path still claims', async () => {
    const r = await routeWorld('e07-claim-a');
    await r.buy(r.owner, 'gp:e07-8', 1);
    const operationId = await r.createPaid('e07-claim-request-1');
    const before = { ...r.store.docs.get(`readingOperations/${operationId}`)! };
    const claim = await r.post(`/v1/reading-operations/${operationId}/claim`);
    expect(claim.statusCode).toBe(409);
    expect(r.store.docs.get(`readingOperations/${operationId}`)).toEqual(before);
    expect(await r.state(operationId)).toBe('reserved');
    expect(await r.ledger.availableCount(r.owner)).toBe(0);
    // Another account gets the unchanged not_found answer.
    const foreign = await r.app.inject({
      method: 'POST', url: `/v1/reading-operations/${operationId}/claim`,
      headers: { ...authHeader(signHs256(SECRET, { sub: 'e07-claim-b' })), ...appCheckHeader('good-token'), 'content-type': 'application/json' },
      payload: {},
    });
    expect(foreign.statusCode).toBe(404);
    // The server worker path (ReadingFlow.claim) is unchanged.
    expect((await r.flow.claim(r.owner, operationId)).execute).toBe(true);
    await r.app.close();
  });

  it('client /claim on a free operation behaves as before', async () => {
    const r = await routeWorld('e07-claim-free');
    const record = await r.operations.create({ ownerUserId: r.owner, readingType: 'soulmate', sourceRequestId: 'e07-free-claim-1' });
    const claim = await r.post(`/v1/reading-operations/${record.operationId}/claim`);
    expect(claim.statusCode).toBe(200);
    await r.app.close();
  });

  it('after the worker refunded a paid reading, a repeated client /fail answers as before', async () => {
    const r = await routeWorld('e07-fail-replay');
    await r.buy(r.owner, 'gp:e07-9', 1);
    const operationId = await r.createPaid('e07-fail-replay-1');
    const path = `readingOperations/${operationId}`;
    r.store.docs.set(path, { ...r.store.docs.get(path)!, status: 'processing' });
    await r.flow.failFinal({ ownerUserId: r.owner, operationId, failureCode: 'unavailable' });
    expect(await r.ledger.availableCount(r.owner)).toBe(1);
    for (let i = 0; i < 2; i += 1) {
      const fail = await r.post(`/v1/reading-operations/${operationId}/fail`);
      expect(fail.statusCode).toBe(200);
      expect((fail.json() as { data: { operation: { status: string } } }).data.operation.status).toBe('failed');
    }
    expect(await r.ledger.availableCount(r.owner)).toBe(1);
    await r.app.close();
  });

  it('deletion barrier: no reservation and no purchased pack; the store purchase is not finished', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-10', 1);
    w.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(A)}`, { status: 'deleting' });
    await expect(w.reserve(A, 10)).rejects.toBeInstanceOf(AccountDeletedError);
    expect(await w.ledger.availableCount(A)).toBe(1);
    expect(await w.ledger.inspectByOperation(op(10))).toBeNull();
    await expect(w.buy(A, 'gp:e07-11', 3)).rejects.toBeInstanceOf(AccountDeletedError);
    expect(await w.ledger.inspectPurchase('gp:e07-11')).toBeNull();
    // Review-access grants are refused too (oracly-security E-07 condition 3).
    await expect(w.ledger.grant({ ownerUserId: A, units: 1, grantKey: 'review-e07', source: 'review_access' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    expect(await w.ledger.availableCount(A)).toBe(1);

    const finish = vi.fn(async () => 'finished' as const);
    const verifier: FortunePackVerifier = {
      async verify(input) {
        return { kind: 'purchased', canonicalId: input.purchaseToken, productId: input.productId,
          storeAppId: 'app.oracly', externalAccountId: 'a'.repeat(64), alreadyFinished: false };
      },
      finish,
    };
    const service = createFortunePackService({ enabled: true, ledger: w.ledger, verifier,
      catalog: loadFortunePackCatalog(contractFortunePackIds(), { listed: true }),
      playPackageName: 'app.oracly', appleBundleId: null });
    const result = await service.fulfill({
      ownerUserId: A, platform: 'android', productId: FORTUNE_PACK_CONTRACT.triple.productId,
      purchaseToken: 'e07-deleted-token', expectedAccountTag: 'a'.repeat(64),
    });
    expect(result).toEqual({ status: 'rejected', reason: 'account_unavailable' });
    expect(finish).not.toHaveBeenCalled();
    expect(await w.ledger.inspectPurchase('android\0e07-deleted-token')).toBeNull();
    expect(await w.ledger.availableCount(A)).toBe(1);
  });

  it('held: resolveHeld consume keeps it spent; a second resolve is refused', async () => {
    const w = world();
    await w.buy(A, 'gp:e07-6', 1);
    const r = await w.reserve(A, 6);
    w.seedOperation(A, r.operationId);
    await w.ledger.settleOperation({ ownerUserId: A, operationId: r.operationId }, w.toFailed, 'hold');
    await w.ledger.resolveHeld({ ownerUserId: A, operationId: r.operationId, decision: 'consume' });
    await expect(w.ledger.resolveHeld({ ownerUserId: A, operationId: r.operationId, decision: 'refund' }))
      .rejects.toBeInstanceOf(ReadingCreditUnavailableError);
    expect(await w.state(r.operationId)).toBe('consumed');
    expect(await w.ledger.availableCount(A)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// E-07 (D-32) — fence, controlled hold and durable reconciliation.
// In-memory transactions are serialized: concurrency is proven by
// emulator/reading-credit-ledger.test.ts; these prove the decision logic.
// ---------------------------------------------------------------------------

class MutableClock {
  constructor(public ms: number) {}
  now(): Date { return new Date(this.ms); }
}

type Scheduled = { operationId: string; atMs: number; trigger: string };

function paidHarness(options: { reconcileAfterMs?: number; queryable?: boolean } = {}) {
  const store = options.queryable ? new QueryableMemoryStore() : new MemoryDocumentStore();
  const clock = new MutableClock(NOW);
  const ledger = new FirestoreReadingCreditLedger(store, clock, { reconcileAfterMs: options.reconcileAfterMs });
  const repository = new FirestoreReadingOperationRepository(store);
  const plain = new ReadingOperationService(repository, clock, provisionalWaitPolicy());
  const paid = new ReadingOperationService(repository, clock, provisionalWaitPolicy(), undefined, ledger);
  const flow = new ReadingFlow(store, clock, plain, null, null, ledger);
  const stagedRepository = new FirestoreReadingStagedImageRepository(store);
  const stagedImages = new ReadingStagedImageService(
    stagedRepository, new MemoryStagedObjectStore(), plain, clock,
    testConfig({ READING_STAGING_BUCKET: 'test-bucket' }),
  );
  const results = new ReadingResultRepository(store);
  const providerStages = new FirestoreProviderStageRepository(store, clock);
  let providerCalls = 0;
  let mode: 'ok' | 'throw' = 'ok';
  const ai = {
    async handle() {
      providerCalls += 1;
      if (mode === 'throw') throw new Error('transient_provider_failure');
      return { overall: 'paid durable result', symbols: [], themes: [] };
    },
  };
  const scheduled: Scheduled[] = [];
  const scheduler = { async schedule(input: Scheduled) { scheduled.push(input); } };
  const makeProcessor = () => {
    // A fresh instance over the same store = a restart / another Cloud Run instance.
    const processor = new ReadingProcessor(
      repository, flow, stagedRepository, stagedImages, results, ai, clock,
      undefined, false, providerStages,
    );
    processor.setPaidReconcileScheduler(scheduler);
    return processor;
  };
  const processor = makeProcessor();
  let seq = 0;
  async function createPaid(owner: string, units: 1 | 3 | 10 = 3) {
    seq += 1;
    if ((await ledger.availableCount(owner)) === 0) {
      await ledger.grantPurchasedPack({
        ownerUserId: owner, platform: 'android', productId: `fortune_pack_${units}`, units, storeKey: `gp:h-${owner}-${seq}`,
      });
    }
    const operation = await paid.create({
      ownerUserId: owner, readingType: 'palm', sourceRequestId: `paid-h-${seq}-00000`,
      idempotencyScope: 'paid', instant: true,
    });
    await flow.remember(operation);
    await stagedImages.stage({
      ownerUserId: owner, operationId: operation.operationId, mimeType: 'image/jpeg',
      imageBase64: fakeJpeg().toString('base64'), handSide: 'right',
    });
    return operation.operationId;
  }
  const credit = async (operationId: string) => (await ledger.inspectByOperation(operationId))?.state ?? null;
  const status = async (operationId: string) => (await repository.getById(operationId))?.status;
  const fenced = (operationId: string) => store.docs.has(`readingCreditFences/${operationId}`);
  const persistLate = (owner: string, operationId: string) => results.persistOnce({
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'palm', resultId: `palm_${operationId}`,
    data: { overall: 'late' }, persistedAtMs: clock.ms, notificationSentAtMs: null,
  });
  const barrier = (owner: string) =>
    store.docs.set([ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId(owner)].join('/'), { status: 'deleting' });
  const snapshot = () => JSON.stringify([...store.docs.entries()]);
  /** Unknown provider outcome: a delivery dies mid-call, the next finds in_flight. */
  async function makeHeld(owner: string) {
    const operationId = await createPaid(owner);
    mode = 'throw';
    await expect(processor.process(operationId)).rejects.toBeTruthy();
    mode = 'ok';
    expect(await processor.process(operationId)).toBe('failed');
    return operationId;
  }
  return {
    store, clock, ledger, flow, repository, results, providerStages, processor, makeProcessor, scheduled,
    createPaid, credit, status, fenced, persistLate, makeHeld, barrier, snapshot,
    providerCalls: () => providerCalls,
    setMode: (value: 'ok' | 'throw') => { mode = value; },
  };
}

/** One complete paid delivery inside the unchanged create-rate guard. */
async function deliverOne(h: ReturnType<typeof paidHarness>, owner: string): Promise<string> {
  h.clock.ms += 2 * 60 * 1000;
  const operationId = await h.createPaid(owner);
  await h.flow.claim(owner, operationId);
  await h.persistLate(owner, operationId);
  await h.flow.complete({ ownerUserId: owner, operationId, resultId: `palm_${operationId}` });
  return operationId;
}

/** Removes F11 delivered marks, as on credits written before the mark existed. */
function stripMarks(h: ReturnType<typeof paidHarness>): void {
  for (const [path, data] of h.store.docs) {
    if (path.startsWith('readingCredits/') && 'deliveredAtMs' in data) {
      const { deliveredAtMs: _d, ...legacy } = data;
      void _d;
      h.store.docs.set(path, legacy);
    }
  }
}

/** The credit document bound to an operation (by its pointer or its operationId). */
function creditOf(h: ReturnType<typeof paidHarness>, operationId: string): Record<string, unknown> {
  return [...h.store.docs.entries()]
    .find(([path, d]) => path.startsWith('readingCredits/') && d.operationId === operationId)?.[1] ?? {};
}

/** Corruption fixture: a consumed credit with no decision mark and no consume event. */
function forceConsumed(h: ReturnType<typeof paidHarness>, operationId: string): void {
  const link = h.store.docs.get(`readingCreditByOperation/${operationId}`)!;
  const path = `readingCredits/${String(link.creditId)}`;
  h.store.docs.set(path, { ...h.store.docs.get(path)!, state: 'consumed' });
}

const markCount = (h: ReturnType<typeof paidHarness>) =>
  [...h.store.docs.values()].filter((d) => d.state === 'consumed' && typeof d.deliveredAtMs === 'number').length;

/** Memory store with the equality query production Firestore offers (F3 trail). */
class QueryableMemoryStore extends MemoryDocumentStore {
  /** F13 (e): make the equality query fail like a Firestore outage. */
  failQueries = false;
  override collection(name: string) {
    const base = super.collection(name);
    return {
      ...base,
      where: (field: string, _op: '==', value: unknown) => ({
        get: async () => {
          if (this.failQueries) throw new Error('query_unavailable');
          return this.queryDocs(name, field, value);
        },
      }),
    };
  }

  private queryDocs(name: string, field: string, value: unknown) {
    return {
      docs: [...this.docs.entries()]
        .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
        .map(([, data]) => ({ data: () => ({ ...data }) })),
    };
  }
}

const P = identityKeyFromSubject('e07-d32-owner');
const Q = identityKeyFromSubject('e07-d32-other');
const HALF_HOUR = 30 * 60 * 1000;

describe('E-07 D-32 fence, hold and reconciliation (in-memory)', () => {
  it('[4][12] a refund writes the fence in the same transaction; a late worker can start, persist or consume nothing', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    await h.flow.claim(P, operationId);
    await h.flow.failFinal({ ownerUserId: P, operationId, failureCode: 'unavailable' });
    expect(h.fenced(operationId)).toBe(true);
    expect(h.store.docs.get(`readingCreditFences/${operationId}`)).toMatchObject({ ownerUserId: P, operationId, reason: 'refund' });
    await expect(h.providerStages.claimAttempt(operationId, P)).rejects.toBeInstanceOf(ReadingFencedError);
    await expect(h.persistLate(P, operationId)).rejects.toBeInstanceOf(ReadingFencedError);
    expect(await h.results.get(operationId)).toBeNull();
    await expect(h.flow.complete({ ownerUserId: P, operationId, resultId: `palm_${operationId}` }))
      .rejects.toBeInstanceOf(ReadingFencedError);
    expect(await h.status(operationId)).toBe('failed');
    expect(await h.ledger.availableCount(P)).toBe(3);
    expect(await h.processor.process(operationId)).toBe('noop');
    expect(h.providerCalls()).toBe(0);
  });

  it('[10][B1] unknown provider outcome: credit held, operation processing, no refund, no second provider call', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    expect(h.providerCalls()).toBe(1);
    expect(await h.credit(operationId)).toBe('held_unknown');
    expect(await h.status(operationId)).toBe('processing');
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(2);
    expect(await h.flow.usesPaidCredit(P, operationId)).toBe(true);
    h.clock.ms += PROCESSING_LEASE_MS + 1;
    expect(await h.processor.process(operationId)).toBe('noop');
    expect(h.providerCalls()).toBe(1);
    await h.flow.failFinal({ ownerUserId: P, operationId, failureCode: 'unavailable', creditOutcome: 'unknown' });
    expect(await h.credit(operationId)).toBe('held_unknown');
    expect(await h.ledger.availableCount(P)).toBe(2);
  });

  it('[11] a late real success while held is consumed once and delivered', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    await h.persistLate(P, operationId);
    await h.flow.complete({ ownerUserId: P, operationId, resultId: `palm_${operationId}` });
    await h.flow.complete({ ownerUserId: P, operationId, resultId: `palm_${operationId}` });
    expect(await h.credit(operationId)).toBe('consumed');
    expect(await h.status(operationId)).toBe('ready');
    expect(await h.ledger.resultVisibility(operationId)).toBe('visible');
    expect(await h.ledger.availableCount(P)).toBe(2);
    expect([...h.store.docs.values()].filter((d) => d.operationId === operationId && d.action === 'consume')).toHaveLength(1);
  });

  it('[11] reconciliation consumes a held operation whose result was stored but not completed', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    await h.persistLate(P, operationId);
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'consumed', changed: true });
    expect(await h.status(operationId)).toBe('ready');
    expect(await h.ledger.resultVisibility(operationId)).toBe('visible');
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'consumed', changed: false });
  });

  it('[12][S2] held and due without a result: fence + refund once; below the threshold nothing is written', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    const before = h.snapshot();
    const early = await h.flow.reconcilePaid(P, operationId);
    expect(early?.disposition).toBe('not_due');
    expect(early?.dueAtMs).toBe(h.clock.ms + HALF_HOUR);
    expect(h.snapshot()).toBe(before);
    h.clock.ms += HALF_HOUR;
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'refunded', changed: true });
    expect(h.fenced(operationId)).toBe(true);
    expect(await h.status(operationId)).toBe('failed');
    expect(await h.ledger.availableCount(P)).toBe(3);
    await expect(h.persistLate(P, operationId)).rejects.toBeInstanceOf(ReadingFencedError);
    expect(await h.ledger.resultVisibility(operationId)).toBe('hidden');
  });

  it('[7][15] a stuck reservation (all retries exhausted) is refunded with a fence once due', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    await h.flow.claim(P, operationId);
    h.clock.ms += 29 * 60 * 1000;
    expect((await h.flow.reconcilePaid(P, operationId))?.disposition).toBe('not_due');
    h.clock.ms += 60 * 1000;
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'refunded', changed: true });
    expect(await h.ledger.availableCount(P)).toBe(3);
    expect(h.fenced(operationId)).toBe(true);
    expect(await h.ledger.accountSummary(P)).toEqual({ available: 3, reserved: 0, held: 0 });
  });

  it('[9] repeated reconciliation is idempotent and never mints a credit', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    h.clock.ms += HALF_HOUR;
    const outcomes = [];
    for (let i = 0; i < 4; i += 1) outcomes.push(await h.flow.reconcilePaid(P, operationId));
    expect(outcomes.filter((o) => o?.changed)).toHaveLength(1);
    expect(outcomes.slice(1).every((o) => o?.disposition === 'refunded' && !o.changed)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(3);
  });

  it('[13][14][B3] reconcile task: not due → re-planned; a fresh instance settles it without a provider call', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    const due = { operationId, atMs: h.clock.ms + HALF_HOUR, trigger: 'reconcile' };
    // F9: the hold itself planned the task at heldAtMs + threshold.
    expect(h.scheduled).toEqual([due]);
    expect(await h.processor.process(operationId, undefined, 'reconcile')).toBe('noop');
    // Not due yet: re-planned for the same server-time due moment (same task name).
    expect(h.scheduled).toEqual([due, due]);
    h.clock.ms += HALF_HOUR;
    const restarted = h.makeProcessor();
    expect(await restarted.process(operationId, undefined, 'reconcile')).toBe('noop');
    expect(await h.credit(operationId)).toBeNull();
    expect(h.fenced(operationId)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(3);
    expect(h.providerCalls()).toBe(1);
    expect(h.scheduled).toHaveLength(2);
  });

  it('[5] old lease and new attempt: the new delivery never calls the provider; the old one delivers once', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    expect((await h.flow.claim(P, operationId)).execute).toBe(true);
    expect((await h.providerStages.claimAttempt(operationId, P)).initiate).toBe(true);
    h.clock.ms += PROCESSING_LEASE_MS + 1;
    expect(await h.processor.process(operationId)).toBe('failed');
    expect(h.providerCalls()).toBe(0);
    expect(await h.credit(operationId)).toBe('held_unknown');
    await h.persistLate(P, operationId);
    await h.flow.complete({ ownerUserId: P, operationId, resultId: `palm_${operationId}` });
    expect(await h.credit(operationId)).toBe('consumed');
    expect(await h.status(operationId)).toBe('ready');
  });

  it('[3][6] a stored result is never refunded: reconciliation consumes instead', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    await h.flow.claim(P, operationId);
    await h.persistLate(P, operationId);
    h.clock.ms += HALF_HOUR;
    await expect(h.flow.failFinal({ ownerUserId: P, operationId, failureCode: 'unavailable' })).rejects.toBeTruthy();
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'consumed', changed: true });
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(2);
  });

  it('[18][S2] another owner cannot reconcile; a deleted account is never written', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    h.clock.ms += HALF_HOUR;
    const before = h.snapshot();
    expect(await h.ledger.reconcileOperation({ ownerUserId: Q, operationId })).toEqual({ disposition: 'not_found', changed: false });
    expect(h.snapshot()).toBe(before);
    h.barrier(P);
    const withBarrier = h.snapshot();
    expect(await h.ledger.reconcileOperation({ ownerUserId: P, operationId })).toEqual({ disposition: 'deleted', changed: false });
    expect(h.snapshot()).toBe(withBarrier);
  });

  it('[17] account deletion vs worker result: the barrier refuses the late result and reconciliation', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    h.barrier(P);
    await expect(h.persistLate(P, operationId)).rejects.toBeInstanceOf(AccountDeletedError);
    h.clock.ms += HALF_HOUR;
    expect((await h.flow.reconcilePaid(P, operationId))?.disposition).toBe('deleted');
    expect(h.fenced(operationId)).toBe(false);
  });

  it('[S3] the threshold has a floor; zero or negative configuration cannot shorten it', () => {
    expect(PAID_RECONCILE_FLOOR_MS).toBe((12 + 3 + 2) * 60 * 1000);
    expect(resolvePaidReconcileMs(0)).toBe(PAID_RECONCILE_FLOOR_MS);
    expect(resolvePaidReconcileMs(-1)).toBe(PAID_RECONCILE_FLOOR_MS);
    expect(resolvePaidReconcileMs(undefined)).toBe(30 * 60 * 1000);
    expect(new FirestoreReadingCreditLedger(new MemoryDocumentStore(), { now: () => new Date() }, { reconcileAfterMs: 0 })
      .reconcileAfterMs).toBe(PAID_RECONCILE_FLOOR_MS);
    expect(PROCESSING_LEASE_MS).toBe(12 * 60 * 1000);
  });

  it('[S3] the floor holds in behavior: with 0 configured, 16 minutes is still not due', async () => {
    const h = paidHarness({ reconcileAfterMs: 0 });
    const operationId = await h.makeHeld(P);
    h.clock.ms += 16 * 60 * 1000;
    expect((await h.flow.reconcilePaid(P, operationId))?.disposition).toBe('not_due');
    h.clock.ms += 60 * 1000;
    expect((await h.flow.reconcilePaid(P, operationId))?.disposition).toBe('refunded');
  });

  it('[S3] reconciliation code imports no provider module', async () => {
    const { readFile } = await import('node:fs/promises');
    for (const file of ['src/reading/reading-credit-ledger.ts', 'src/billing/fortune-reconcile-sweep.ts', 'src/reading/reading-credit-fence.ts']) {
      const source = await readFile(new URL(`../${file}`, import.meta.url), 'utf8');
      const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1] ?? '');
      expect(imports.length).toBeGreaterThan(0);
      expect(imports.some((spec) => spec.includes('/ai/') || spec.startsWith('../ai'))).toBe(false);
    }
  });

  it('[S1] result visibility: hidden while open, held or fenced; visible only when ready + consumed', async () => {
    const h = paidHarness();
    const open = await h.createPaid(P);
    await h.flow.claim(P, open);
    await h.persistLate(P, open);
    expect(await h.ledger.resultVisibility(open)).toBe('hidden');
    await h.flow.complete({ ownerUserId: P, operationId: open, resultId: `palm_${open}` });
    expect(await h.ledger.resultVisibility(open)).toBe('visible');
    const held = await h.makeHeld(P);
    expect(await h.ledger.resultVisibility(held)).toBe('hidden');
    h.clock.ms += HALF_HOUR;
    await h.flow.reconcilePaid(P, held);
    expect(await h.ledger.resultVisibility(held)).toBe('hidden');
    const free = await new ReadingOperationService(h.repository, h.clock, provisionalWaitPolicy())
      .create({ ownerUserId: P, readingType: 'soulmate', sourceRequestId: 'e07-free-visibility-1' });
    expect(await h.ledger.resultVisibility(free.operationId)).toBe('free');
  });

  it('[S1] GET /result: paid hidden → 404, paid consumed → 200, free → 200 unchanged', async () => {
    const h = paidHarness();
    const config = testConfig({ AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true' });
    const app = Fastify();
    await registerReadingWorkerRoutes(app, config, {
      appCheck: new StaticAppCheckVerifier('good-token'),
      results: h.results,
      paidResultVisibility: (operationId) => h.ledger.resultVisibility(operationId),
    });
    const subject = 'e07-result-route';
    const owner = identityKeyFromSubject(subject);
    const get = (operationId: string) => app.inject({
      method: 'GET', url: `/v1/reading-operations/${operationId}/result`,
      headers: { ...authHeader(signHs256(SECRET, { sub: subject })), ...appCheckHeader('good-token') },
    });
    const paidOp = await h.createPaid(owner);
    await h.flow.claim(owner, paidOp);
    await h.persistLate(owner, paidOp);
    expect((await get(paidOp)).statusCode).toBe(404);
    await h.flow.complete({ ownerUserId: owner, operationId: paidOp, resultId: `palm_${paidOp}` });
    expect((await get(paidOp)).statusCode).toBe(200);
    const freeOp = op(77);
    await h.results.persistOnce({
      schemaVersion: 1, operationId: freeOp, ownerUserId: owner, readingType: 'soulmate', resultId: `soulmate_${freeOp}`,
      data: { overall: 'free' }, persistedAtMs: NOW, notificationSentAtMs: null,
    });
    expect((await get(freeOp)).statusCode).toBe(200);
    await app.close();
  });

  it('[19][23][S4] free and Soulmate paths never write a fence or plan a reconcile task', async () => {
    const h = paidHarness();
    const free = await new ReadingOperationService(h.repository, h.clock, provisionalWaitPolicy())
      .create({ ownerUserId: P, readingType: 'soulmate', sourceRequestId: 'e07-free-fence-1' });
    const path = `readingOperations/${free.operationId}`;
    h.store.docs.set(path, { ...h.store.docs.get(path)!, status: 'processing' });
    expect((await h.providerStages.claimAttempt(free.operationId, P)).initiate).toBe(true);
    await h.flow.failFinal({ ownerUserId: P, operationId: free.operationId, failureCode: 'unavailable', creditOutcome: 'unknown' });
    expect(await h.status(free.operationId)).toBe('failed');
    expect([...h.store.docs.keys()].some((k) => k.startsWith('readingCreditFences/'))).toBe(false);
    expect(await h.flow.reconcilePaid(P, free.operationId)).toEqual({ disposition: 'not_paid', changed: false });
    expect(h.scheduled).toHaveLength(0);
    expect(COMMERCE_DELETE_BY_OWNER).toContainEqual({ collection: 'readingCreditFences', field: 'ownerUserId' });
  });

  it('[15][S2] owner sweep settles only this owner, is rate limited, and writes nothing below the threshold', async () => {
    const h = paidHarness();
    const mine = await h.makeHeld(P);
    const theirs = await h.makeHeld(Q);
    const sweep = createOwnerReconcileSweep(h.ledger, { max: 2, windowMs: 60_000, nowMs: () => h.clock.ms });
    const before = h.snapshot();
    expect(await sweep.sweep(P)).toBe(true);
    expect(h.snapshot()).toBe(before);
    h.clock.ms += HALF_HOUR;
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.credit(mine)).toBeNull();
    expect(h.fenced(mine)).toBe(true);
    expect(await h.credit(theirs)).toBe('held_unknown');
    // Window of 2 per minute: the next call in this minute is still allowed, then limited.
    expect(await sweep.sweep(P)).toBe(true);
    expect(await sweep.sweep(P)).toBe(false);
    // F4: recovery has its own budget — an access burst never blocks it.
    expect(await sweep.admitRecover(P)).toBe(true);
    expect(await sweep.admitRecover(P)).toBe(true);
    expect(await sweep.admitRecover(P)).toBe(false);
    expect(await sweep.sweep(Q)).toBe(true);
  });

  it('[7][13][B3] wiring: paid create plans one reconcile task; access/recover settle a stuck reading', async () => {
    const config = testConfig({
      AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true', AI_RATE_LIMIT_MAX: '200', ORACLY_PAID_READING_CREDITS: 'true',
    });
    const store = new MemoryDocumentStore();
    const clock = new MutableClock(NOW);
    const ledger = new FirestoreReadingCreditLedger(store, clock);
    const repository = new FirestoreReadingOperationRepository(store);
    const flow = new ReadingFlow(store, clock, new ReadingOperationService(repository, clock, provisionalWaitPolicy()), null, null, ledger);
    const scheduled: Scheduled[] = [];
    const app = await testApp(config, async () => { throw new Error('no provider call'); }, {
      appCheck: new StaticAppCheckVerifier('good-token'), readingClock: clock, readingOperationRepository: repository,
      readingFlow: flow, fortuneLedger: ledger,
      readingTaskScheduler: { async schedule(input) { scheduled.push(input); } },
    });
    const subject = 'e07-wiring';
    const owner = identityKeyFromSubject(subject);
    const headers = { ...authHeader(signHs256(SECRET, { sub: subject })), ...appCheckHeader('good-token'), 'content-type': 'application/json' };
    await ledger.grantPurchasedPack({ ownerUserId: owner, platform: 'android', productId: 'p', units: 3, storeKey: 'gp:e07-wiring' });
    const created = await app.inject({ method: 'POST', url: '/v1/reading-operations/paid', headers,
      payload: { readingType: 'palm', sourceRequestId: 'e07-wiring-request-1', language: 'tr' } });
    expect(created.statusCode).toBe(200);
    const operationId = String((created.json() as { data: { operationId: string } }).data.operationId);
    expect(scheduled.filter((s) => s.trigger === 'reconcile')).toEqual([{ operationId, atMs: NOW + HALF_HOUR, trigger: 'reconcile' }]);
    const recover = () => app.inject({ method: 'POST', url: '/v1/billing/fortune-packs/recover', headers, payload: { operationId } });
    expect((await recover()).json()).toMatchObject({ data: { disposition: 'still_unknown' } });
    expect(await ledger.availableCount(owner)).toBe(2);
    clock.ms += HALF_HOUR;
    const access = await app.inject({ method: 'GET', url: '/v1/billing/fortune-packs/access', headers });
    expect(access.json()).toMatchObject({ available: 3, reserved: 0, held: 0 });
    expect(store.docs.has(`readingCreditFences/${operationId}`)).toBe(true);
    expect((await recover()).json()).toMatchObject({ data: { disposition: 'refunded' } });
    expect(await ledger.availableCount(owner)).toBe(3);
    await app.close();
  });

  it('[F1] a mismatched stored result is not a delivery: logged, never shown, fenced and refunded once due', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    h.store.docs.set(`readingOperationResults/${operationId}`, {
      schemaVersion: 1, operationId, ownerUserId: Q, readingType: 'palm', resultId: `palm_${operationId}`,
      data: { overall: 'foreign' }, persistedAtMs: NOW, notificationSentAtMs: null,
    });
    const events: Array<Record<string, unknown>> = [];
    const log = { info() {}, error(fields: Record<string, unknown>) { events.push(fields); } };
    expect(await h.processor.process(operationId, log, 'reconcile')).toBe('noop');
    expect(await h.credit(operationId)).toBe('held_unknown');
    expect(events).toContainEqual({ event: 'paid_reconcile_mismatched_result', operationId });
    expect(events).toContainEqual({ event: 'paid_reconcile_still_unknown', operationId });
    expect(events.every((e) => Object.keys(e).every((k) => k === 'event' || k === 'operationId'))).toBe(true);
    h.clock.ms += HALF_HOUR;
    const outcome = await h.flow.reconcilePaid(P, operationId);
    expect(outcome).toEqual({ disposition: 'refunded', changed: true, anomaly: 'mismatched_result' });
    expect(h.fenced(operationId)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(3);
    expect(await h.ledger.resultVisibility(operationId)).toBe('hidden');
  });

  it('[F2] after the deletion barrier no credit or fence is written by refund, abandon, resolveHeld or evidence recovery', async () => {
    const h = paidHarness();
    const reserved = await h.createPaid(P);
    const held = await h.makeHeld(P);
    h.barrier(P);
    const before = h.snapshot();
    await expect(h.ledger.refund({ ownerUserId: P, operationId: reserved })).rejects.toBeInstanceOf(AccountDeletedError);
    await expect(h.ledger.releaseReservation({ ownerUserId: P, operationId: reserved, idempotencyKey: 'x' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(h.ledger.resolveHeld({ ownerUserId: P, operationId: held, decision: 'refund' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    await expect(h.ledger.settleHeldFromEvidence({ ownerUserId: P, operationId: held, decision: 'refund' }))
      .rejects.toBeInstanceOf(AccountDeletedError);
    expect(h.snapshot()).toBe(before);
    expect(h.fenced(reserved) || h.fenced(held)).toBe(false);
  });

  it('[F3] a pre-fence refunded paid operation is hidden, never "free"; free and Soulmate stay free', async () => {
    const store = new QueryableMemoryStore();
    const clock = new MutableClock(NOW);
    const ledger = new FirestoreReadingCreditLedger(store, clock);
    const repository = new FirestoreReadingOperationRepository(store);
    const paid = new ReadingOperationService(repository, clock, provisionalWaitPolicy(), undefined, ledger);
    await ledger.grantPurchasedPack({ ownerUserId: P, platform: 'android', productId: 'p', units: 1, storeKey: 'gp:f3' });
    const legacy = await paid.create({ ownerUserId: P, readingType: 'palm', sourceRequestId: 'f3-legacy-0000', idempotencyScope: 'paid', instant: true });
    await ledger.refund({ ownerUserId: P, operationId: legacy.operationId });
    store.docs.delete(`readingCreditFences/${legacy.operationId}`); // as written before E-07
    expect(await ledger.inspectByOperation(legacy.operationId)).toBeNull();
    expect(await ledger.resultVisibility(legacy.operationId)).toBe('hidden');
    // Recovery-record trail alone also hides it.
    const events = [...store.docs.keys()].filter((k) => k.startsWith('readingCreditEvents/'));
    for (const key of events) store.docs.delete(key);
    expect(await ledger.resultVisibility(legacy.operationId)).toBe('free');
    store.docs.set(`readingCreditRecoveries/${legacy.operationId}`, { ownerUserId: P, operationId: legacy.operationId, disposition: 'refunded' });
    expect(await ledger.resultVisibility(legacy.operationId)).toBe('hidden');
    const free = await new ReadingOperationService(repository, clock, provisionalWaitPolicy())
      .create({ ownerUserId: P, readingType: 'soulmate', sourceRequestId: 'f3-free-00000' });
    expect(await ledger.resultVisibility(free.operationId)).toBe('free');
  });

  it('[F4] recovery is rate limited before any read; the in-memory limiter is bounded', async () => {
    const h = paidHarness();
    const config = testConfig({ AI_JWT_SECRET: SECRET, ORACLY_PAID_READING_CREDITS: 'true' });
    const app = Fastify();
    let reads = 0;
    await registerFortunePackRecoveryRoute(app, config, {
      ledger: h.ledger,
      operations: { ...h.repository, getById: async () => { reads += 1; return null; } } as never,
      results: { get: async () => { reads += 1; return null; } } as never,
      reconcile: createOwnerReconcileSweep(h.ledger, { max: 0 }),
    });
    const res = await app.inject({
      method: 'POST', url: '/v1/billing/fortune-packs/recover',
      headers: { ...authHeader(signHs256(SECRET, { sub: 'f4-owner' })), 'content-type': 'application/json' },
      payload: { operationId: op(4) },
    });
    expect(res.json()).toMatchObject({ data: { disposition: 'unavailable' } });
    expect(reads).toBe(0);
    await app.close();
    const bounded = createOwnerReconcileSweep(h.ledger, { maxKeys: 5, nowMs: () => h.clock.ms });
    for (let i = 0; i < 50; i += 1) await bounded.admitRecover(`owner-${i}`);
    expect(bounded.trackedKeys()).toBeLessThanOrEqual(5);
  });

  it('[F6] Cloud Tasks reconcile task: name, body intent and main target (never pinned)', async () => {
    const request = vi.fn().mockResolvedValue({});
    const pinned = testConfig({
      FIREBASE_PROJECT_ID: 'oracly-test', READING_TASK_QUEUE: 'reading-operations', READING_TASK_LOCATION: 'europe-west1',
      READING_TASK_TARGET_URL: 'https://stable.example/internal/reading-tasks/process',
      READING_TASK_AUDIENCE: 'https://stable.example',
      READING_TASK_PINNED_TARGET_URL: 'https://rc.example/internal/reading-tasks/process',
      READING_TASK_PINNED_AUDIENCE: 'https://rc.example',
      READING_TASK_SERVICE_ACCOUNT: 'runtime@oracly-test.iam.gserviceaccount.com',
    });
    const scheduler = new CloudTasksReadingTaskScheduler(pinned, { request }, async () => false);
    const operationId = op(6);
    await scheduler.schedule({ operationId, atMs: 1_789_121_026_559, trigger: 'reconcile', route: 'coffee-v3' });
    const task = request.mock.calls[0]![0].data.task;
    expect(task.name.endsWith(`/tasks/reading-${operationId}-reconcile-1789121026559`)).toBe(true);
    expect(task.scheduleTime).toBe(new Date(1_789_121_026_559).toISOString());
    expect(task.httpRequest.url).toBe('https://stable.example/internal/reading-tasks/process');
    expect(task.httpRequest.oidcToken.audience).toBe('https://stable.example');
    expect(JSON.parse(Buffer.from(task.httpRequest.body, 'base64').toString())).toEqual({ operationId, intent: 'reconcile' });
    // Other triggers keep the unchanged body.
    await scheduler.schedule({ operationId, atMs: 1, trigger: 'ready' });
    expect(JSON.parse(Buffer.from(request.mock.calls[1]![0].data.task.httpRequest.body, 'base64').toString())).toEqual({ operationId });
  });

  it('[F6] worker route: verified task only; bad intent → 400; reconcile settles from records, no provider call', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    h.clock.ms += HALF_HOUR;
    const config = testConfig({});
    const deny = Fastify();
    await registerReadingWorkerRoutes(deny, config, { processor: h.processor, verifyTask: async () => false });
    expect((await deny.inject({ method: 'POST', url: '/internal/reading-tasks/process', payload: { operationId, intent: 'reconcile' } })).statusCode).toBe(401);
    await deny.close();
    const app = Fastify();
    await registerReadingWorkerRoutes(app, config, { processor: h.processor, verifyTask: async () => true });
    const post = (payload: Record<string, unknown>) => app.inject({ method: 'POST', url: '/internal/reading-tasks/process', payload });
    expect((await post({ operationId, intent: 'refund' })).statusCode).toBe(400);
    expect(await h.credit(operationId)).toBe('held_unknown');
    const res = await post({ operationId, intent: 'reconcile', ownerUserId: Q, atMs: 0 });
    expect(res.statusCode).toBe(200);
    expect(await h.credit(operationId)).toBeNull();
    expect(h.fenced(operationId)).toBe(true);
    expect(h.providerCalls()).toBe(1);
    await app.close();
  });

  it('[F7] markCompleted refuses a fenced operation; an unfenced (Soulmate / free) one is unchanged', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    await h.flow.claim(P, operationId);
    await h.flow.failFinal({ ownerUserId: P, operationId, failureCode: 'unavailable' });
    await expect(h.providerStages.markCompleted(operationId, P, { overall: 'late' })).rejects.toBeInstanceOf(ReadingFencedError);
    expect((await h.providerStages.get(operationId))?.state).toBe('not_started'); // nothing written
    const free = op(70);
    await h.providerStages.markCompleted(free, P, { overall: 'free' });
    expect((await h.providerStages.get(free))?.state).toBe('provider_completed');
  });

  it('[F8] consumed + processing is inconsistent: 2xx terminal, reconcile planned now, then settled without loss', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    forceConsumed(h, operationId);
    expect(await h.status(operationId)).toBe('processing');
    const events: Array<Record<string, unknown>> = [];
    const log = { info() {}, error(fields: Record<string, unknown>) { events.push(fields); } };
    h.scheduled.length = 0;
    expect(await h.processor.process(operationId, log)).toBe('failed');
    expect(events).toContainEqual({ event: 'paid_reconcile_inconsistent', operationId });
    expect(h.scheduled).toEqual([{ operationId, atMs: h.clock.ms, trigger: 'reconcile' }]);
    expect(h.providerCalls()).toBe(1);
    h.clock.ms += HALF_HOUR;
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'refunded', changed: true, anomaly: 'inconsistent' });
    expect(await h.status(operationId)).toBe('failed');
    expect(h.fenced(operationId)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(3); // no loss: nothing was delivered
  });

  it('[F8] consumed + processing with a matching result is delivered, not charged again', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    await h.ledger.resolveHeld({ ownerUserId: P, operationId, decision: 'consume' });
    await h.persistLate(P, operationId);
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'consumed', changed: true, anomaly: 'inconsistent' });
    expect(await h.status(operationId)).toBe('ready');
    expect(await h.ledger.resultVisibility(operationId)).toBe('visible');
    expect(await h.ledger.availableCount(P)).toBe(2);
    expect([...h.store.docs.values()].filter((d) => d.operationId === operationId &&
      (d.action === 'consume' || d.action === 'reconcile_consume' || d.action === 'resolve_consume'))).toHaveLength(1);
  });

  it('[F9] the hold plans a reconcile task at heldAtMs + threshold; a required schedule failure is retryable (FIX 24)', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    expect(h.scheduled).toEqual([{ operationId, atMs: h.clock.ms + HALF_HOUR, trigger: 'reconcile' }]);
    const events: Array<Record<string, unknown>> = [];
    const log = { info() {}, error(fields: Record<string, unknown>) { events.push(fields); } };
    const failing = h.makeProcessor();
    failing.setPaidReconcileScheduler({ async schedule() { throw new Error('queue_down'); } });
    const second = await h.createPaid(P);
    h.setMode('throw');
    await expect(failing.process(second, log)).rejects.toBeTruthy();
    h.setMode('ok');
    // FIX 24 — paid_held reconcile is required: schedule failure retries the delivery.
    const failure = await failing.process(second, log).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ReadingWorkerFailure);
    expect((failure as ReadingWorkerFailure).retryable).toBe(true);
    expect(await h.credit(second)).toBe('held_unknown');
    expect(events).toContainEqual({ event: 'paid_reconcile_schedule_failed', operationId: second });
  });

  it('[F10] inconsistent consumed: a planning failure is RETRYABLE (5xx), no claim, no provider; the redelivery plans it', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    await h.ledger.resolveHeld({ ownerUserId: P, operationId, decision: 'consume' });
    const failing = h.makeProcessor();
    failing.setPaidReconcileScheduler({ async schedule() { throw new Error('queue_down'); } });
    const before = h.snapshot();
    const failure = await failing.process(operationId).then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(ReadingWorkerFailure);
    expect((failure as ReadingWorkerFailure).retryable).toBe(true);
    expect(h.snapshot()).toBe(before); // no claim, no write
    expect(h.providerCalls()).toBe(1);
    // Through the worker route the same failure is a 503 (Cloud Tasks retries).
    const app = Fastify();
    await registerReadingWorkerRoutes(app, testConfig({}), { processor: failing, verifyTask: async () => true });
    expect((await app.inject({ method: 'POST', url: '/internal/reading-tasks/process', payload: { operationId } })).statusCode).toBe(503);
    await app.close();
    // Redelivery with a working queue plans the task.
    h.scheduled.length = 0;
    expect(await h.processor.process(operationId)).toBe('failed');
    expect(h.scheduled).toEqual([{ operationId, atMs: h.clock.ms, trigger: 'reconcile' }]);
    expect(h.providerCalls()).toBe(1);
  });

  it('[F10] the owner sweep also finds a consumed-but-not-ready operation and settles it without loss', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    forceConsumed(h, operationId);
    const done = await h.createPaid(P);
    await h.flow.claim(P, done);
    await h.persistLate(P, done);
    await h.flow.complete({ ownerUserId: P, operationId: done, resultId: `palm_${done}` });
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([operationId]);
    expect(await h.ledger.listOpenPaidOperations(P, 0)).toEqual([]); // read budget respected
    const sweep = createOwnerReconcileSweep(h.ledger, { nowMs: () => h.clock.ms });
    h.clock.ms += HALF_HOUR;
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.status(operationId)).toBe('failed');
    expect(h.fenced(operationId)).toBe(true);
    expect(await h.status(done)).toBe('ready');
    expect(await h.ledger.availableCount(P)).toBe(2); // inconsistent one returned, delivered one stays spent
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
  });

  it('[F10] a credit bound to another owner: operation ended, no credit moved for either account', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    const link = h.store.docs.get(`readingCreditByOperation/${operationId}`)!;
    const creditPath = `readingCredits/${String(link.creditId)}`;
    h.store.docs.set(creditPath, { ...h.store.docs.get(creditPath)!, ownerUserId: Q }); // corruption
    const creditBefore = JSON.stringify(h.store.docs.get(creditPath));
    const events: Array<Record<string, unknown>> = [];
    const log = { info() {}, error(fields: Record<string, unknown>) { events.push(fields); } };
    expect(await h.processor.process(operationId, log)).toBe('failed');
    expect(events).toContainEqual({ event: 'paid_reconcile_foreign_credit', operationId });
    expect(await h.status(operationId)).toBe('failed');
    expect(JSON.stringify(h.store.docs.get(creditPath))).toBe(creditBefore);
    expect(h.fenced(operationId)).toBe(false);
    expect(h.providerCalls()).toBe(0);
    expect(await h.ledger.availableCount(P)).toBe(2);
    expect(await h.ledger.availableCount(Q)).toBe(0);
  });

  it('[F11] foreign credit on an already-failed operation is a terminal no-op (no retry, no write)', async () => {
    const h = paidHarness();
    const operationId = await h.createPaid(P);
    const link = h.store.docs.get(`readingCreditByOperation/${operationId}`)!;
    const creditPath = `readingCredits/${String(link.creditId)}`;
    h.store.docs.set(creditPath, { ...h.store.docs.get(creditPath)!, ownerUserId: Q });
    const opPath = `readingOperations/${operationId}`;
    h.store.docs.set(opPath, { ...h.store.docs.get(opPath)!, status: 'failed', failureCode: 'timeout' });
    const before = h.snapshot();
    for (let i = 0; i < 2; i += 1) expect(await h.processor.process(operationId)).toBe('noop');
    expect(h.snapshot()).toBe(before);
    expect(h.providerCalls()).toBe(0);
  });

  it('[F11] consumed credit on a terminal failed operation: reconcile planned, no failFinal conflict, no retry loop', async () => {
    const h = paidHarness();
    const operationId = await h.makeHeld(P);
    forceConsumed(h, operationId);
    const opPath = `readingOperations/${operationId}`;
    h.store.docs.set(opPath, { ...h.store.docs.get(opPath)!, status: 'failed', failureCode: 'unavailable' });
    h.scheduled.length = 0;
    for (let i = 0; i < 2; i += 1) expect(await h.processor.process(operationId)).toBe('failed');
    expect(h.scheduled.map((s) => s.trigger)).toEqual(['reconcile', 'reconcile']);
    h.clock.ms += HALF_HOUR;
    expect((await h.flow.reconcilePaid(P, operationId))?.disposition).toBe('refunded');
    expect(await h.processor.process(operationId)).toBe('noop'); // settled: terminal
    expect(h.providerCalls()).toBe(1);
  });

  it('[F11] an owner with >20 consumed ready credits still has an old inconsistent consumed credit listed and settled', async () => {
    const h = paidHarness();
    const inconsistent = await h.makeHeld(P);
    forceConsumed(h, inconsistent);
    for (let i = 0; i < 25; i += 1) {
      h.clock.ms += 2 * 60 * 1000; // inside the unchanged create-rate guard
      const done = await h.createPaid(P);
      await h.flow.claim(P, done);
      await h.persistLate(P, done);
      await h.flow.complete({ ownerUserId: P, operationId: done, resultId: `palm_${done}` });
    }
    const delivered = [...h.store.docs.values()].filter((d) => d.state === 'consumed' && typeof d.deliveredAtMs === 'number');
    expect(delivered).toHaveLength(25);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([inconsistent]);
    const sweep = createOwnerReconcileSweep(h.ledger, { nowMs: () => h.clock.ms });
    h.clock.ms += HALF_HOUR;
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.status(inconsistent)).toBe('failed');
    expect(h.fenced(inconsistent)).toBe(true);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
  });

  it('[F11] legacy consumed credits without the delivered mark: the bounded window advances and reaches the inconsistent one', async () => {
    const h = paidHarness();
    for (let i = 0; i < 25; i += 1) {
      h.clock.ms += 2 * 60 * 1000;
      const done = await h.createPaid(P);
      await h.flow.claim(P, done);
      await h.persistLate(P, done);
      await h.flow.complete({ ownerUserId: P, operationId: done, resultId: `palm_${done}` });
    }
    for (const [path, data] of h.store.docs) {
      if (path.startsWith('readingCredits/') && 'deliveredAtMs' in data) {
        const { deliveredAtMs: _d, ...legacy } = data;
        void _d;
        h.store.docs.set(path, legacy); // as written before the mark existed
      }
    }
    h.clock.ms += 2 * 60 * 1000;
    const inconsistent = await h.makeHeld(P); // the NEWEST consumed credit
    forceConsumed(h, inconsistent);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]); // 20 oldest legacy ready ones checked + marked
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([inconsistent]); // window advanced
    expect([...h.store.docs.values()].filter((d) => d.state === 'consumed' && typeof d.deliveredAtMs === 'number')).toHaveLength(25);
  });

  it('[F12] (a) operation record gone + undelivered consume: fence + refund once; a delivered one is only marked', async () => {
    const h = paidHarness({ queryable: true });
    const events: Array<Record<string, unknown>> = [];
    const log = (fields: Record<string, unknown>) => { events.push(fields); };
    const undelivered = await h.makeHeld(P);
    forceConsumed(h, undelivered);
    h.store.docs.delete(`readingOperations/${undelivered}`); // retention removed the failed record
    const delivered = await deliverOne(h, P);
    stripMarks(h);
    h.store.docs.delete(`readingOperations/${delivered}`);
    const before = await h.ledger.availableCount(P);
    expect(await h.ledger.listOpenPaidOperations(P, 20, log)).toEqual([]);
    expect(h.fenced(undelivered)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(before + 1);
    expect([...h.store.docs.values()].filter((d) => d.operationId === undelivered && d.action === 'reconcile_refund')).toHaveLength(1);
    expect(events).toEqual([{ event: 'paid_reconcile_operation_gone', operationId: undelivered }]);
    expect(h.fenced(delivered)).toBe(false);
    expect([...h.store.docs.values()].find((d) => d.operationId === delivered && d.state === 'consumed')?.operationGoneAtMs).toBeTypeOf('number');
    const after = h.snapshot();
    expect(await h.ledger.listOpenPaidOperations(P, 20, log)).toEqual([]);
    expect(h.snapshot()).toBe(after);
    expect(await h.ledger.availableCount(P)).toBe(before + 1);
  });

  it('[F12] (b) an existing but unparsable operation document: no money/state write, only the audit skip mark + log', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await h.makeHeld(P);
    forceConsumed(h, operationId);
    h.store.docs.set(`readingOperations/${operationId}`, { corrupted: true });
    const events: Array<Record<string, unknown>> = [];
    const available = await h.ledger.availableCount(P);
    expect(await h.ledger.listOpenPaidOperations(P, 20, (f) => { events.push(f); })).toEqual([]);
    const credit = [...h.store.docs.values()].find((d) => d.operationId === operationId && d.creditId)!;
    expect(credit).toMatchObject({ state: 'consumed', reconcileSkipReason: 'unparsable' });
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(available);
    expect(events).toEqual([{ event: 'paid_reconcile_inconsistent', operationId }]);
  });

  it('[F12] (c) a ready operation of another owner is never marked delivered', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await deliverOne(h, P);
    stripMarks(h);
    const path = `readingOperations/${operationId}`;
    h.store.docs.set(path, { ...h.store.docs.get(path)!, ownerUserId: Q });
    const events: Array<Record<string, unknown>> = [];
    expect(await h.ledger.listOpenPaidOperations(P, 20, (f) => { events.push(f); })).toEqual([]);
    const credit = [...h.store.docs.values()].find((d) => d.operationId === operationId && d.creditId)!;
    expect(credit.deliveredAtMs).toBeUndefined();
    expect(credit.reconcileSkipReason).toBe('owner_mismatch');
    expect(events).toEqual([{ event: 'paid_reconcile_inconsistent', operationId }]);
  });

  it('[F12] (d) at most 20 marks per listing, and none behind the deletion barrier', async () => {
    const h = paidHarness({ queryable: true });
    for (let i = 0; i < 25; i += 1) await deliverOne(h, P);
    stripMarks(h);
    const barred = paidHarness({ queryable: true });
    for (let i = 0; i < 3; i += 1) await deliverOne(barred, P);
    stripMarks(barred);
    barred.barrier(P);
    const before = barred.snapshot();
    await barred.ledger.listOpenPaidOperations(P);
    expect(barred.snapshot()).toBe(before);
    await h.ledger.listOpenPaidOperations(P);
    expect(markCount(h)).toBe(20);
    await h.ledger.listOpenPaidOperations(P);
    expect(markCount(h)).toBe(25);
  });

  it('[F12] (e) 21 skip candidates + 1 real inconsistent credit: the real one is listed and settled', async () => {
    const h = paidHarness({ queryable: true });
    const skipped: string[] = [];
    for (let i = 0; i < 21; i += 1) skipped.push(await deliverOne(h, P));
    stripMarks(h);
    for (const operationId of skipped) {
      const path = `readingOperations/${operationId}`;
      h.store.docs.set(path, { ...h.store.docs.get(path)!, ownerUserId: Q });
    }
    h.clock.ms += 2 * 60 * 1000;
    const real = await h.makeHeld(P);
    forceConsumed(h, real);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]); // 20 oldest skipped + marked
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([real]); // window freed
    const sweep = createOwnerReconcileSweep(h.ledger, { nowMs: () => h.clock.ms });
    h.clock.ms += HALF_HOUR;
    const available = await h.ledger.availableCount(P);
    expect(await sweep.sweep(P)).toBe(true);
    expect(h.fenced(real)).toBe(true);
    expect(await h.status(real)).toBe('failed');
    expect(await h.ledger.availableCount(P)).toBe(available + 1);
    expect([...h.store.docs.values()].filter((d) => d.reconcileSkipReason === 'owner_mismatch')).toHaveLength(21);
  });

  it('[F13] (a) resolveHeld consume + operation record gone: no refund, decision mark written, never a candidate', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await h.makeHeld(P);
    await h.ledger.resolveHeld({ ownerUserId: P, operationId, decision: 'consume' });
    expect(creditOf(h, operationId)).toMatchObject({ state: 'consumed' });
    expect(creditOf(h, operationId).resolvedConsumeAtMs).toBeTypeOf('number');
    h.store.docs.delete(`readingOperations/${operationId}`);
    const available = await h.ledger.availableCount(P);
    for (let i = 0; i < 2; i += 1) expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(available);
  });

  it('[F13] (b) settleHeldFromEvidence consume + operation record gone: no refund, RECOVERIES `consumed` kept', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await h.makeHeld(P);
    expect(await h.ledger.settleHeldFromEvidence({ ownerUserId: P, operationId, decision: 'consume' }))
      .toEqual({ disposition: 'consumed', changed: true });
    h.store.docs.delete(`readingOperations/${operationId}`);
    const available = await h.ledger.availableCount(P);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    // Even with the decision mark removed, the recovery record alone stops a refund.
    const path = `readingCredits/${String(creditOf(h, operationId).creditId)}`;
    const { resolvedConsumeAtMs: _r, ...unmarked } = h.store.docs.get(path)!;
    void _r;
    h.store.docs.set(path, unmarked);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    expect(h.store.docs.get(`readingCreditRecoveries/${operationId}`)).toMatchObject({ disposition: 'consumed' });
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(available);
  });

  it('[F13] (c) both explicit consume paths write the decision mark', async () => {
    const h = paidHarness();
    const viaResolve = await h.makeHeld(P);
    await h.ledger.resolveHeld({ ownerUserId: P, operationId: viaResolve, decision: 'consume' });
    const viaEvidence = await h.makeHeld(P);
    await h.ledger.settleHeldFromEvidence({ ownerUserId: P, operationId: viaEvidence, decision: 'consume' });
    for (const operationId of [viaResolve, viaEvidence]) {
      expect(creditOf(h, operationId).resolvedConsumeAtMs).toBeTypeOf('number');
    }
  });

  it('[F13] (d) no result + only a consume / reconcile_consume / resolve_consume audit event: no refund (each action)', async () => {
    for (const action of ['consume', 'reconcile_consume', 'resolve_consume']) {
      const h = paidHarness({ queryable: true });
      const operationId = await h.createPaid(P);
      forceConsumed(h, operationId);
      h.store.docs.set(`readingCreditEvents/e13-${action}`, { schemaVersion: 1, ownerUserId: P, operationId, action, atMs: NOW });
      h.store.docs.delete(`readingOperations/${operationId}`);
      expect(h.store.docs.has(`readingOperationResults/${operationId}`)).toBe(false);
      const available = await h.ledger.availableCount(P);
      expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
      expect(h.fenced(operationId)).toBe(false);
      expect(await h.ledger.availableCount(P)).toBe(available);
      expect(creditOf(h, operationId).operationGoneAtMs).toBeTypeOf('number');
    }
  });

  it('[F13] (e) the evidence query fails: nothing is written and it is logged', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await h.createPaid(P);
    forceConsumed(h, operationId);
    h.store.docs.delete(`readingOperations/${operationId}`);
    (h.store as QueryableMemoryStore).failQueries = true;
    const before = h.snapshot();
    const events: Array<Record<string, unknown>> = [];
    expect(await h.ledger.listOpenPaidOperations(P, 20, (f) => { events.push(f); })).toEqual([]);
    expect(h.snapshot()).toBe(before);
    expect(events).toEqual([{ event: 'paid_reconcile_evidence_query_failed', operationId }]);
  });

  it('[F13] (f) a consumed credit on a `waiting` operation: only the skip mark, no money', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await h.createPaid(P);
    forceConsumed(h, operationId);
    expect(await h.status(operationId)).toBe('waiting');
    const available = await h.ledger.availableCount(P);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    expect(creditOf(h, operationId)).toMatchObject({ state: 'consumed', reconcileSkipReason: 'waiting' });
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(available);
  });

  it('[F13] (g) after settleHeldFromEvidence consume, reconcile never refunds; the operation ends; a second call changes nothing', async () => {
    const h = paidHarness({ queryable: true });
    const operationId = await h.makeHeld(P);
    await h.ledger.settleHeldFromEvidence({ ownerUserId: P, operationId, decision: 'consume' });
    const available = await h.ledger.availableCount(P);
    h.clock.ms += HALF_HOUR;
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'consumed', changed: true, anomaly: 'resolved_consume' });
    expect(await h.status(operationId)).toBe('failed');
    expect(await h.credit(operationId)).toBe('consumed');
    expect(h.fenced(operationId)).toBe(false);
    expect(await h.ledger.availableCount(P)).toBe(available);
    const after = h.snapshot();
    expect(await h.flow.reconcilePaid(P, operationId)).toEqual({ disposition: 'consumed', changed: false, anomaly: 'resolved_consume' });
    expect(h.snapshot()).toBe(after);
    const sweep = createOwnerReconcileSweep(h.ledger, { nowMs: () => h.clock.ms });
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(available);
  });

  it('[25] fortune pack sizes and product ids are unchanged', () => {
    expect(FORTUNE_PACK_CONTRACT).toEqual({
      single: { productId: 'app.oracly.fortune.single', units: 1 },
      triple: { productId: 'app.oracly.fortune.three', units: 3 },
      ten: { productId: 'app.oracly.fortune.ten', units: 10 },
    });
  });
});

// E-07 F14b EK — exact credit deltas for the F11 bounded-window scenarios. The
// original tests are kept unchanged; these only ADD stronger assertions.
describe('E-07 F14b EK — F11 exact refund deltas (in-memory)', () => {
  const refundEvents = (h: ReturnType<typeof paidHarness>, operationId: string) =>
    [...h.store.docs.values()].filter((d) => d.operationId === operationId && d.action === 'reconcile_refund').length;

  it('F14b-EK F11 >20 consumed ready credits: sweep refunds the inconsistent one exactly once (+1 credit, one event, fence)', async () => {
    const h = paidHarness();
    const inconsistent = await h.makeHeld(P);
    forceConsumed(h, inconsistent);
    for (let i = 0; i < 25; i += 1) await deliverOne(h, P);
    expect(markCount(h)).toBe(25);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([inconsistent]);
    const availableBefore = await h.ledger.availableCount(P);
    const sweep = createOwnerReconcileSweep(h.ledger, { nowMs: () => h.clock.ms });
    h.clock.ms += HALF_HOUR;
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(availableBefore + 1);
    expect(refundEvents(h, inconsistent)).toBe(1);
    expect(h.fenced(inconsistent)).toBe(true);
    expect(await h.status(inconsistent)).toBe('failed');
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    // Second sweep really runs: 2 calls stay inside the default access budget
    // (OWNER_RECONCILE_MAX = 6 per OWNER_RECONCILE_WINDOW_MS), so `true` means
    // it was admitted and listed, not rate-limited away.
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    expect(await h.ledger.availableCount(P)).toBe(availableBefore + 1);
    expect(refundEvents(h, inconsistent)).toBe(1);
  });

  it('F14b-EK F11 legacy unmarked window: after the window advances the real inconsistent credit is refunded once (+1 credit, one event)', async () => {
    const h = paidHarness();
    for (let i = 0; i < 25; i += 1) await deliverOne(h, P);
    stripMarks(h);
    h.clock.ms += 2 * 60 * 1000;
    const inconsistent = await h.makeHeld(P); // the NEWEST consumed credit
    forceConsumed(h, inconsistent);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([inconsistent]);
    const availableBefore = await h.ledger.availableCount(P);
    const sweep = createOwnerReconcileSweep(h.ledger, { nowMs: () => h.clock.ms });
    h.clock.ms += HALF_HOUR;
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(availableBefore + 1);
    expect(refundEvents(h, inconsistent)).toBe(1);
    expect(h.fenced(inconsistent)).toBe(true);
    expect(await h.status(inconsistent)).toBe('failed');
    expect(await h.ledger.listOpenPaidOperations(P)).toEqual([]);
    expect(markCount(h)).toBe(25);
    // Second sweep (2 of 6 in the default access window): admitted, no extra refund.
    expect(await sweep.sweep(P)).toBe(true);
    expect(await h.ledger.availableCount(P)).toBe(availableBefore + 1);
    expect(refundEvents(h, inconsistent)).toBe(1);
    expect(h.fenced(inconsistent)).toBe(true);
  });
});
