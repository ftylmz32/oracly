/**
 * E-07 F14 — the optional `generationTrace` field must never be written as
 * `undefined`. Real Firestore (without `ignoreUndefinedProperties`) rejects
 * any `undefined` field value; `MemoryDocumentStore` silently stores it,
 * which is why the trace-less path looked green in the mock suite.
 *
 * `StrictUndefinedDocumentStore` is a TEST-ONLY wrapper around an unchanged
 * `MemoryDocumentStore` that rejects `undefined` in `tx.set` / `tx.update`
 * with the same message the @google-cloud/firestore SDK throws.
 */
import { describe, expect, it } from 'vitest';
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../src/billing/entitlement-repository.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { ServerClock } from '../src/reading/clock.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingStagedImageService } from '../src/reading/operation-staged-image-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import {
  FirestoreProviderStageRepository,
  type ReadingGenerationTrace,
} from '../src/reading/provider-stage-repository.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import { fakeJpeg, testConfig } from './helpers.js';

/** Mirrors @google-cloud/firestore serializer.validateUserInput (plain objects
 * and arrays are walked; class instances such as Timestamp are leaves). */
function assertNoUndefined(value: unknown, path: string[]): void {
  if (Array.isArray(value)) {
    value.forEach((item, i) => assertNoUndefined(item, [...path, String(i)]));
    return;
  }
  if (value !== null && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return;
    for (const key of Object.keys(value as Record<string, unknown>)) {
      assertNoUndefined((value as Record<string, unknown>)[key], [...path, key]);
    }
    return;
  }
  if (value === undefined) {
    const fieldPathMessage = path.length > 0 ? ` (found in field "${path.join('.')}")` : '';
    throw new Error(
      `Value for argument "data" is not a valid Firestore document. Cannot use "undefined" as a Firestore value${fieldPathMessage}. ` +
        'If you want to ignore undefined values, enable `ignoreUndefinedProperties`.',
    );
  }
}

class StrictUndefinedDocumentStore implements FirestoreLike {
  constructor(readonly inner: MemoryDocumentStore = new MemoryDocumentStore()) {}
  get docs() { return this.inner.docs; }
  collection(name: string) { return this.inner.collection(name); }
  runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    return this.inner.runTransaction((tx) => fn({
      get: (ref: FirestoreDocRefLike) => tx.get(ref),
      set: (ref: FirestoreDocRefLike, data: Record<string, unknown>) => {
        assertNoUndefined(data, []);
        return tx.set(ref, data);
      },
      update: (ref: FirestoreDocRefLike, data: Record<string, unknown>) => {
        assertNoUndefined(data, []);
        return tx.update(ref, data);
      },
      delete: (ref: FirestoreDocRefLike) => tx.delete(ref),
    }));
  }
}

class FixedClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date { return new Date(this.ms); }
}

const TRACE: ReadingGenerationTrace = {
  pipelineVersion: 'f14-pipeline',
  interpretationContractVersion: 'f14-contract',
  promptRulesVersion: 'f14-rules',
  modelIdentifier: 'f14-model',
};

function palmHarness(trace?: ReadingGenerationTrace) {
  const store = new StrictUndefinedDocumentStore();
  const clock = new FixedClock(Date.parse('2026-12-01T10:00:00Z'));
  const repository = new FirestoreReadingOperationRepository(store);
  const operations = new ReadingOperationService(repository, clock, provisionalWaitPolicy({ coffee: 60_000, palm: 60_000 }));
  const ledger = new GemLedger(store, clock, provisionalGemCostPolicy());
  const flow = new ReadingFlow(store, clock, operations, ledger);
  const stagedRepository = new FirestoreReadingStagedImageRepository(store);
  const stagedImages = new ReadingStagedImageService(
    stagedRepository, new MemoryStagedObjectStore(), operations, clock, testConfig({ READING_STAGING_BUCKET: 'test-bucket' }),
  );
  const results = new ReadingResultRepository(store);
  const providerStages = new FirestoreProviderStageRepository(store);
  let providerCalls = 0;
  const ai = {
    async handle() {
      providerCalls++;
      return { overall: 'f14 palm result', symbols: [], themes: [] };
    },
  };
  const processor = new ReadingProcessor(
    repository, flow, stagedRepository, stagedImages, results, ai, clock, undefined, false, providerStages, trace,
  );
  const owner = identityKeyFromSubject('f14-palm-user');
  async function createAndStage() {
    const operation = await operations.create({ ownerUserId: owner, readingType: 'palm', sourceRequestId: 'palm-f14-01' });
    await flow.remember(operation);
    await stagedImages.stage({
      ownerUserId: owner, operationId: operation.operationId, mimeType: 'image/jpeg',
      imageBase64: fakeJpeg().toString('base64'), handSide: 'right',
    });
    return operation;
  }
  return { store, clock, repository, results, processor, createAndStage, providerCalls: () => providerCalls };
}

const stageDoc = (store: StrictUndefinedDocumentStore, id: string) => store.docs.get(`readingProviderStages/${id}`);
const resultDoc = (store: StrictUndefinedDocumentStore, id: string) => store.docs.get(`readingOperationResults/${id}`);

describe('E-07 F14 — strict undefined store (SDK message parity)', () => {
  it('the wrapper itself rejects undefined with the SDK message', async () => {
    const store = new StrictUndefinedDocumentStore();
    const ref = store.collection('x').doc('y');
    await expect(store.runTransaction(async (tx) => { tx.set(ref, { a: 1, generationTrace: undefined }); }))
      .rejects.toThrow('Cannot use "undefined" as a Firestore value (found in field "generationTrace"). If you want to ignore undefined values, enable `ignoreUndefinedProperties`.');
    expect(store.docs.has('x/y')).toBe(false);
  });
});

describe('E-07 F14 — palm ReadingProcessor end-to-end on a strict store', () => {
  it('trace-less processor completes and no document carries a generationTrace key', async () => {
    const h = palmHarness();
    const operation = await h.createAndStage();
    h.clock.ms = operation.readyAtMs;
    expect(await h.processor.process(operation.operationId)).toBe('completed');
    expect((await h.repository.getById(operation.operationId))?.status).toBe('ready');
    expect(h.providerCalls()).toBe(1);
    const stage = stageDoc(h.store, operation.operationId);
    const result = resultDoc(h.store, operation.operationId);
    expect(stage?.state).toBe('persisted');
    expect(result?.resultId).toBe(`palm_${operation.operationId}`);
    expect('generationTrace' in stage!).toBe(false);
    expect('generationTrace' in result!).toBe(false);
    expect((await h.results.get(operation.operationId))?.generationTrace).toBeUndefined();
  });

  it('traced processor writes generationTrace verbatim to checkpoint and result', async () => {
    const h = palmHarness(TRACE);
    const operation = await h.createAndStage();
    h.clock.ms = operation.readyAtMs;
    expect(await h.processor.process(operation.operationId)).toBe('completed');
    expect(h.providerCalls()).toBe(1);
    expect(stageDoc(h.store, operation.operationId)?.generationTrace).toEqual(TRACE);
    expect(resultDoc(h.store, operation.operationId)?.generationTrace).toEqual(TRACE);
    expect((await h.results.get(operation.operationId))?.generationTrace).toEqual(TRACE);
  });
});

describe('E-07 F14 — FirestoreProviderStageRepository.claimAttempt', () => {
  const owner = identityKeyFromSubject('f14-stage-user');

  it('first claim without trace: in_flight, no generationTrace key', async () => {
    const store = new StrictUndefinedDocumentStore();
    const stages = new FirestoreProviderStageRepository(store);
    const claim = await stages.claimAttempt('op-f14-a', owner);
    expect(claim).toMatchObject({ state: 'in_flight', attemptCount: 1, initiate: true });
    expect(claim.generationTrace).toBeUndefined();
    const doc = stageDoc(store, 'op-f14-a')!;
    expect(doc.state).toBe('in_flight');
    expect('generationTrace' in doc).toBe(false);
  });

  it('first claim with trace: generationTrace written verbatim', async () => {
    const store = new StrictUndefinedDocumentStore();
    const stages = new FirestoreProviderStageRepository(store);
    const claim = await stages.claimAttempt('op-f14-b', owner, TRACE);
    expect(claim).toMatchObject({ state: 'in_flight', initiate: true, generationTrace: TRACE });
    expect(stageDoc(store, 'op-f14-b')?.generationTrace).toEqual(TRACE);
    expect((await stages.get('op-f14-b')).generationTrace).toEqual(TRACE);
  });

  function seedRetryable(store: StrictUndefinedDocumentStore, id: string, trace?: ReadingGenerationTrace) {
    // Seeded directly into the inner store so this case isolates the
    // rejected_retryable branch from the first-claim branch.
    store.docs.set(`readingProviderStages/${id}`, {
      operationId: id, ownerUserId: owner, state: 'rejected_retryable', attemptId: `${id}:provider:1`,
      attemptCount: 1, maxAttempts: 3, retryNotBeforeMs: 0, providerErrorCode: 'rate_limited', startedAtMs: 1, updatedAtMs: 1,
      ...(trace ? { generationTrace: trace } : {}),
    });
  }

  it('retryable re-claim without any trace: in_flight attempt 2, no generationTrace key', async () => {
    const store = new StrictUndefinedDocumentStore();
    const stages = new FirestoreProviderStageRepository(store, new FixedClock(Date.parse('2026-12-01T10:00:00Z')));
    seedRetryable(store, 'op-f14-c');
    const claim = await stages.claimAttempt('op-f14-c', owner);
    expect(claim).toMatchObject({ state: 'in_flight', attemptCount: 2, maxAttempts: 3, initiate: true });
    expect(claim.generationTrace).toBeUndefined();
    const doc = stageDoc(store, 'op-f14-c')!;
    expect(doc.state).toBe('in_flight');
    expect(doc.attemptId).toBe('op-f14-c:provider:2');
    expect('generationTrace' in doc).toBe(false);
  });

  it('retryable re-claim keeps the stored trace verbatim', async () => {
    const store = new StrictUndefinedDocumentStore();
    const stages = new FirestoreProviderStageRepository(store, new FixedClock(Date.parse('2026-12-01T10:00:00Z')));
    seedRetryable(store, 'op-f14-d', TRACE);
    const claim = await stages.claimAttempt('op-f14-d', owner);
    expect(claim).toMatchObject({ state: 'in_flight', attemptCount: 2, initiate: true, generationTrace: TRACE });
    expect(stageDoc(store, 'op-f14-d')?.generationTrace).toEqual(TRACE);
  });

  it('retryable re-claim with a caller trace writes the caller trace verbatim', async () => {
    const store = new StrictUndefinedDocumentStore();
    const stages = new FirestoreProviderStageRepository(store, new FixedClock(Date.parse('2026-12-01T10:00:00Z')));
    seedRetryable(store, 'op-f14-e');
    const claim = await stages.claimAttempt('op-f14-e', owner, TRACE);
    expect(claim).toMatchObject({ state: 'in_flight', attemptCount: 2, initiate: true, generationTrace: TRACE });
    expect(stageDoc(store, 'op-f14-e')?.generationTrace).toEqual(TRACE);
  });
});

describe('E-07 F14 — ReadingResultRepository.persistOnce', () => {
  const owner = identityKeyFromSubject('f14-result-user');
  const base = (operationId: string) => ({
    schemaVersion: 1 as const, operationId, ownerUserId: owner, readingType: 'palm' as const,
    resultId: `palm_${operationId}`, data: { overall: 'f14' }, persistedAtMs: Date.parse('2026-12-01T10:00:00Z'),
    notificationSentAtMs: null,
  });

  it('without trace (explicit undefined): persisted, no generationTrace key, other fields intact', async () => {
    const store = new StrictUndefinedDocumentStore();
    const results = new ReadingResultRepository(store);
    const record = { ...base('op-f14-r1'), generationTrace: undefined };
    expect(await results.persistOnce(record)).toEqual(record);
    const doc = resultDoc(store, 'op-f14-r1')!;
    expect('generationTrace' in doc).toBe(false);
    expect(doc).toMatchObject({ ...base('op-f14-r1') });
    expect(doc.notificationSentAtMs).toBeNull();
    expect(doc.expiresAt).toBeDefined();
  });

  it('with trace: generationTrace written verbatim', async () => {
    const store = new StrictUndefinedDocumentStore();
    const results = new ReadingResultRepository(store);
    const record = { ...base('op-f14-r2'), generationTrace: TRACE };
    expect(await results.persistOnce(record)).toEqual(record);
    expect(resultDoc(store, 'op-f14-r2')?.generationTrace).toEqual(TRACE);
    expect((await results.get('op-f14-r2'))?.generationTrace).toEqual(TRACE);
  });
});

describe('E-07 F14b — notification writes re-serialize parseResult output on a strict store', () => {
  const owner = identityKeyFromSubject('f14b-notify-user');
  const base = (operationId: string) => ({
    schemaVersion: 1 as const, operationId, ownerUserId: owner, readingType: 'palm' as const,
    resultId: `palm_${operationId}`, data: { overall: 'f14b' }, persistedAtMs: Date.parse('2026-12-01T10:00:00Z'),
    notificationSentAtMs: null,
  });

  it('trace-less result: claimNotificationDispatch claims, no generationTrace key, notificationSentAtMs stays null', async () => {
    const store = new StrictUndefinedDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(base('op-f14b-1'));
    expect(await results.claimNotificationDispatch('op-f14b-1', 1_000)).toBe('claimed');
    const doc = resultDoc(store, 'op-f14b-1')!;
    expect('generationTrace' in doc).toBe(false);
    expect(doc.notificationSentAtMs).toBeNull();
    expect(doc.notificationDispatchClaimedAtMs).toBe(1_000);
    expect(await results.claimNotificationDispatch('op-f14b-1', 2_000)).toBe('already_claimed');
  });

  it('trace-less result: markNotificationSent records the send, no undefined keys written', async () => {
    const store = new StrictUndefinedDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(base('op-f14b-2'));
    expect(await results.markNotificationSent('op-f14b-2', 3_000)).toBe(true);
    const doc = resultDoc(store, 'op-f14b-2')!;
    expect('generationTrace' in doc).toBe(false);
    expect('notificationDispatchClaimedAtMs' in doc).toBe(false);
    expect(doc.notificationSentAtMs).toBe(3_000);
    expect(await results.markNotificationSent('op-f14b-2', 4_000)).toBe(false);
  });

  it('trace-less result: claim then send keeps null until sent and never writes undefined', async () => {
    const store = new StrictUndefinedDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce(base('op-f14b-3'));
    expect(await results.claimNotificationDispatch('op-f14b-3', 5_000)).toBe('claimed');
    expect(resultDoc(store, 'op-f14b-3')?.notificationSentAtMs).toBeNull();
    expect(await results.markNotificationSent('op-f14b-3', 6_000)).toBe(true);
    const doc = resultDoc(store, 'op-f14b-3')!;
    expect(doc).toMatchObject({ notificationDispatchClaimedAtMs: 5_000, notificationSentAtMs: 6_000 });
    expect('generationTrace' in doc).toBe(false);
  });

  it('traced result: claim and send keep generationTrace verbatim', async () => {
    const store = new StrictUndefinedDocumentStore();
    const results = new ReadingResultRepository(store);
    await results.persistOnce({ ...base('op-f14b-4'), generationTrace: TRACE });
    expect(await results.claimNotificationDispatch('op-f14b-4', 7_000)).toBe('claimed');
    expect(resultDoc(store, 'op-f14b-4')?.generationTrace).toEqual(TRACE);
    expect(await results.markNotificationSent('op-f14b-4', 8_000)).toBe(true);
    expect(resultDoc(store, 'op-f14b-4')?.generationTrace).toEqual(TRACE);
    expect((await results.get('op-f14b-4'))?.generationTrace).toEqual(TRACE);
  });
});
