/**
 * G10F-CONSENT-HARDENING — coffee, palm and soulmate workers read the server
 * consent record immediately before any provider call, with the SAME gate
 * index.ts installs (`consentAllowsTransfer(await records.get(owner), owner)`).
 * A store read error is a retryable worker failure (route → 503), never
 * "no record" and never a provider call.
 * Fakes only: in-memory document store, fake AI handler counters, scripted
 * consent store. No network, no Firestore. Not production evidence.
 */
import { describe, expect, it } from 'vitest';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingStagedImageService } from '../src/reading/operation-staged-image-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { AI_CONSENT_GATE_INVALID, ReadingProcessor } from '../src/reading/reading-processor.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { provisionalWaitPolicy, SOULMATE_NO_COMMERCIAL_WAIT_MS } from '../src/reading/wait-policy.js';
import { FirestoreProviderStageRepository } from '../src/reading/provider-stage-repository.js';
import { FirestoreReadingOperationInputRepository } from '../src/reading/operation-input-repository.js';
import { ReadingOperationInputService } from '../src/reading/operation-input-service.js';
import { GcsSoulmatePortraitStore } from '../src/reading/soulmate-portrait-store.js';
import { InMemorySoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { ReadingWorkerFailure } from '../src/reading/reading-worker-telemetry.js';
import type { ServerClock } from '../src/reading/clock.js';
import {
  AI_CONSENT_TEXT_VERSION,
  consentAllowsTransfer,
  type AiConsentRecord,
  type AiConsentRecords,
} from '../src/privacy/ai-consent-record.js';
import { fakeJpeg, testConfig } from './helpers-core.js';

class FixedClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

class ScriptedConsentStore implements AiConsentRecords {
  rows = new Map<string, AiConsentRecord>();
  reads = 0;
  failRead = false;
  async get(ownerUid: string): Promise<AiConsentRecord | null> {
    this.reads += 1;
    if (this.failRead) throw new Error('consent_store_down_detail');
    return this.rows.get(ownerUid) ?? null;
  }
  async save(record: AiConsentRecord): Promise<void> {
    this.rows.set(record.ownerUid, record);
  }
  put(key: string, record: Partial<AiConsentRecord> = {}): this {
    this.rows.set(key, { ownerUid: key, allowed: true, textVersion: AI_CONSENT_TEXT_VERSION, updatedAtMs: 1, ...record });
    return this;
  }
}

/** D-101 — exact outcome once consent allows, with the fake answer `{ status: 'ok' }`
 * (one ai.handle call, no provider-stage repository, no ritual quota):
 * - coffee (legacy, unslotted): classifyCoffeeDelivery → `malformed` → failFinal → 'failed';
 * - palm: no delivery-shape check → persisted + completed → 'completed', status 'ready'. */
const ALLOWED_OUTCOME = { coffee: 'failed', palm: 'completed' } as const;
const ALLOWED_STATUS = { coffee: 'failed', palm: 'ready' } as const;

/** D-102 MX3 — truthy values that are not the boolean `true`: never authorise. */
const MX3_TRUTHY: Array<[string, unknown]> = [
  ['1', 1],
  ["'true'", 'true'],
  ['{}', {}],
];

/** Exactly the gate wireAiConsent (privacy/ai-consent-wiring.ts, called by index.ts)
 * installs on the production ReadingProcessor. */
function indexGate(records: AiConsentRecords) {
  return async (owner: string) => consentAllowsTransfer(await records.get(owner), owner);
}

async function queued(readingType: 'coffee' | 'palm') {
  const store = new MemoryDocumentStore();
  const clock = new FixedClock(Date.parse('2026-11-26T12:00:00Z'));
  const repository = new FirestoreReadingOperationRepository(store);
  const operations = new ReadingOperationService(
    repository,
    clock,
    provisionalWaitPolicy({ coffee: 1000, palm: 1000, soulmate: 1000 }),
  );
  const owner = identityKeyFromSubject(`consent-${readingType}-owner`);
  const ledger = new GemLedger(store, clock, provisionalGemCostPolicy());
  await ledger.credit({ ownerUserId: owner, amount: 40, idempotencyKey: `consent-seed-${readingType}` });
  const op = await operations.create({ ownerUserId: owner, readingType, sourceRequestId: `consent-${readingType}-01` });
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
    ...(readingType === 'palm' ? { handSide: 'right' } : {}),
  });
  await ledger.accelerate({ ownerUserId: owner, operationId: op.operationId, idempotencyKey: `consent-accel-${readingType}` });
  let calls = 0;
  const flow = new ReadingFlow(store, clock, operations, ledger);
  const stagedRepository = new FirestoreReadingStagedImageRepository(store);
  const results = new ReadingResultRepository(store);
  const processor = new ReadingProcessor(
    repository,
    flow,
    stagedRepository,
    stagedImages,
    results,
    { async handle() { calls += 1; return { status: 'ok' }; } },
    clock,
  );
  return {
    repository, owner, op, ledger, processor, flow, stagedRepository, stagedImages, results, clock,
    calls: () => calls,
  };
}

/** `forgedGate` (D-104 MX4): an optional non-callable 17th constructor argument;
 * undefined keeps the default (no gate), exactly as before. */
function soulmate(forgedGate?: unknown) {
  const store = new MemoryDocumentStore();
  const clock = { ms: Date.parse('2026-09-14T10:00:00Z'), now(): Date { return new Date(this.ms); } };
  const repository = new FirestoreReadingOperationRepository(store);
  const operations = new ReadingOperationService(
    repository,
    clock,
    provisionalWaitPolicy({ soulmate: SOULMATE_NO_COMMERCIAL_WAIT_MS }),
  );
  const ledger = new GemLedger(store, clock, provisionalGemCostPolicy());
  const flow = new ReadingFlow(store, clock, operations, ledger);
  const stagedRepository = new FirestoreReadingStagedImageRepository(store);
  const stagedImages = new ReadingStagedImageService(
    stagedRepository,
    new MemoryStagedObjectStore(),
    operations,
    clock,
    testConfig({ READING_STAGING_BUCKET: 'test-bucket' }),
  );
  const soulmateInputs = new ReadingOperationInputService(new FirestoreReadingOperationInputRepository(store), operations, clock);
  const owner = identityKeyFromSubject('consent-soulmate-owner');
  const entitlement = new InMemorySoulmateEntitlementGuard();
  entitlement.grant(owner);
  let providerCalls = 0;
  const ai = {
    async handle(request: { operation: string }) {
      providerCalls += 1;
      if (request.operation === 'soulmate_draw') {
        const portrait = Buffer.alloc(64);
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(portrait);
        return { imageBase64: portrait.toString('base64'), mimeType: 'image/png', identity: { archetype: 'x' } };
      }
      return { personality: 'p', dynamic: 'd', attraction: 'a', challenge: 'c', meeting: 'm', feeling: 'f' };
    },
  };
  const processor = new ReadingProcessor(
    repository, flow, stagedRepository, stagedImages, new ReadingResultRepository(store), ai, clock,
    { async notifyCompleted() {} }, false, new FirestoreProviderStageRepository(store), undefined,
    soulmateInputs, new GcsSoulmatePortraitStore(new MemoryStagedObjectStore(), store), entitlement,
    undefined, undefined, forgedGate as never,
  );
  async function createDurable(sourceRequestId: string) {
    const operation = await operations.create({
      ownerUserId: owner, readingType: 'soulmate', sourceRequestId, executionMode: 'durable',
    });
    await flow.remember(operation);
    await soulmateInputs.save({ ownerUserId: owner, operationId: operation.operationId, fields: { name: 'Ada', birthIso: '1995-03-02' } });
    clock.ms = operation.readyAtMs;
    return operation;
  }
  return { processor, repository, owner, createDurable, providerCalls: () => providerCalls };
}

for (const readingType of ['coffee', 'palm'] as const) {
  describe(`${readingType} worker consent before a provider call`, () => {
    it('the gate is reported as bound once set (buildServer checks this in locked envs)', async () => {
      const setup = await queued(readingType);
      expect(setup.processor.hasConsentGate()).toBe(false);
      setup.processor.setConsentGate(indexGate(new ScriptedConsentStore()));
      expect(setup.processor.hasConsentGate()).toBe(true);
    });

    it('the installed gate is consulted with the operation owner: gate false → failed and refunded, provider 0', async () => {
      const setup = await queued(readingType);
      const asked: string[] = [];
      setup.processor.setConsentGate(async (owner) => { asked.push(owner); return false; });
      expect(setup.processor.hasConsentGate()).toBe(true);
      await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
      expect(asked).toEqual([setup.owner]);
      expect(setup.calls()).toBe(0);
      expect(await setup.ledger.balanceOf(setup.owner)).toBe(40);
      expect((await setup.repository.getById(setup.op.operationId))?.status).toBe('failed');
    });

    it('the installed gate is consulted with the operation owner: gate true → the provider is reached exactly once', async () => {
      const setup = await queued(readingType);
      const asked: string[] = [];
      setup.processor.setConsentGate(async (owner) => { asked.push(owner); return true; });
      await expect(setup.processor.process(setup.op.operationId)).resolves.toBe(ALLOWED_OUTCOME[readingType]);
      expect(asked).toEqual([setup.owner]);
      expect(setup.calls()).toBe(1);
      expect((await setup.repository.getById(setup.op.operationId))?.status).toBe(ALLOWED_STATUS[readingType]);
    });

    it('a gate that throws → retryable worker failure, provider 0 (never treated as allowed)', async () => {
      const setup = await queued(readingType);
      let asked = 0;
      setup.processor.setConsentGate(async () => { asked += 1; throw new Error('gate_down'); });
      const error = await setup.processor.process(setup.op.operationId).then(() => null, (e: unknown) => e);
      expect(asked).toBe(1);
      expect(error).toBeInstanceOf(ReadingWorkerFailure);
      expect((error as ReadingWorkerFailure).retryable).toBe(true);
      expect(setup.calls()).toBe(0);
    });

    it('valid record → the provider is reached (positive)', async () => {
      const setup = await queued(readingType);
      const records = new ScriptedConsentStore().put(setup.owner);
      setup.processor.setConsentGate(indexGate(records));
      await expect(setup.processor.process(setup.op.operationId)).resolves.toBe(ALLOWED_OUTCOME[readingType]);
      expect(setup.calls()).toBe(1);
      expect(records.reads).toBe(1);
      expect((await setup.repository.getById(setup.op.operationId))?.status).toBe(ALLOWED_STATUS[readingType]);
    });

    for (const [label, record] of [
      ['no record', null],
      ['withdrawn', { allowed: false, updatedAtMs: 2 }],
      ['wrong textVersion', { textVersion: '2000-01-01' }],
      ['owner mismatch', { ownerUid: identityKeyFromSubject('someone-else') }],
    ] as Array<[string, Partial<AiConsentRecord> | null]>) {
      it(`${label} → failed and refunded, provider 0`, async () => {
        const setup = await queued(readingType);
        const records = new ScriptedConsentStore();
        if (record) records.put(setup.owner, record);
        setup.processor.setConsentGate(indexGate(records));
        await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
        expect(setup.calls()).toBe(0);
        expect(await setup.ledger.balanceOf(setup.owner)).toBe(40);
      });
    }

    it('store read error → retryable worker failure, provider 0, operation not failed', async () => {
      const setup = await queued(readingType);
      const records = new ScriptedConsentStore().put(setup.owner);
      records.failRead = true;
      setup.processor.setConsentGate(indexGate(records));
      const error = await setup.processor.process(setup.op.operationId).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(ReadingWorkerFailure);
      expect((error as ReadingWorkerFailure).retryable).toBe(true);
      expect(setup.calls()).toBe(0);
      // Claimed (processing) and left for the retry: not failed, not refunded.
      expect((await setup.repository.getById(setup.op.operationId))?.status).toBe('processing');
    });

    it('M23: hasConsentGate is false before any gate and stays false after a rejected setConsentGate', async () => {
      const setup = await queued(readingType);
      expect(setup.processor.hasConsentGate()).toBe(false);
      for (const bad of [undefined, null, {}, 'gate', 1, true]) {
        expect(() => setup.processor.setConsentGate(bad as never)).toThrow(AI_CONSENT_GATE_INVALID);
        expect(setup.processor.hasConsentGate()).toBe(false);
      }
    });

    it('MX2: setConsentGate(undefined) after a valid gate throws and keeps the installed gate (still blocks)', async () => {
      const setup = await queued(readingType);
      const asked: string[] = [];
      setup.processor.setConsentGate(async (owner) => { asked.push(owner); return false; });
      expect(() => setup.processor.setConsentGate(undefined as never)).toThrow(AI_CONSENT_GATE_INVALID);
      expect(() => setup.processor.setConsentGate(null as never)).toThrow(AI_CONSENT_GATE_INVALID);
      expect(setup.processor.hasConsentGate()).toBe(true);
      await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
      expect(asked).toEqual([setup.owner]);
      expect(setup.calls()).toBe(0);
    });

    for (const [label, value] of MX3_TRUTHY) {
      it(`MX3: gate resolves a truthy non-boolean (${label}) → not authorised: failed and refunded, provider 0`, async () => {
        const setup = await queued(readingType);
        const asked: string[] = [];
        setup.processor.setConsentGate((async (owner: string) => { asked.push(owner); return value; }) as never);
        expect(setup.processor.hasConsentGate()).toBe(true);
        await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
        expect(asked).toEqual([setup.owner]);
        expect(setup.calls()).toBe(0);
        expect(await setup.ledger.balanceOf(setup.owner)).toBe(40);
        expect((await setup.repository.getById(setup.op.operationId))?.status).toBe('failed');
      });
    }

    for (const [label, value] of MX3_TRUTHY) {
      it(`MX6: record allowed ${label} (truthy non-boolean) through the index gate → failed and refunded, provider 0`, async () => {
        const setup = await queued(readingType);
        const records = new ScriptedConsentStore().put(setup.owner, { allowed: value as never });
        setup.processor.setConsentGate(indexGate(records));
        await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
        expect(records.reads).toBe(1);
        expect(setup.calls()).toBe(0);
        expect(await setup.ledger.balanceOf(setup.owner)).toBe(40);
        expect((await setup.repository.getById(setup.op.operationId))?.status).toBe('failed');
      });
    }

    it('MX6 control: record allowed true → provider exactly once; record allowed false → failed and refunded, provider 0', async () => {
      const allowed = await queued(readingType);
      const allowRecords = new ScriptedConsentStore().put(allowed.owner, { allowed: true });
      allowed.processor.setConsentGate(indexGate(allowRecords));
      await expect(allowed.processor.process(allowed.op.operationId)).resolves.toBe(ALLOWED_OUTCOME[readingType]);
      expect(allowed.calls()).toBe(1);
      expect(allowRecords.reads).toBe(1);
      const refused = await queued(readingType);
      const refuseRecords = new ScriptedConsentStore().put(refused.owner, { allowed: false });
      refused.processor.setConsentGate(indexGate(refuseRecords));
      await expect(refused.processor.process(refused.op.operationId)).resolves.toBe('failed');
      expect(refuseRecords.reads).toBe(1);
      expect(refused.calls()).toBe(0);
      expect(await refused.ledger.balanceOf(refused.owner)).toBe(40);
    });

    it('MX3 control: exactly true → provider once; exactly false → failed, provider 0', async () => {
      const allowed = await queued(readingType);
      allowed.processor.setConsentGate(async () => true);
      await expect(allowed.processor.process(allowed.op.operationId)).resolves.toBe(ALLOWED_OUTCOME[readingType]);
      expect(allowed.calls()).toBe(1);
      const refused = await queued(readingType);
      refused.processor.setConsentGate(async () => false);
      await expect(refused.processor.process(refused.op.operationId)).resolves.toBe('failed');
      expect(refused.calls()).toBe(0);
      expect(await refused.ledger.balanceOf(refused.owner)).toBe(40);
    });

    it('a non-function gate slipped in through the constructor never allows: retryable failure, provider 0', async () => {
      const base = await queued(readingType);
      let forgedCalls = 0;
      // Same wiring as `queued`, plus a forged non-callable 17th constructor argument.
      const forged = new ReadingProcessor(
        base.repository,
        base.flow,
        base.stagedRepository,
        base.stagedImages,
        base.results,
        { async handle() { forgedCalls += 1; return { status: 'ok' }; } },
        base.clock,
        undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
        { allow: true } as never,
      );
      expect(forged.hasConsentGate()).toBe(false);
      const error = await forged.process(base.op.operationId).then(() => null, (e: unknown) => e);
      expect(error).toBeInstanceOf(ReadingWorkerFailure);
      expect((error as ReadingWorkerFailure).retryable).toBe(true);
      // MX4 — observability contract: the fixed safe code (logged as errorCode by
      // logWorkerFailure), never a generic TypeError code such as `gate_is_not_a_function`.
      expect((error as ReadingWorkerFailure).safeCode).toBe(AI_CONSENT_GATE_INVALID);
      expect(forgedCalls).toBe(0);
      expect(base.calls()).toBe(0);
      expect((await base.repository.getById(base.op.operationId))?.status).toBe('processing');
    });
  });
}

describe('soulmate worker consent before a provider call', () => {
  it('valid record → completed, provider called (positive)', async () => {
    const h = soulmate();
    const records = new ScriptedConsentStore().put(h.owner);
    h.processor.setConsentGate(indexGate(records));
    const op = await h.createDurable('consent-sm-ok-01');
    expect(await h.processor.process(op.operationId)).toBe('completed');
    // Two provider stages: soulmate_draw + soulmate_interpretation, one call each.
    expect(h.providerCalls()).toBe(2);
    expect(records.reads).toBe(1);
    expect((await h.repository.getById(op.operationId))?.status).toBe('ready');
  });

  for (const [label, record] of [
    ['no record', null],
    ['withdrawn', { allowed: false, updatedAtMs: 2 }],
    ['wrong textVersion', { textVersion: '2000-01-01' }],
    ['owner mismatch', { ownerUid: identityKeyFromSubject('someone-else') }],
  ] as Array<[string, Partial<AiConsentRecord> | null]>) {
    it(`${label} → failed, provider 0`, async () => {
      const h = soulmate();
      const records = new ScriptedConsentStore();
      if (record) records.put(h.owner, record);
      h.processor.setConsentGate(indexGate(records));
      const op = await h.createDurable(`consent-sm-${label.replace(/\s/g, '-')}`);
      expect(await h.processor.process(op.operationId)).toBe('failed');
      expect(h.providerCalls()).toBe(0);
      expect((await h.repository.getById(op.operationId))?.status).toBe('failed');
    });
  }

  it('the installed gate is consulted with the operation owner: gate false → failed, provider 0', async () => {
    const h = soulmate();
    const asked: string[] = [];
    h.processor.setConsentGate(async (owner) => { asked.push(owner); return false; });
    const op = await h.createDurable('consent-sm-gate-false');
    expect(await h.processor.process(op.operationId)).toBe('failed');
    expect(asked).toEqual([h.owner]);
    expect(h.providerCalls()).toBe(0);
  });

  for (const [label, value] of MX3_TRUTHY) {
    it(`MX3: gate resolves a truthy non-boolean (${label}) → not authorised: failed, provider 0`, async () => {
      const h = soulmate();
      const asked: string[] = [];
      h.processor.setConsentGate((async (owner: string) => { asked.push(owner); return value; }) as never);
      expect(h.processor.hasConsentGate()).toBe(true);
      const op = await h.createDurable(`consent-sm-mx3-${label.replace(/[^a-z0-9]/gi, 'x')}`);
      expect(await h.processor.process(op.operationId)).toBe('failed');
      expect(asked).toEqual([h.owner]);
      expect(h.providerCalls()).toBe(0);
      expect((await h.repository.getById(op.operationId))?.status).toBe('failed');
    });
  }

  for (const [label, value] of MX3_TRUTHY) {
    it(`MX6: record allowed ${label} (truthy non-boolean) through the index gate → failed, provider 0`, async () => {
      const h = soulmate();
      const records = new ScriptedConsentStore().put(h.owner, { allowed: value as never });
      h.processor.setConsentGate(indexGate(records));
      const op = await h.createDurable(`consent-sm-mx6-${label.replace(/[^a-z0-9]/gi, 'x')}`);
      expect(await h.processor.process(op.operationId)).toBe('failed');
      expect(records.reads).toBe(1);
      expect(h.providerCalls()).toBe(0);
      expect((await h.repository.getById(op.operationId))?.status).toBe('failed');
    });
  }

  it('MX4: a non-function gate slipped in through the constructor never allows: retryable failure with the fixed safe code, provider 0', async () => {
    const h = soulmate({ allow: true });
    expect(h.processor.hasConsentGate()).toBe(false);
    const op = await h.createDurable('consent-sm-forged-gate');
    const error = await h.processor.process(op.operationId).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ReadingWorkerFailure);
    expect((error as ReadingWorkerFailure).retryable).toBe(true);
    // Observability contract: the fixed code, never a generic TypeError code.
    expect((error as ReadingWorkerFailure).safeCode).toBe(AI_CONSENT_GATE_INVALID);
    expect(h.providerCalls()).toBe(0);
    expect((await h.repository.getById(op.operationId))?.status).toBe('processing');
  });

  it('MX3 control: exactly true → completed (provider 2 stages); exactly false → failed, provider 0', async () => {
    const allowed = soulmate();
    allowed.processor.setConsentGate(async () => true);
    const first = await allowed.createDurable('consent-sm-mx3-true');
    expect(await allowed.processor.process(first.operationId)).toBe('completed');
    expect(allowed.providerCalls()).toBe(2);
    const refused = soulmate();
    refused.processor.setConsentGate(async () => false);
    const second = await refused.createDurable('consent-sm-mx3-false');
    expect(await refused.processor.process(second.operationId)).toBe('failed');
    expect(refused.providerCalls()).toBe(0);
  });

  it('withdrawn after a completed reading → the next operation gets provider 0', async () => {
    const h = soulmate();
    const records = new ScriptedConsentStore().put(h.owner);
    h.processor.setConsentGate(indexGate(records));
    const first = await h.createDurable('consent-sm-seq-01');
    expect(await h.processor.process(first.operationId)).toBe('completed');
    const afterFirst = h.providerCalls();
    records.put(h.owner, { allowed: false, updatedAtMs: 9 });
    const second = await h.createDurable('consent-sm-seq-02');
    expect(await h.processor.process(second.operationId)).toBe('failed');
    expect(h.providerCalls()).toBe(afterFirst);
  });

  it('store read error → retryable worker failure, provider 0', async () => {
    const h = soulmate();
    const records = new ScriptedConsentStore().put(h.owner);
    records.failRead = true;
    h.processor.setConsentGate(indexGate(records));
    const op = await h.createDurable('consent-sm-err-01');
    const error = await h.processor.process(op.operationId).then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(ReadingWorkerFailure);
    expect((error as ReadingWorkerFailure).retryable).toBe(true);
    expect(h.providerCalls()).toBe(0);
  });
});

/**
 * D-104 — the shared record rule used by BOTH real gates: the route gate
 * (refuseWithoutThirdPartyConsent, owner = request identity) and the worker gate
 * (wireAiConsent, owner = stored operation owner). Pure function, no store.
 */
describe('consentAllowsTransfer — the shared server-record rule (unit, D-104)', () => {
  const owner = identityKeyFromSubject('consent-unit-owner');
  const other = identityKeyFromSubject('consent-unit-other');
  const record = (patch: Record<string, unknown> = {}) =>
    ({ ownerUid: owner, allowed: true, textVersion: AI_CONSENT_TEXT_VERSION, updatedAtMs: 1, ...patch }) as unknown as AiConsentRecord;

  it("MX6: allowed must be exactly the boolean true (1, 'true', {}, false, undefined, null, 0, '' → refused; true → allowed)", () => {
    for (const value of [1, 'true', {}, false, undefined, null, 0, '']) {
      expect(consentAllowsTransfer(record({ allowed: value }), owner)).toBe(false);
    }
    expect(consentAllowsTransfer(record(), owner)).toBe(true);
  });

  it('MX5: a record owned by another user never authorises, even when allowed and current', () => {
    expect(consentAllowsTransfer(record({ ownerUid: other }), owner)).toBe(false);
    expect(consentAllowsTransfer(record(), other)).toBe(false);
    expect(consentAllowsTransfer(record({ ownerUid: other }), other)).toBe(true);
  });

  it('no record, or a wrong / missing text version, never authorises', () => {
    expect(consentAllowsTransfer(null, owner)).toBe(false);
    expect(consentAllowsTransfer(record({ textVersion: '2000-01-01' }), owner)).toBe(false);
    expect(consentAllowsTransfer(record({ textVersion: undefined }), owner)).toBe(false);
  });
});
