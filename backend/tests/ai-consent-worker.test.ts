import { describe, expect, it } from 'vitest';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingStagedImageService } from '../src/reading/operation-staged-image-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import type { ServerClock } from '../src/reading/clock.js';
import { AI_CONSENT_TEXT_VERSION, MemoryAiConsentRecords, consentAllowsTransfer } from '../src/privacy/ai-consent-record.js';
import { fakeJpeg, testConfig } from './helpers-core.js';

class FixedClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

async function queuedCoffee() {
  const store = new MemoryDocumentStore();
  const clock = new FixedClock(Date.parse('2026-11-26T12:00:00Z'));
  const repository = new FirestoreReadingOperationRepository(store);
  const operations = new ReadingOperationService(
    repository,
    clock,
    provisionalWaitPolicy({ coffee: 1000, palm: 1000, soulmate: 1000 }),
  );
  const owner = identityKeyFromSubject('consent-owner');
  const ledger = new GemLedger(store, clock, provisionalGemCostPolicy());
  await ledger.credit({ ownerUserId: owner, amount: 40, idempotencyKey: 'consent-seed' });
  const op = await operations.create({
    ownerUserId: owner,
    readingType: 'coffee',
    sourceRequestId: 'consent-01',
  });
  const stagedImages = new ReadingStagedImageService(
    new FirestoreReadingStagedImageRepository(store),
    new MemoryStagedObjectStore(),
    operations,
    clock,
    testConfig({ READING_STAGING_BUCKET: 'test-bucket' }),
  );
  await stagedImages.stage({
    ownerUserId: owner,
    operationId: op.operationId,
    mimeType: 'image/jpeg',
    imageBase64: fakeJpeg(12_000).toString('base64'),
  });
  await ledger.accelerate({
    ownerUserId: owner,
    operationId: op.operationId,
    idempotencyKey: 'consent-accel',
  });
  return { repository, operations, owner, ledger, op, stagedImages, clock, store };
}

describe('worker consent before a provider call', () => {
  it('stops a queued operation and refunds when consent is withdrawn', async () => {
    const setup = await queuedCoffee();
    const records = new MemoryAiConsentRecords();
    let calls = 0;
    const processor = new ReadingProcessor(
      setup.repository,
      new ReadingFlow(setup.store, setup.clock, setup.operations, setup.ledger),
      new FirestoreReadingStagedImageRepository(setup.store),
      setup.stagedImages,
      new ReadingResultRepository(setup.store),
      { async handle() { calls += 1; return { status: 'ok' }; } },
      setup.clock,
    );
    processor.setConsentGate(async (owner) => consentAllowsTransfer(await records.get(owner), owner));
    await expect(processor.process(setup.op.operationId)).resolves.toBe('failed');
    expect(calls).toBe(0);
    expect(await setup.ledger.balanceOf(setup.owner)).toBe(40);
  });

  it('does not recall an operation that is already ready', async () => {
    const setup = await queuedCoffee();
    await setup.repository.mutate(setup.op.operationId, setup.owner, (current) => ({
      ...current,
      status: 'ready',
    }));
    let calls = 0;
    const processor = new ReadingProcessor(
      setup.repository,
      new ReadingFlow(setup.store, setup.clock, setup.operations, setup.ledger),
      new FirestoreReadingStagedImageRepository(setup.store),
      setup.stagedImages,
      new ReadingResultRepository(setup.store),
      { async handle() { calls += 1; return { status: 'ok' }; } },
      setup.clock,
    );
    processor.setConsentGate(async () => false);
    await expect(processor.process(setup.op.operationId)).resolves.toBe('noop');
    expect(calls).toBe(0);
    expect(await setup.ledger.balanceOf(setup.owner)).toBeLessThan(40);
  });

  it('reads the current record when consent changes as the worker runs', async () => {
    const setup = await queuedCoffee();
    const records = new MemoryAiConsentRecords();
    await records.save({
      ownerUid: setup.owner,
      allowed: true,
      textVersion: AI_CONSENT_TEXT_VERSION,
      updatedAtMs: 1,
    });
    let calls = 0;
    const processor = new ReadingProcessor(
      setup.repository,
      new ReadingFlow(setup.store, setup.clock, setup.operations, setup.ledger),
      new FirestoreReadingStagedImageRepository(setup.store),
      setup.stagedImages,
      new ReadingResultRepository(setup.store),
      { async handle() { calls += 1; return { status: 'ok' }; } },
      setup.clock,
    );
    processor.setConsentGate(async (owner) => {
      await records.save({
        ownerUid: owner,
        allowed: false,
        textVersion: AI_CONSENT_TEXT_VERSION,
        updatedAtMs: 2,
      });
      return consentAllowsTransfer(await records.get(owner), owner);
    });
    await expect(processor.process(setup.op.operationId)).resolves.toBe('failed');
    expect(calls).toBe(0);
  });
});
