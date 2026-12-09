/**
 * G10F-CONSENT-HARDENING (F1 + F2) — startup and wiring.
 *  - F1: production / staging never get a memory consent store; without a
 *    durable store buildServer refuses to start (`ai_consent_store_unavailable`).
 *    Development / test keep the memory store.
 *  - F2: a locked buildServer refuses without a valid store, NODE_ENV=test does
 *    not weaken it, the consent store is bound per Fastify instance (no module
 *    global, no leak, no reset), and index.ts wires the real chain.
 *  - D-102 S3: index.ts delegates the consent wiring to wireAiConsent
 *    (privacy/ai-consent-wiring.ts); source-level checks pin index.ts and the
 *    helper, behavioural tests exercise the real helper.
 * Fakes only (in-memory document store, fake consent stores, counting fetch).
 * No network, no Firestore. Not production evidence.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildServer } from '../src/server.js';
import type { AppConfig } from '../src/config.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { ReadingProcessor } from '../src/reading/reading-processor.js';
import {
  AI_CONSENT_TEXT_VERSION,
  MemoryAiConsentRecords,
  createAiConsentRecordsForEnv,
  isDurableAiConsentStore,
  type AiConsentRecord,
  type AiConsentRecords,
} from '../src/privacy/ai-consent-record.js';
import {
  AI_CONSENT_STORE_UNAVAILABLE,
  AI_CONSENT_WORKER_GATE_MISSING,
  AiConsentStartupError,
  aiConsentBindingOf,
  bindAiConsentToServer,
  refuseWithoutThirdPartyConsent,
} from '../src/privacy/third-party-consent.js';
import { identityKeyFromOpaqueToken, identityKeyFromSubject } from '../src/auth/identity.js';
import { StaticAppCheckVerifier } from '../src/auth/app-check.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import type { BuildOptions } from '../src/server.js';
import { registerAiRoutes } from '../src/routes/ai.js';
import { AiProxyService } from '../src/ai/service.js';
import { wireAiConsent } from '../src/privacy/ai-consent-wiring.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingStagedImageService } from '../src/reading/operation-staged-image-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { ReadingResultRepository } from '../src/reading/reading-result-repository.js';
import { GemLedger } from '../src/reading/gem-ledger.js';
import { provisionalGemCostPolicy } from '../src/reading/gem-cost-policy.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import type { ServerClock } from '../src/reading/clock.js';
import { appCheckHeader, authHeader, createFakePremiumAckTimer, fakeJpeg, jsonResponse, testConfig } from './helpers.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

/** buildServer with in-memory side stores and a fake ack timer (no real interval). */
function build(options: BuildOptions) {
  return buildServer({
    logger: false,
    appCheck: new StaticAppCheckVerifier('good-token'),
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    premiumAckTimer: createFakePremiumAckTimer().scheduler,
    ...options,
  });
}

let chatSeq = 0;
/** A chat body with a unique message, so the duplicate-request guard never interferes. */
function chat() {
  chatSeq += 1;
  return { operation: 'chat', model: 'gpt-4o', payload: { userMessage: `Merhaba, bugun nasilsin? ${chatSeq}`, priorUser: [] } };
}

function productionConfig(): AppConfig {
  return testConfig({ APP_ENV: 'production', FIREBASE_PROJECT_ID: '' });
}
function stagingConfig(): AppConfig {
  return testConfig({ APP_ENV: 'staging', FIREBASE_PROJECT_ID: '' });
}

/** Durable-shaped fake (not the memory class): rows by owner key, read counter. */
class FakeConsentStore implements AiConsentRecords {
  rows = new Map<string, AiConsentRecord>();
  reads = 0;
  async get(ownerUid: string): Promise<AiConsentRecord | null> {
    this.reads += 1;
    return this.rows.get(ownerUid) ?? null;
  }
  async save(record: AiConsentRecord): Promise<void> {
    this.rows.set(record.ownerUid, record);
  }
  allow(ownerUid: string): this {
    this.rows.set(ownerUid, { ownerUid, allowed: true, textVersion: AI_CONSENT_TEXT_VERSION, updatedAtMs: 1 });
    return this;
  }
}

function countingFetch() {
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return jsonResponse({ choices: [{ message: { content: 'Sakin bir yansima.' } }] });
  };
  return { fetchImpl, calls: () => calls };
}

/**
 * A REAL ReadingProcessor (not a stub of hasConsentGate). Its constructor only
 * stores its arguments; buildServer never calls the worker at startup, so the
 * dependencies are inert placeholders (never reached in these tests).
 */
function realProcessor(): ReadingProcessor {
  const inert = {} as never;
  return new ReadingProcessor(inert, inert, inert, inert, inert, inert, inert);
}

async function startupError(promise: Promise<unknown>): Promise<AiConsentStartupError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(AiConsentStartupError);
    return error as AiConsentStartupError;
  }
  throw new Error('expected buildServer to refuse');
}

describe('F1 — createAiConsentRecordsForEnv', () => {
  it('production + firestore null → no store (never a memory store)', () => {
    expect(createAiConsentRecordsForEnv(productionConfig(), null)).toBeNull();
  });

  it('staging + firestore null → no store (never a memory store)', () => {
    expect(createAiConsentRecordsForEnv(stagingConfig(), null)).toBeNull();
  });

  it('production + NODE_ENV=test + firestore null → still no store', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(createAiConsentRecordsForEnv(productionConfig(), null)).toBeNull();
  });

  it('production + a store whose construction throws → no store', () => {
    const broken = { collection() { throw new Error('ctor_failed'); } } as unknown as FirestoreLike;
    expect(createAiConsentRecordsForEnv(productionConfig(), broken)).toBeNull();
  });

  it('production + firestore → the durable Firestore-backed store', async () => {
    const store = new MemoryDocumentStore();
    const records = createAiConsentRecordsForEnv(productionConfig(), store as unknown as FirestoreLike);
    expect(records).not.toBeNull();
    expect(records).not.toBeInstanceOf(MemoryAiConsentRecords);
    expect(isDurableAiConsentStore(records)).toBe(true);
    expect(await records!.get('owner-x')).toBeNull();
  });

  it('development + firestore null → memory store kept (legitimate dev behaviour)', () => {
    const records = createAiConsentRecordsForEnv(testConfig(), null);
    expect(records).toBeInstanceOf(MemoryAiConsentRecords);
  });

  it('development + NODE_ENV=test + firestore null → memory store kept', () => {
    vi.stubEnv('NODE_ENV', 'test');
    expect(createAiConsentRecordsForEnv(testConfig(), null)).toBeInstanceOf(MemoryAiConsentRecords);
  });

  it('isDurableAiConsentStore refuses missing, malformed and memory stores', () => {
    expect(isDurableAiConsentStore(undefined)).toBe(false);
    expect(isDurableAiConsentStore(null)).toBe(false);
    expect(isDurableAiConsentStore({ get: async () => null })).toBe(false);
    expect(isDurableAiConsentStore(new MemoryAiConsentRecords())).toBe(false);
    expect(isDurableAiConsentStore(new FakeConsentStore())).toBe(true);
  });
});

describe('F1/F2 — buildServer refuses a locked start without a durable consent store', () => {
  for (const [label, make] of [['production', productionConfig], ['staging', stagingConfig]] as const) {
    for (const nodeEnv of ['production', 'test'] as const) {
      it(`${label} + NODE_ENV=${nodeEnv} + no store → ai_consent_store_unavailable`, async () => {
        vi.stubEnv('NODE_ENV', nodeEnv);
        const error = await startupError(build({ config: make(), logger: false }));
        expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
        expect(error.message).toBe(AI_CONSENT_STORE_UNAVAILABLE);
      });

      it(`${label} + NODE_ENV=${nodeEnv} + memory store → refused (memory never accepted locked)`, async () => {
        vi.stubEnv('NODE_ENV', nodeEnv);
        const error = await startupError(build({
          config: make(), logger: false, aiConsentRecords: new MemoryAiConsentRecords(),
        }));
        expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
      });
    }

    it(`${label} + the index.ts chain with firestore null → refused (F1 end to end)`, async () => {
      const config = make();
      const records = createAiConsentRecordsForEnv(config, null);
      const error = await startupError(build({ config, logger: false, aiConsentRecords: records ?? undefined }));
      expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
    });

    it(`${label} + malformed store → refused`, async () => {
      const error = await startupError(build({
        config: make(), logger: false,
        aiConsentRecords: { get: async () => null } as unknown as AiConsentRecords,
      }));
      expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
    });

    it(`${label} + durable store but worker without consent gate → ai_consent_worker_gate_missing`, async () => {
      const processor = { hasConsentGate: () => false } as unknown as ReadingProcessor;
      const error = await startupError(build({
        config: make(), logger: false, aiConsentRecords: new FakeConsentStore(), readingProcessor: processor,
      }));
      expect(error.code).toBe(AI_CONSENT_WORKER_GATE_MISSING);
    });

    it(`${label} + valid durable store (+ gated worker) → normal start, consent route registered`, async () => {
      const processor = { hasConsentGate: () => true } as unknown as ReadingProcessor;
      const store = new FakeConsentStore();
      const app = await build({ config: make(), logger: false, aiConsentRecords: store, readingProcessor: processor });
      await app.ready();
      expect(aiConsentBindingOf(app)).toEqual({ records: store, locked: true });
      expect(app.hasRoute({ method: 'POST', url: '/v1/privacy/ai-consent' })).toBe(true);
      await app.close();
    });

    it(`${label} + valid durable store + NO worker (readingProcessor undefined) → starts (no worker is not "worker without gate")`, async () => {
      const store = new FakeConsentStore();
      const app = await build({ config: make(), logger: false, aiConsentRecords: store, readingProcessor: undefined });
      await app.ready();
      expect(aiConsentBindingOf(app)).toEqual({ records: store, locked: true });
      await app.close();
    });

    it(`${label} + valid durable store + real ReadingProcessor without setConsentGate → ai_consent_worker_gate_missing`, async () => {
      const processor = realProcessor();
      expect(processor.hasConsentGate()).toBe(false);
      const error = await startupError(build({
        config: make(), logger: false, aiConsentRecords: new FakeConsentStore(), readingProcessor: processor,
      }));
      expect(error.code).toBe(AI_CONSENT_WORKER_GATE_MISSING);
      expect(error.message).toBe(AI_CONSENT_WORKER_GATE_MISSING);
    });

    it(`${label} + valid durable store + real ReadingProcessor after setConsentGate → starts`, async () => {
      const processor = realProcessor();
      processor.setConsentGate(async () => false);
      expect(processor.hasConsentGate()).toBe(true);
      const store = new FakeConsentStore();
      const app = await build({ config: make(), logger: false, aiConsentRecords: store, readingProcessor: processor });
      await app.ready();
      expect(aiConsentBindingOf(app)).toEqual({ records: store, locked: true });
      await app.close();
    });

    it(`${label} + no store + real ReadingProcessor without gate → the store check comes first (ai_consent_store_unavailable)`, async () => {
      const error = await startupError(build({ config: make(), logger: false, readingProcessor: realProcessor() }));
      expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
    });

    it(`locked positive start control (in-process substitute for the index.ts child): ${label} + local fake durable store + gated real worker → listens on loopback`, async () => {
      const processor = realProcessor();
      processor.setConsentGate(async () => false);
      const store = new FakeConsentStore();
      const app = await build({ config: make(), logger: false, aiConsentRecords: store, readingProcessor: processor });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      expect(typeof address === 'object' && address !== null ? address.port : 0).toBeGreaterThan(0);
      expect(aiConsentBindingOf(app)).toEqual({ records: store, locked: true });
      expect(app.hasRoute({ method: 'POST', url: '/v1/privacy/ai-consent' })).toBe(true);
      await app.close();
    });

    it(`${label} + the index.ts chain with a firestore → normal start on the Firestore-backed store`, async () => {
      const config = make();
      const records = createAiConsentRecordsForEnv(config, new MemoryDocumentStore() as unknown as FirestoreLike);
      const app = await build({ config, logger: false, aiConsentRecords: records ?? undefined });
      expect(aiConsentBindingOf(app)?.records).toBe(records);
      await app.close();
    });
  }

  it('the startup refusal error carries only the fixed code (no value, no stack data in message)', async () => {
    const error = await startupError(build({ config: productionConfig(), logger: false }));
    expect(error.message).toBe(AI_CONSENT_STORE_UNAVAILABLE);
    expect(error.name).toBe('AiConsentStartupError');
    expect(error.message).not.toMatch(/sk-|Bearer|firebase|project/i);
  });
});

describe('development / test keep the existing behaviour', () => {
  it('development + no store starts; legacy header rule applies (NODE_ENV=test: allowed, "0": refused)', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const provider = countingFetch();
    const app = await build({ config: testConfig(), fetchImpl: provider.fetchImpl, logger: false });
    expect(aiConsentBindingOf(app)).toEqual({ records: null, locked: false });
    const allowed = await app.inject({
      method: 'POST', url: '/v1/ai/complete', headers: { ...authHeader(), ...appCheckHeader('good-token'), 'idempotency-key': 'or-dev-legacy-0001' }, payload: chat(),
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json().success).toBe(true);
    expect(provider.calls()).toBe(1);
    const refused = await app.inject({
      method: 'POST', url: '/v1/ai/complete',
      headers: { ...authHeader(), ...appCheckHeader('good-token'), 'idempotency-key': 'or-dev-legacy-0002', 'x-oracly-ai-consent': '0' }, payload: chat(),
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.code).toBe('forbidden');
    expect(provider.calls()).toBe(1);
    await app.close();
  });

  it('development + memory store starts; the store decides (no record → 403, provider 0)', async () => {
    const provider = countingFetch();
    const app = await build({
      config: testConfig(), fetchImpl: provider.fetchImpl, logger: false, aiConsentRecords: new MemoryAiConsentRecords(),
    });
    const res = await app.inject({
      method: 'POST', url: '/v1/ai/complete',
      headers: { ...authHeader(), ...appCheckHeader('good-token'), 'idempotency-key': 'or-dev-memory-0001', 'x-oracly-ai-consent': '1' }, payload: chat(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ai_consent_required');
    expect(provider.calls()).toBe(0);
    await app.close();
  });
});

describe('F2 — per-instance binding: no leak, no reset', () => {
  const ownerA = identityKeyFromOpaqueToken('user-access-token');

  async function ask(app: Awaited<ReturnType<typeof buildServer>>, key: string) {
    return app.inject({
      method: 'POST', url: '/v1/ai/complete', headers: { ...authHeader(), ...appCheckHeader('good-token'), 'idempotency-key': key }, payload: chat(),
    });
  }

  it('two instances with different stores stay isolated; a third build and a close change nothing', async () => {
    const providerA = countingFetch();
    const providerB = countingFetch();
    const storeA = new FakeConsentStore().allow(ownerA);
    const storeB = new FakeConsentStore();
    const appA = await build({ config: testConfig(), fetchImpl: providerA.fetchImpl, logger: false, aiConsentRecords: storeA });
    const appB = await build({ config: testConfig(), fetchImpl: providerB.fetchImpl, logger: false, aiConsentRecords: storeB });
    expect(aiConsentBindingOf(appA)?.records).toBe(storeA);
    expect(aiConsentBindingOf(appB)?.records).toBe(storeB);

    const a1 = await ask(appA, 'or-iso-a-00001');
    expect(a1.statusCode).toBe(200);
    expect(providerA.calls()).toBe(1);
    const b1 = await ask(appB, 'or-iso-b-00001');
    expect(b1.statusCode).toBe(403);
    expect(b1.json().error.code).toBe('ai_consent_required');
    expect(providerB.calls()).toBe(0);
    // Each instance read only its own store.
    expect(storeA.reads).toBe(1);
    expect(storeB.reads).toBe(1);

    // A third instance (no store) must not reset A or B.
    const appC = await build({ config: testConfig(), logger: false });
    expect(aiConsentBindingOf(appC)?.records).toBeNull();
    expect(aiConsentBindingOf(appA)?.records).toBe(storeA);
    expect(aiConsentBindingOf(appB)?.records).toBe(storeB);
    const a2 = await ask(appA, 'or-iso-a-00002');
    expect(a2.statusCode).toBe(200);
    expect(providerA.calls()).toBe(2);
    const b2 = await ask(appB, 'or-iso-b-00002');
    expect(b2.statusCode).toBe(403);
    expect(providerB.calls()).toBe(0);

    // Closing B leaves A bound to its own store.
    await appB.close();
    await appC.close();
    const a3 = await ask(appA, 'or-iso-a-00003');
    expect(a3.statusCode).toBe(200);
    expect(storeA.reads).toBe(3);
    expect(storeB.reads).toBe(2);
    await appA.close();
  });

  it('a locked and a dev instance built side by side keep their own bindings', async () => {
    const dev = await build({ config: testConfig(), logger: false });
    const lockedStore = new FakeConsentStore();
    const locked = await build({ config: productionConfig(), logger: false, aiConsentRecords: lockedStore });
    expect(aiConsentBindingOf(dev)).toEqual({ records: null, locked: false });
    expect(aiConsentBindingOf(locked)).toEqual({ records: lockedStore, locked: true });
    await dev.close();
    await locked.close();
  });

  it('the binding cannot be replaced on the same instance', async () => {
    const app = Fastify();
    bindAiConsentToServer(app, { records: new FakeConsentStore(), locked: true });
    expect(() => bindAiConsentToServer(app, { records: null, locked: false })).toThrow('ai_consent_binding_already_set');
    expect(aiConsentBindingOf(app)?.locked).toBe(true);
    await app.close();
  });

  it('the bound binding is immutable: code holding the instance cannot switch it to the header path (M17)', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const provider = countingFetch();
    const store = new FakeConsentStore(); // no record for anyone
    const app = await build({ config: testConfig(), fetchImpl: provider.fetchImpl, logger: false, aiConsentRecords: store });
    const other = await build({ config: testConfig(), logger: false, aiConsentRecords: new FakeConsentStore() });
    const binding = aiConsentBindingOf(app)!;
    // Each instance holds its own binding object.
    expect(aiConsentBindingOf(other)).not.toBe(binding);
    expect(Object.isFrozen(binding)).toBe(true);
    const mutable = binding as { records: AiConsentRecords | null; locked: boolean };
    // Without the store, dev + NODE_ENV=test would fall back to the lenient header rule.
    expect(() => { mutable.records = null; }).toThrow(TypeError);
    expect(() => { mutable.locked = true; }).toThrow(TypeError);
    expect(Reflect.set(mutable, 'records', null)).toBe(false);
    expect(Reflect.defineProperty(mutable, 'records', { value: null })).toBe(false);
    expect(Reflect.deleteProperty(mutable, 'records')).toBe(false);
    expect(aiConsentBindingOf(app)).toEqual({ records: store, locked: false });
    expect(aiConsentBindingOf(app)?.records).toBe(store);
    // The decision is unchanged: the store still decides, the forged header does not.
    const res = await app.inject({
      method: 'POST', url: '/v1/ai/complete',
      headers: { ...authHeader(), ...appCheckHeader('good-token'), 'idempotency-key': 'or-frozen-bind-001', 'x-oracly-ai-consent': '1' },
      payload: chat(),
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('ai_consent_required');
    expect(provider.calls()).toBe(0);
    expect(store.reads).toBe(1);
    await other.close();
    await app.close();
  });

  it('an unbound instance fails closed, even with a forged header', async () => {
    const app = Fastify();
    const sent: number[] = [];
    const codes: string[] = [];
    const reply = {
      code(status: number) { sent.push(status); return this; },
      async send(body: { error?: { code?: string } }) { codes.push(body.error?.code ?? ''); },
    };
    const request = { identityKey: 'owner-a', headers: { 'x-oracly-ai-consent': '1' }, server: app };
    expect(await refuseWithoutThirdPartyConsent(request as never, reply as never)).toBe(true);
    expect(await refuseWithoutThirdPartyConsent({ ...request, server: undefined } as never, reply as never)).toBe(true);
    expect(sent).toEqual([403, 403]);
    expect(codes).toEqual(['ai_consent_required', 'ai_consent_required']);
    await app.close();
  });

  /**
   * D-101 M18(b) — the only way to get an UNBOUND gated route in the real call
   * chain is a real route module registered on a root Fastify instance that
   * buildServer never built (a plugin child of a built instance, or a route
   * added to it after buildServer returned, inherits that instance's binding).
   * Real registerAiRoutes + real AiProxyService with a counting fetch; no stub
   * of the consent function. Development + NODE_ENV=test is the most lenient
   * case: with a binding of records=null the forged header would be accepted.
   */
  it('M18(b): A bound to an ALLOWING store; an unbound root instance + forged header → 403, provider 0, A\'s store not read', async () => {
    vi.stubEnv('NODE_ENV', 'test');
    const providerA = countingFetch();
    const storeA = new FakeConsentStore().allow(ownerA);
    const appA = await build({ config: testConfig(), fetchImpl: providerA.fetchImpl, logger: false, aiConsentRecords: storeA });

    const providerU = countingFetch();
    const config = testConfig();
    const unbound = Fastify();
    await registerAiRoutes(unbound, config, new AiProxyService(config, providerU.fetchImpl), {
      appCheck: new StaticAppCheckVerifier('good-token'),
      sharedWindowStore: new MemorySharedWindowStore(),
      responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    });
    await unbound.ready();
    expect(aiConsentBindingOf(unbound)).toBeNull();
    expect(aiConsentBindingOf(appA)?.records).toBe(storeA);

    const forged = await unbound.inject({
      method: 'POST',
      url: '/v1/ai/complete',
      headers: { ...authHeader(), ...appCheckHeader('good-token'), 'idempotency-key': 'or-unbound-forged-01', 'x-oracly-ai-consent': '1' },
      payload: chat(),
    });
    expect(forged.statusCode).toBe(403);
    expect(forged.json().error.code).toBe('ai_consent_required');
    expect(providerU.calls()).toBe(0);
    expect(providerA.calls()).toBe(0);
    // The unbound instance never consults another instance's store.
    expect(storeA.reads).toBe(0);

    // Control: A itself still allows the same owner (its own store, one read).
    const a1 = await ask(appA, 'or-unbound-ctrl-001');
    expect(a1.statusCode).toBe(200);
    expect(providerA.calls()).toBe(1);
    expect(storeA.reads).toBe(1);
    expect(providerU.calls()).toBe(0);
    await unbound.close();
    await appA.close();
  });

  it('a locked binding without a store refuses the header path (defence in depth)', async () => {
    const app = Fastify();
    bindAiConsentToServer(app, { records: null, locked: true });
    const sent: number[] = [];
    const reply = {
      code(status: number) { sent.push(status); return this; },
      async send() {},
    };
    vi.stubEnv('NODE_ENV', 'test');
    const request = { identityKey: 'owner-a', headers: { 'x-oracly-ai-consent': '1' }, server: app };
    expect(await refuseWithoutThirdPartyConsent(request as never, reply as never)).toBe(true);
    expect(sent).toEqual([403]);
    await app.close();
  });
});

/** backend/src *.ts files, posix paths relative to src. */
function backendSrcTypeScript(): Map<string, string> {
  const root = fileURLToPath(new URL('../src/', import.meta.url));
  const out = new Map<string, string>();
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.ts')) {
        out.set(relative(root, full).split(sep).join('/'), readFileSync(full, 'utf8'));
      }
    }
  };
  walk(root);
  return out;
}

function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
}

/** The raw text between `open` and its balanced closing parenthesis. */
function callArgument(source: string, open: string): string {
  const start = source.indexOf(open) + open.length;
  let depth = 1;
  for (let i = start; i < source.length; i += 1) {
    if (source[i] === '(') depth += 1;
    else if (source[i] === ')') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i);
    }
  }
  throw new Error('unbalanced call');
}

/**
 * D-102 S3 — the wiring lives in privacy/ai-consent-wiring.ts (wireAiConsent);
 * index.ts calls it once, before its single literal buildServer call, and
 * hands the returned store and the same processor to buildServer.
 */
describe('index.ts real wiring chain (source level)', () => {
  const index = stripComments(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8'));
  const wiring = stripComments(readFileSync(new URL('../src/privacy/ai-consent-wiring.ts', import.meta.url), 'utf8'));

  it('index.ts builds the consent store only through wireAiConsent, from the wiring Firestore and the served processor', () => {
    expect(index).toMatch(/import \{ wireAiConsent \} from '\.\/privacy\/ai-consent-wiring\.js';/);
    expect(index.match(/\bwireAiConsent\(/g)).toEqual(['wireAiConsent(']);
    expect(index).toMatch(/const aiConsentRecords = wireAiConsent\(config, readingWiring\.firestore, readingProcessor\);/);
    // No second store, no memory store, no second (replacing) gate in index.ts.
    expect(index).not.toMatch(/\bcreateAiConsentRecords(?:ForEnv)?\(/);
    expect(index).not.toMatch(/MemoryAiConsentRecords/);
    expect(index).not.toMatch(/setConsentGate/);
    expect(index).not.toMatch(/consentAllowsTransfer/);
    // Each binding is assigned exactly once (no later reassignment of store or processor).
    expect(index.match(/\baiConsentRecords\s*=/g)).toEqual(['aiConsentRecords =']);
    expect(index.match(/\breadingProcessor\s*=/g)).toEqual(['readingProcessor =']);
  });

  it('wireAiConsent runs before the only buildServer call, which gets that store and the same processor', () => {
    expect(index.split('buildServer(').length - 1).toBe(1);
    const wireAt = index.indexOf('wireAiConsent(config');
    const buildAt = index.indexOf('buildServer(');
    expect(wireAt).toBeGreaterThan(-1);
    expect(wireAt).toBeLessThan(buildAt);
    const argument = index.slice(index.indexOf('buildServer({'));
    expect(argument).toMatch(/^buildServer\(\{\s*aiConsentRecords: aiConsentRecords \?\? undefined,/);
    const literal = callArgument(index, 'buildServer(');
    expect(literal.trimStart().startsWith('{')).toBe(true);
    expect(literal).not.toContain('...');
    expect(literal).toMatch(/\n\s*readingProcessor,\n/);
  });

  it('the helper builds the env-aware store, then installs the fail-closed gate on that same store, and returns it', () => {
    expect(wiring).toMatch(/export function wireAiConsent\(/);
    expect(wiring).toMatch(/const records = createAiConsentRecordsForEnv\(config, firestore\);/);
    expect(wiring).not.toMatch(/\bcreateAiConsentRecords\(/);
    expect(wiring).not.toMatch(/MemoryAiConsentRecords/);
    expect(wiring).not.toMatch(/process\.env|NODE_ENV|ORACLY_/);
    const createAt = wiring.indexOf('createAiConsentRecordsForEnv(config, firestore)');
    const gateAt = wiring.indexOf('processor?.setConsentGate(');
    const returnAt = wiring.indexOf('return records;');
    expect(createAt).toBeGreaterThan(-1);
    expect(gateAt).toBeGreaterThan(createAt);
    expect(returnAt).toBeGreaterThan(gateAt);
    const gate = wiring.slice(gateAt, returnAt);
    expect(gate).toMatch(/if \(!records\) return false;/);
    expect(gate).toMatch(/return consentAllowsTransfer\(await records\.get\(owner\), owner\);/);
    expect(wiring.match(/\bsetConsentGate\(/g)).toEqual(['setConsentGate(']);
  });

  it('src: only index.ts calls wireAiConsent', () => {
    const callers = [...backendSrcTypeScript()]
      .filter(([, text]) => /(?<!function\s)\bwireAiConsent\(/.test(stripComments(text)))
      .map(([name]) => name);
    expect(callers).toEqual(['index.ts']);
  });

  it('src has no module-global consent binding left', () => {
    const files = backendSrcTypeScript();
    for (const [name, text] of files) {
      const code = stripComments(text);
      expect(code, name).not.toMatch(/\bbindAiConsentRecords\b/);
      expect(code, name).not.toMatch(/\bactiveAiConsentRecords\b/);
      expect(code, name).not.toMatch(/boundConsentRecords/);
    }
    const consent = stripComments(files.get('privacy/third-party-consent.ts')!);
    expect(consent).not.toMatch(/^\s*let\s/m);
    expect(consent).not.toMatch(/^\s*var\s/m);
    const server = stripComments(files.get('server.ts')!);
    expect(server).toMatch(/bindAiConsentToServer\(app,/);
    expect(server).toMatch(/logSafe\(app\.log, 'error', startupProblem,/);
  });
});

/**
 * D-102 S3 — behavioural tests on the REAL wireAiConsent (the function index.ts
 * calls), with a REAL ReadingProcessor whose palm pipeline runs on an in-memory
 * FirestoreLike (MemoryDocumentStore) and a counting fake AI handler.
 * Evidence level: real helper + in-process buildServer. NOT the index.ts process
 * (a positive index.ts start is a separate QA-environment task) and NOT production.
 * Kills: M22 (gate not installed → hasConsentGate false / provider reached),
 * M21 (null store gate answers true → provider reached), M20 (old non-env factory
 * → memory store or a thrown construction error instead of null).
 */
class FixedClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

/** In-memory FirestoreLike that records every consent-row read path. */
class CountingDocs extends MemoryDocumentStore {
  consentReads: string[] = [];
  override read(path: string) {
    if (path.startsWith('aiConsentRecords/')) this.consentReads.push(path);
    return super.read(path);
  }
}

/** A queued, accelerated palm operation and a real (ungated) ReadingProcessor on `docs`. */
async function palmWorker(docs: MemoryDocumentStore, tag: string) {
  const clock = new FixedClock(Date.parse('2026-11-26T12:00:00Z'));
  const repository = new FirestoreReadingOperationRepository(docs);
  const operations = new ReadingOperationService(
    repository,
    clock,
    provisionalWaitPolicy({ coffee: 1000, palm: 1000, soulmate: 1000 }),
  );
  const owner = identityKeyFromSubject(`wire-${tag}-owner`);
  const ledger = new GemLedger(docs, clock, provisionalGemCostPolicy());
  await ledger.credit({ ownerUserId: owner, amount: 40, idempotencyKey: `wire-seed-${tag}` });
  const op = await operations.create({ ownerUserId: owner, readingType: 'palm', sourceRequestId: `wire-${tag}-01` });
  const stagedImages = new ReadingStagedImageService(
    new FirestoreReadingStagedImageRepository(docs),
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
    handSide: 'right',
  });
  await ledger.accelerate({ ownerUserId: owner, operationId: op.operationId, idempotencyKey: `wire-accel-${tag}` });
  let calls = 0;
  const processor = new ReadingProcessor(
    repository,
    new ReadingFlow(docs, clock, operations, ledger),
    new FirestoreReadingStagedImageRepository(docs),
    stagedImages,
    new ReadingResultRepository(docs),
    { async handle() { calls += 1; return { status: 'ok' }; } },
    clock,
  );
  return { repository, ledger, owner, op, processor, calls: () => calls };
}

function validRecord(owner: string): AiConsentRecord {
  return { ownerUid: owner, allowed: true, textVersion: AI_CONSENT_TEXT_VERSION, updatedAtMs: 1 };
}

describe('D-102 S3 — the real wireAiConsent (behavioural)', () => {
  for (const [label, make] of [['production', productionConfig], ['staging', stagingConfig]] as const) {
    it(`(a) ${label} + durable firestore-like + real ReadingProcessor → durable store, gate installed, the gate reads that store`, async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const docs = new CountingDocs();

      // Owner without a record → failed and refunded, provider 0.
      const none = await palmWorker(docs, `${label}-none`);
      expect(none.processor.hasConsentGate()).toBe(false);
      const records = wireAiConsent(make(), docs, none.processor);
      expect(records).not.toBeNull();
      expect(records).not.toBeInstanceOf(MemoryAiConsentRecords);
      expect(isDurableAiConsentStore(records)).toBe(true);
      expect(none.processor.hasConsentGate()).toBe(true);
      await expect(none.processor.process(none.op.operationId)).resolves.toBe('failed');
      expect(none.calls()).toBe(0);
      expect(await none.ledger.balanceOf(none.owner)).toBe(40);
      expect((await none.repository.getById(none.op.operationId))?.status).toBe('failed');
      expect(docs.consentReads).toEqual([`aiConsentRecords/${none.owner}`]);

      // Owner with a valid record (written through the returned store) → provider reached once.
      const ok = await palmWorker(docs, `${label}-ok`);
      const okRecords = wireAiConsent(make(), docs, ok.processor);
      expect(isDurableAiConsentStore(okRecords)).toBe(true);
      await okRecords!.save(validRecord(ok.owner));
      expect(ok.processor.hasConsentGate()).toBe(true);
      await expect(ok.processor.process(ok.op.operationId)).resolves.toBe('completed');
      expect(ok.calls()).toBe(1);
      expect((await ok.repository.getById(ok.op.operationId))?.status).toBe('ready');
      expect(docs.consentReads).toEqual([`aiConsentRecords/${none.owner}`, `aiConsentRecords/${ok.owner}`]);
      // The first owner was never allowed by the second owner's row.
      expect(none.calls()).toBe(0);
    });

    it(`(b) ${label} + firestore null → null store; the gate is still installed and answers false (failed, provider 0); start refused`, async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const setup = await palmWorker(new MemoryDocumentStore(), `${label}-null`);
      const records = wireAiConsent(make(), null, setup.processor);
      expect(records).toBeNull();
      expect(setup.processor.hasConsentGate()).toBe(true);
      await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
      expect(setup.calls()).toBe(0);
      expect(await setup.ledger.balanceOf(setup.owner)).toBe(40);
      expect((await setup.repository.getById(setup.op.operationId))?.status).toBe('failed');
      const error = await startupError(build({
        config: make(), logger: false, aiConsentRecords: records ?? undefined, readingProcessor: setup.processor,
      }));
      expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
    });

    it(`(M20) ${label} + a firestore whose store construction throws → null (no throw), gate answers false, start refused with the fixed code`, async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const broken = { collection() { throw new Error('ctor_failed'); } } as unknown as FirestoreLike;
      const setup = await palmWorker(new MemoryDocumentStore(), `${label}-broken`);
      let records: AiConsentRecords | null | undefined;
      expect(() => { records = wireAiConsent(make(), broken, setup.processor); }).not.toThrow();
      expect(records).toBeNull();
      expect(setup.processor.hasConsentGate()).toBe(true);
      await expect(setup.processor.process(setup.op.operationId)).resolves.toBe('failed');
      expect(setup.calls()).toBe(0);
      const error = await startupError(build({
        config: make(), logger: false, aiConsentRecords: records ?? undefined, readingProcessor: setup.processor,
      }));
      expect(error.code).toBe(AI_CONSENT_STORE_UNAVAILABLE);
      expect(error.message).not.toContain('ctor_failed');
    });

    it(`(c) in-process locked positive start: ${label} + wireAiConsent on a fake durable firestore-like → buildServer with that store and processor listens on loopback`, async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const docs = new CountingDocs();
      const setup = await palmWorker(docs, `${label}-start`);
      // Control: the same kind of processor without wireAiConsent is refused.
      const unwired = await palmWorker(docs, `${label}-unwired`);
      const control = await startupError(build({
        config: make(), logger: false, aiConsentRecords: new FakeConsentStore(), readingProcessor: unwired.processor,
      }));
      expect(control.code).toBe(AI_CONSENT_WORKER_GATE_MISSING);

      const records = wireAiConsent(make(), docs, setup.processor);
      const app = await build({
        config: make(), logger: false, aiConsentRecords: records ?? undefined, readingProcessor: setup.processor,
      });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const address = app.server.address();
      expect(typeof address === 'object' && address !== null ? address.port : 0).toBeGreaterThan(0);
      expect(aiConsentBindingOf(app)).toEqual({ records, locked: true });
      expect(aiConsentBindingOf(app)?.records).toBe(records);
      expect(app.hasRoute({ method: 'POST', url: '/v1/privacy/ai-consent' })).toBe(true);
      // Starting reads no consent row and calls no provider.
      expect(docs.consentReads).toEqual([]);
      expect(setup.calls()).toBe(0);
      await app.close();
    });
  }

  it('(c) development + firestore null → memory store + gate; the gate reads that store; buildServer starts with them', async () => {
    const docs = new MemoryDocumentStore();
    const none = await palmWorker(docs, 'dev-none');
    const records = wireAiConsent(testConfig(), null, none.processor);
    expect(records).toBeInstanceOf(MemoryAiConsentRecords);
    expect(none.processor.hasConsentGate()).toBe(true);
    await expect(none.processor.process(none.op.operationId)).resolves.toBe('failed');
    expect(none.calls()).toBe(0);

    const ok = await palmWorker(docs, 'dev-ok');
    const okRecords = wireAiConsent(testConfig(), null, ok.processor);
    expect(okRecords).toBeInstanceOf(MemoryAiConsentRecords);
    await okRecords!.save(validRecord(ok.owner));
    await expect(ok.processor.process(ok.op.operationId)).resolves.toBe('completed');
    expect(ok.calls()).toBe(1);
    // Each call builds its own memory store: the first store never saw the row.
    expect(await records!.get(ok.owner)).toBeNull();

    const app = await build({
      config: testConfig(), logger: false, aiConsentRecords: okRecords ?? undefined, readingProcessor: ok.processor,
    });
    await app.ready();
    expect(aiConsentBindingOf(app)).toEqual({ records: okRecords, locked: false });
    await app.close();
  });

  it('no processor (reading flow unwired) → the store is still returned, nothing else touched', () => {
    expect(wireAiConsent(productionConfig(), null, undefined)).toBeNull();
    const docs = new CountingDocs();
    expect(isDurableAiConsentStore(wireAiConsent(productionConfig(), docs, undefined))).toBe(true);
    expect(wireAiConsent(testConfig(), null, undefined)).toBeInstanceOf(MemoryAiConsentRecords);
    expect(docs.consentReads).toEqual([]);
  });
});
