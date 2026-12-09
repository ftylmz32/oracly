/**
 * G10F-CONSENT-HARDENING (F2) — the six consent-gated routes through a real
 * buildServer (testApp) with an explicit consent store:
 *   POST /v1/ai/complete (incl. the TTS operation), POST /v1/reading-operations,
 *   POST /v1/reading-operations/paid, /:id/staged-image, /:id/input, /:id/claim.
 * Locked environments (production / staging) with NODE_ENV=test: the server
 * record alone decides; a forged header never substitutes for it.
 * Fakes only (scripted consent store, counting provider fetch, in-memory
 * stores). No network, no Firestore. Not production evidence.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { identityKeyFromOpaqueToken, identityKeyFromSubject } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { ServerClock } from '../src/reading/clock.js';
import { InMemorySoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingOperationInputRepository } from '../src/reading/operation-input-repository.js';
import { FirestoreReadingStagedImageRepository } from '../src/reading/operation-staged-image-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { buildServer } from '../src/server.js';
import {
  AI_CONSENT_TEXT_VERSION,
  type AiConsentRecord,
  type AiConsentRecords,
} from '../src/privacy/ai-consent-record.js';
import {
  appCheckHeader,
  authHeader,
  createFakePremiumAckTimer,
  fakeJpeg,
  jsonResponse,
  signHs256,
  StaticAppCheckVerifier,
  testApp,
  testConfig,
} from './helpers.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

const JWT = {
  secret: 'unit-test-jwt-secret',
  iss: 'https://securetoken.google.com/oracly-7f613',
  aud: 'oracly-7f613',
} as const;
const OWNER = identityKeyFromSubject('user-1');
const OTHER = identityKeyFromSubject('user-2');
const READ_ERROR_TEXT = 'consent_store_down_detail';

function lockedConfig(appEnv: 'production' | 'staging'): AppConfig {
  return testConfig({
    APP_ENV: appEnv,
    AI_JWT_SECRET: JWT.secret,
    AI_JWT_ISSUER: JWT.iss,
    AI_JWT_AUDIENCE: JWT.aud,
    AI_JWKS_URL: '',
    FIREBASE_PROJECT_ID: '',
    AI_RATE_LIMIT_MAX: '100',
  });
}

function lockedHeaders(key: string, extra: Record<string, string> = {}): Record<string, string> {
  return {
    ...authHeader(signHs256(JWT.secret, { iss: JWT.iss, aud: JWT.aud })),
    ...appCheckHeader('good-token'),
    'idempotency-key': key,
    ...extra,
  };
}

/** Scripted server record store: raw rows by key, read counter, optional read failure. */
class ScriptedConsentStore implements AiConsentRecords {
  rows = new Map<string, AiConsentRecord>();
  reads = 0;
  failRead = false;
  async get(ownerUid: string): Promise<AiConsentRecord | null> {
    this.reads += 1;
    if (this.failRead) throw new Error(READ_ERROR_TEXT);
    return this.rows.get(ownerUid) ?? null;
  }
  async save(record: AiConsentRecord): Promise<void> {
    this.rows.set(record.ownerUid, record);
  }
  put(key: string, record: Partial<AiConsentRecord> = {}): this {
    this.rows.set(key, {
      ownerUid: key,
      allowed: true,
      textVersion: AI_CONSENT_TEXT_VERSION,
      updatedAtMs: 1,
      ...record,
    });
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

let seq = 0;
function chat() {
  seq += 1;
  return { operation: 'chat', model: 'gpt-4o', payload: { userMessage: `Bugun icin bir soru ${seq}`, priorUser: [] } };
}

async function lockedApp(
  appEnv: 'production' | 'staging',
  store: AiConsentRecords,
  extra: { memoryReadingStores?: boolean } = {},
) {
  const provider = countingFetch();
  const premium = new InMemorySoulmateEntitlementGuard();
  premium.grant(OWNER);
  const docs = new MemoryDocumentStore();
  const app = await testApp(lockedConfig(appEnv), provider.fetchImpl, {
    appCheck: new StaticAppCheckVerifier('good-token'),
    aiConsentRecords: store,
    freeTextQuotaStore: docs,
    lunaAccessStore: docs,
    soulmateEntitlement: premium,
    // D-101 — in-memory operation + input repositories so a route can reach
    // its own success answer (default: the locked fail-closed repositories).
    ...(extra.memoryReadingStores
      ? {
          readingOperationRepository: new FirestoreReadingOperationRepository(docs),
          readingOperationInputRepository: new FirestoreReadingOperationInputRepository(docs),
        }
      : {}),
  });
  return { app, provider };
}

async function complete(app: Awaited<ReturnType<typeof testApp>>, key: string, extra: Record<string, string> = {}) {
  return app.inject({ method: 'POST', url: '/v1/ai/complete', headers: lockedHeaders(key, extra), payload: chat() });
}

function expectConsentRefusal(res: { statusCode: number; json: () => { error?: { code?: string } } }) {
  expect(res.statusCode).toBe(403);
  expect(res.json().error?.code).toBe('ai_consent_required');
}

for (const appEnv of ['production', 'staging'] as const) {
  describe(`${appEnv} + NODE_ENV=test — /v1/ai/complete consent`, () => {
    it('valid server record → not blocked, provider called once (positive)', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider } = await lockedApp(appEnv, store);
      const res = await complete(app, 'or-ok-consent-0001');
      expect(res.statusCode).toBe(200);
      expect(res.json().success).toBe(true);
      expect(provider.calls()).toBe(1);
      expect(store.reads).toBe(1);
      await app.close();
    });

    it('no record + forged header "1" → 403 ai_consent_required, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore();
      const { app, provider } = await lockedApp(appEnv, store);
      expectConsentRefusal(await complete(app, 'or-forged-hdr-0001', { 'x-oracly-ai-consent': '1' }));
      expectConsentRefusal(await complete(app, 'or-no-header-00001'));
      expect(provider.calls()).toBe(0);
      expect(store.reads).toBe(2);
      await app.close();
    });

    it('NODE_ENV=test with ORACLY_AI_CONSENT_ENFORCED unset does not weaken the locked gate', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      vi.stubEnv('ORACLY_AI_CONSENT_ENFORCED', '');
      const { app, provider } = await lockedApp(appEnv, new ScriptedConsentStore());
      expectConsentRefusal(await complete(app, 'or-test-env-00001'));
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('withdrawn → the next request is blocked, provider stays at 1', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider } = await lockedApp(appEnv, store);
      expect((await complete(app, 'or-withdraw-00001')).statusCode).toBe(200);
      expect(provider.calls()).toBe(1);
      store.put(OWNER, { allowed: false, updatedAtMs: 2 });
      expectConsentRefusal(await complete(app, 'or-withdraw-00002', { 'x-oracly-ai-consent': '1' }));
      expect(provider.calls()).toBe(1);
      await app.close();
    });

    it('wrong textVersion → blocked, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER, { textVersion: '2000-01-01' });
      const { app, provider } = await lockedApp(appEnv, store);
      expectConsentRefusal(await complete(app, 'or-old-version-001'));
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('owner mismatch (record of another uid under this key) → blocked, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER, { ownerUid: OTHER }).put(OTHER);
      const { app, provider } = await lockedApp(appEnv, store);
      expectConsentRefusal(await complete(app, 'or-mismatch-00001'));
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    // D-104 MX6 — the server record authorises only when `allowed` is exactly the
    // boolean true (owner and text version correct); a truthy non-boolean never does.
    for (const [label, value, key] of [
      ['1', 1, 'or-mx6-num-000001'],
      ["'true'", 'true', 'or-mx6-str-000001'],
      ['{}', {}, 'or-mx6-obj-000001'],
    ] as Array<[string, unknown, string]>) {
      it(`MX6: record allowed ${label} (truthy non-boolean) → 403 ai_consent_required, provider 0`, async () => {
        vi.stubEnv('NODE_ENV', 'test');
        const store = new ScriptedConsentStore().put(OWNER, { allowed: value as never });
        const { app, provider } = await lockedApp(appEnv, store);
        expectConsentRefusal(await complete(app, key));
        expect(store.reads).toBe(1);
        expect(provider.calls()).toBe(0);
        await app.close();
      });
    }

    it('MX6 control: record allowed false → 403, provider 0; then allowed true → 200, provider exactly 1', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER, { allowed: false });
      const { app, provider } = await lockedApp(appEnv, store);
      expectConsentRefusal(await complete(app, 'or-mx6-false-00001'));
      expect(provider.calls()).toBe(0);
      store.put(OWNER, { allowed: true, updatedAtMs: 2 });
      const res = await complete(app, 'or-mx6-true-000001');
      expect(res.statusCode).toBe(200);
      expect(res.json().success).toBe(true);
      expect(provider.calls()).toBe(1);
      expect(store.reads).toBe(2);
      await app.close();
    });

    it('store read error → fail-closed 5xx, no error text in body, provider 0 (not "no record")', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      store.failRead = true;
      const { app, provider } = await lockedApp(appEnv, store);
      const res = await complete(app, 'or-read-error-0001', { 'x-oracly-ai-consent': '1' });
      // The read error propagates to the server error handler: exactly 500 internal_error.
      expect(res.statusCode).toBe(500);
      expect(res.json().error?.code).toBe('internal_error');
      expect(res.body).not.toContain(READ_ERROR_TEXT);
      expect(store.reads).toBe(1);
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('TTS operation without a record → 403, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const { app, provider } = await lockedApp(appEnv, new ScriptedConsentStore());
      const res = await app.inject({
        method: 'POST',
        url: '/v1/ai/complete',
        headers: lockedHeaders('or-tts-locked-0001', { 'x-oracly-ai-consent': '1' }),
        payload: { operation: 'tts', payload: { text: 'Kisa bir ses.', personality: 'gentle', language: 'tr' } },
      });
      expectConsentRefusal(res);
      expect(provider.calls()).toBe(0);
      await app.close();
    });
  });

  describe(`${appEnv} + NODE_ENV=test — reading-operation routes`, () => {
    // emptyBody: the route's own exact answer to `{}` once consent passed (D-101:
    // derived from the route source with this fixture, no route stub):
    // - create / paid: parse first → 400 invalid_request;
    // - staged-image: `op-consent-1` is not a 32-hex operation id → ReadingOperationService.get
    //   throws not_found → 404 invalid_request;
    // - input: `{}` fails sanitizeSoulmateFields before any lookup → 400 invalid_request;
    // - claim: this fixture wires no ReadingFlow → 503 no_configuration.
    const routes: Array<{ label: string; url: string; emptyBody: { status: number; code: string } }> = [
      { label: 'POST /v1/reading-operations', url: '/v1/reading-operations', emptyBody: { status: 400, code: 'invalid_request' } },
      { label: 'POST /v1/reading-operations/paid', url: '/v1/reading-operations/paid', emptyBody: { status: 400, code: 'invalid_request' } },
      { label: 'POST /:id/staged-image', url: '/v1/reading-operations/op-consent-1/staged-image', emptyBody: { status: 404, code: 'invalid_request' } },
      { label: 'POST /:id/input', url: '/v1/reading-operations/op-consent-1/input', emptyBody: { status: 400, code: 'invalid_request' } },
      { label: 'POST /:id/claim', url: '/v1/reading-operations/op-consent-1/claim', emptyBody: { status: 503, code: 'no_configuration' } },
    ];
    for (const route of routes) {
      it(`${route.label}: no record + forged header → 403 ai_consent_required, provider 0`, async () => {
        vi.stubEnv('NODE_ENV', 'test');
        const store = new ScriptedConsentStore();
        const { app, provider } = await lockedApp(appEnv, store);
        const res = await app.inject({
          method: 'POST', url: route.url, headers: lockedHeaders('rq-none', { 'x-oracly-ai-consent': '1' }), payload: {},
        });
        expectConsentRefusal(res);
        expect(store.reads).toBe(1);
        expect(provider.calls()).toBe(0);
        await app.close();
      });

      it(`${route.label}: withdrawn / wrong version / owner mismatch → 403`, async () => {
        vi.stubEnv('NODE_ENV', 'test');
        for (const record of [
          { allowed: false },
          { textVersion: '2000-01-01' },
          { ownerUid: OTHER },
        ] as Array<Partial<AiConsentRecord>>) {
          const store = new ScriptedConsentStore().put(OWNER, record);
          const { app, provider } = await lockedApp(appEnv, store);
          const res = await app.inject({ method: 'POST', url: route.url, headers: lockedHeaders('rq-bad'), payload: {} });
          expectConsentRefusal(res);
          expect(provider.calls()).toBe(0);
          await app.close();
        }
      });

      it(`${route.label}: store read error → 5xx, no error text, provider 0`, async () => {
        vi.stubEnv('NODE_ENV', 'test');
        const store = new ScriptedConsentStore().put(OWNER);
        store.failRead = true;
        const { app, provider } = await lockedApp(appEnv, store);
        const res = await app.inject({ method: 'POST', url: route.url, headers: lockedHeaders('rq-err'), payload: {} });
        // The consent check is the handler's first statement: the read error
        // propagates to the server error handler (exactly 500 internal_error).
        expect(res.statusCode).toBe(500);
        expect(res.json().error?.code).toBe('internal_error');
        expect(res.body).not.toContain(READ_ERROR_TEXT);
        expect(res.body).not.toContain('ai_consent_required');
        expect(store.reads).toBe(1);
        expect(provider.calls()).toBe(0);
        await app.close();
      });

      it(`${route.label}: valid record → passes the consent gate, the route's own exact answer (positive)`, async () => {
        vi.stubEnv('NODE_ENV', 'test');
        const store = new ScriptedConsentStore().put(OWNER);
        const { app, provider } = await lockedApp(appEnv, store);
        const res = await app.inject({ method: 'POST', url: route.url, headers: lockedHeaders('rq-ok'), payload: {} });
        // The body is deliberately empty: the route's own validation answers
        // exactly, which is only reachable once consent allowed the request.
        expect(res.statusCode).toBe(route.emptyBody.status);
        expect(res.json().error?.code).toBe(route.emptyBody.code);
        expect(res.body).not.toContain('ai_consent_required');
        expect(store.reads).toBe(1);
        expect(provider.calls()).toBe(0);
        await app.close();
      });
    }

    it('POST /v1/reading-operations: valid record + valid body, locked fail-closed repository → exactly 503 no_configuration', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider } = await lockedApp(appEnv, store);
      const res = await app.inject({
        method: 'POST',
        url: '/v1/reading-operations',
        headers: lockedHeaders('rq-create'),
        payload: { readingType: 'palm', sourceRequestId: 'consent-create-0001', language: 'tr' },
      });
      // FIREBASE_PROJECT_ID is empty → FailClosedReadingOperationRepository → unavailable.
      expect(res.statusCode).toBe(503);
      expect(res.json().error?.code).toBe('no_configuration');
      expect(store.reads).toBe(1);
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('POST /v1/reading-operations: valid record + in-memory repository → 200 waiting operation (exact success)', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider } = await lockedApp(appEnv, store, { memoryReadingStores: true });
      const res = await app.inject({
        method: 'POST',
        url: '/v1/reading-operations',
        headers: lockedHeaders('rq-create-mem'),
        payload: { readingType: 'palm', sourceRequestId: 'consent-create-0002', language: 'tr' },
      });
      expect(res.statusCode).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.data.readingType).toBe('palm');
      expect(body.data.status).toBe('waiting');
      expect(body.data.operationId).toMatch(/^[a-f0-9]{32}$/);
      expect(store.reads).toBe(1);
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('POST /:id/input: valid record + in-memory repositories → 200 { saved: true } (exact success)', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider } = await lockedApp(appEnv, store, { memoryReadingStores: true });
      const created = await app.inject({
        method: 'POST',
        url: '/v1/reading-operations',
        headers: lockedHeaders('rq-create-sm'),
        payload: { readingType: 'soulmate', sourceRequestId: 'consent-input-0001', language: 'tr' },
      });
      expect(created.statusCode).toBe(200);
      const operationId = created.json().data.operationId as string;
      const res = await app.inject({
        method: 'POST',
        url: `/v1/reading-operations/${operationId}/input`,
        headers: lockedHeaders('rq-input-ok'),
        payload: { name: 'Ada', birthIso: '1995-03-02' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ success: true, data: { saved: true } });
      expect(store.reads).toBe(2);
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('POST /:id/input: no record + forged header on a real owned operation → 403, nothing saved', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider } = await lockedApp(appEnv, store, { memoryReadingStores: true });
      const created = await app.inject({
        method: 'POST',
        url: '/v1/reading-operations',
        headers: lockedHeaders('rq-create-sm2'),
        payload: { readingType: 'soulmate', sourceRequestId: 'consent-input-0002', language: 'tr' },
      });
      expect(created.statusCode).toBe(200);
      const operationId = created.json().data.operationId as string;
      store.rows.delete(OWNER);
      expectConsentRefusal(await app.inject({
        method: 'POST',
        url: `/v1/reading-operations/${operationId}/input`,
        headers: lockedHeaders('rq-input-no', { 'x-oracly-ai-consent': '1' }),
        payload: { name: 'Ada', birthIso: '1995-03-02' },
      }));
      const read = await app.inject({
        method: 'GET',
        url: `/v1/reading-operations/${operationId}/input`,
        headers: lockedHeaders('rq-input-get'),
      });
      expect(read.body).not.toContain('Ada');
      expect(provider.calls()).toBe(0);
      await app.close();
    });
  });
}

/**
 * D-102 item 4 — staged-image and claim reach their REAL success answers in a
 * locked environment once the server record allows. Real buildServer (the
 * options testApp passes, plus the in-memory staged-object store and a real
 * ReadingFlow on the same in-memory document store / clock / wait policy).
 * Route contract: create, staged-image and claim never call the provider.
 * Fakes only (in-memory stores, counting fetch). Not production evidence.
 */
class MutableClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

async function lockedPipelineApp(appEnv: 'production' | 'staging', store: AiConsentRecords) {
  const provider = countingFetch();
  const premium = new InMemorySoulmateEntitlementGuard();
  premium.grant(OWNER);
  const docs = new MemoryDocumentStore();
  const clock = new MutableClock(Date.parse('2026-11-26T12:00:00Z'));
  const policy = provisionalWaitPolicy({ coffee: 1000, palm: 1000, soulmate: 1000 });
  const operationRepository = new FirestoreReadingOperationRepository(docs);
  const stagedRepository = new FirestoreReadingStagedImageRepository(docs);
  const objects = new MemoryStagedObjectStore();
  const flow = new ReadingFlow(docs, clock, new ReadingOperationService(operationRepository, clock, policy), null);
  const app = await buildServer({
    config: lockedConfig(appEnv),
    fetchImpl: provider.fetchImpl,
    logger: false,
    appCheck: new StaticAppCheckVerifier('good-token'),
    aiConsentRecords: store,
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    premiumAckTimer: createFakePremiumAckTimer().scheduler,
    freeTextQuotaStore: docs,
    lunaAccessStore: docs,
    soulmateEntitlement: premium,
    readingClock: clock,
    readingWaitPolicy: policy,
    readingOperationRepository: operationRepository,
    readingOperationInputRepository: new FirestoreReadingOperationInputRepository(docs),
    readingStagedImageRepository: stagedRepository,
    readingStagedObjectStore: objects,
    readingFlow: flow,
  });
  return { app, provider, clock, stagedRepository, objects, operationRepository };
}

const PALM_IMAGE = fakeJpeg(12_000);

for (const appEnv of ['production', 'staging'] as const) {
  describe(`${appEnv} + NODE_ENV=test — staged-image and claim exact success (D-102)`, () => {
    async function createPalm(app: Awaited<ReturnType<typeof buildServer>>, tag: string) {
      const created = await app.inject({
        method: 'POST',
        url: '/v1/reading-operations',
        headers: lockedHeaders(`rq-create-${tag}`),
        payload: { readingType: 'palm', sourceRequestId: `consent-d102-${tag}`, language: 'tr' },
      });
      expect(created.statusCode, created.body.slice(0, 200)).toBe(200);
      return created.json().data as { operationId: string; readyAt: string };
    }

    async function stagePalm(app: Awaited<ReturnType<typeof buildServer>>, operationId: string, key: string) {
      return app.inject({
        method: 'POST',
        url: `/v1/reading-operations/${operationId}/staged-image`,
        headers: lockedHeaders(key),
        payload: { mimeType: 'image/jpeg', imageBase64: PALM_IMAGE.toString('base64'), handSide: 'right' },
      });
    }

    it('POST /:id/staged-image: valid record → 200 exact body, metadata complete and bytes stored, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider, stagedRepository, objects } = await lockedPipelineApp(appEnv, store);
      const { operationId } = await createPalm(app, 'stage');
      const res = await stagePalm(app, operationId, 'rq-stage-ok');
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      expect(res.json()).toEqual({
        success: true,
        data: { operationId, staged: true, contentType: 'image/jpeg', byteSize: PALM_IMAGE.length },
      });
      const record = await stagedRepository.get(operationId, OWNER);
      expect(record?.uploadState).toBe('complete');
      expect(record?.ownerUserId).toBe(OWNER);
      expect(record?.handSide).toBe('right');
      expect(record?.byteSize).toBe(PALM_IMAGE.length);
      expect((await objects.get(record!.objectPath))?.equals(PALM_IMAGE)).toBe(true);
      expect(store.reads).toBe(2);
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('POST /:id/staged-image: consent withdrawn before the upload → 403, nothing staged', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider, stagedRepository } = await lockedPipelineApp(appEnv, store);
      const { operationId } = await createPalm(app, 'stage-wd');
      store.put(OWNER, { allowed: false, updatedAtMs: 2 });
      expectConsentRefusal(await stagePalm(app, operationId, 'rq-stage-wd'));
      expect(await stagedRepository.get(operationId, OWNER)).toBeNull();
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('POST /:id/claim: valid record + staged palm + wait over → 200 execute true, operation processing, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider, clock, operationRepository } = await lockedPipelineApp(appEnv, store);
      const { operationId, readyAt } = await createPalm(app, 'claim');
      expect((await stagePalm(app, operationId, 'rq-claim-stage')).statusCode).toBe(200);
      clock.ms = Date.parse(readyAt);
      const res = await app.inject({
        method: 'POST',
        url: `/v1/reading-operations/${operationId}/claim`,
        headers: lockedHeaders('rq-claim-ok'),
        payload: {},
      });
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      const body = res.json();
      expect(body.success).toBe(true);
      expect(body.data.execute).toBe(true);
      expect(body.data.operation).toMatchObject({
        operationId,
        readingType: 'palm',
        status: 'processing',
        waitFinished: true,
        remainingMs: 0,
        resultReady: false,
        resultId: null,
      });
      const stored = await operationRepository.getById(operationId);
      expect(stored?.status).toBe('processing');
      expect(stored?.executionStartedAtMs).toBe(clock.ms);
      // create + staged-image + claim: one server-record read each.
      expect(store.reads).toBe(3);
      expect(provider.calls()).toBe(0);
      await app.close();
    });

    it('POST /:id/claim: consent withdrawn on a ready staged palm → 403, operation stays waiting (no lease taken)', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, provider, clock, operationRepository } = await lockedPipelineApp(appEnv, store);
      const { operationId, readyAt } = await createPalm(app, 'claim-wd');
      expect((await stagePalm(app, operationId, 'rq-claim-wd-stage')).statusCode).toBe(200);
      clock.ms = Date.parse(readyAt);
      store.put(OWNER, { allowed: false, updatedAtMs: 2 });
      expectConsentRefusal(await app.inject({
        method: 'POST',
        url: `/v1/reading-operations/${operationId}/claim`,
        headers: lockedHeaders('rq-claim-wd', { 'x-oracly-ai-consent': '1' }),
        payload: {},
      }));
      const stored = await operationRepository.getById(operationId);
      expect(stored?.status).toBe('waiting');
      expect(stored?.executionStartedAtMs ?? null).toBeNull();
      expect(provider.calls()).toBe(0);
      await app.close();
    });
  });
}

describe('TTS path (/v1/ai/complete tts operation) with a bound store — development', () => {
  class Clock implements ServerClock {
    now(): Date {
      return new Date(Date.UTC(2026, 9, 19, 12));
    }
  }
  const token = 'user-access-token';
  const owner = identityKeyFromOpaqueToken(token);

  async function ttsApp(store: AiConsentRecords) {
    let calls = 0;
    const bytes = Buffer.from('ID3fake-oracly-tts-audio-bytes-here!!');
    const fetchImpl: typeof fetch = async () => {
      calls += 1;
      return new Response(bytes, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    };
    const docs = new MemoryDocumentStore();
    const app = await testApp(testConfig({ AI_RATE_LIMIT_MAX: '100' }), fetchImpl, {
      aiConsentRecords: store,
      lunaAccessStore: docs,
      freeTextQuotaStore: docs,
      soulmateEntitlement: new InMemorySoulmateEntitlementGuard(),
      readingClock: new Clock(),
    });
    return { app, calls: () => calls };
  }

  async function speak(app: Awaited<ReturnType<typeof testApp>>, key: string) {
    return app.inject({
      method: 'POST',
      url: '/v1/ai/complete',
      headers: { ...authHeader(token), 'idempotency-key': key, 'x-oracly-ai-consent': '1' },
      payload: { operation: 'tts', payload: { text: `Kisa bir ses ${key}.`, personality: 'gentle', language: 'tr' } },
    });
  }

  it('valid record → speech produced, provider called once (positive)', async () => {
    const store = new ScriptedConsentStore().put(owner);
    const { app, calls } = await ttsApp(store);
    const res = await speak(app, 'or-luna-tts-ok001');
    expect(res.json().success, res.body.slice(0, 200)).toBe(true);
    expect(calls()).toBe(1);
    await app.close();
  });

  it('no record (forged header) → 403, provider 0; withdrawn → next request 0', async () => {
    const store = new ScriptedConsentStore();
    const { app, calls } = await ttsApp(store);
    expectConsentRefusal(await speak(app, 'or-luna-tts-no001'));
    expect(calls()).toBe(0);
    store.put(owner);
    expect((await speak(app, 'or-luna-tts-ok002')).json().success).toBe(true);
    expect(calls()).toBe(1);
    store.put(owner, { allowed: false, updatedAtMs: 3 });
    expectConsentRefusal(await speak(app, 'or-luna-tts-wd001'));
    expect(calls()).toBe(1);
    await app.close();
  });

  it('store read error → 5xx, no error text, provider 0', async () => {
    const store = new ScriptedConsentStore().put(owner);
    store.failRead = true;
    const { app, calls } = await ttsApp(store);
    const res = await speak(app, 'or-luna-tts-er001');
    expect(res.statusCode).toBe(500);
    expect(res.json().error?.code).toBe('internal_error');
    expect(res.body).not.toContain(READ_ERROR_TEXT);
    expect(store.reads).toBe(1);
    expect(calls()).toBe(0);
    await app.close();
  });
});

/**
 * D-101 — TTS in the locked environments (production AND staging, NODE_ENV=test
 * as in the other locked suites). The catalog voice preview is the TTS path a
 * locked server speaks without a delivered-reply grant; it needs the speech
 * grant + object stores (in-memory here). Every fetch is counted: the TTS
 * request makes exactly one provider call (`/audio/speech`) when allowed.
 */
const VOICE_PREVIEW = 'Selam. Buradayım. Şimdi nasılsın?';

for (const appEnv of ['production', 'staging'] as const) {
  describe(`${appEnv} + NODE_ENV=test — TTS (/v1/ai/complete tts) consent`, () => {
    async function lockedTtsApp(store: AiConsentRecords) {
      let calls = 0;
      const speechUrls: string[] = [];
      const fetchImpl: typeof fetch = async (url) => {
        calls += 1;
        speechUrls.push(String(url));
        return new Response(Buffer.from('ID3fake-oracly-tts-audio-bytes-here!!'), {
          status: 200,
          headers: { 'content-type': 'audio/mpeg' },
        });
      };
      const docs = new MemoryDocumentStore();
      const app = await testApp(lockedConfig(appEnv), fetchImpl, {
        appCheck: new StaticAppCheckVerifier('good-token'),
        aiConsentRecords: store,
        freeTextQuotaStore: docs,
        lunaAccessStore: docs,
        speechGrantStore: docs,
        speechObjectStore: new MemoryStagedObjectStore(),
        soulmateEntitlement: new InMemorySoulmateEntitlementGuard(),
        readingClock: { now: () => new Date(Date.UTC(2026, 9, 19, 12)) },
      });
      return { app, calls: () => calls, speechUrls };
    }

    async function speakLocked(app: Awaited<ReturnType<typeof testApp>>, key: string, extra: Record<string, string> = {}) {
      return app.inject({
        method: 'POST',
        url: '/v1/ai/complete',
        headers: lockedHeaders(key, extra),
        payload: {
          operation: 'tts',
          payload: {
            text: VOICE_PREVIEW,
            personality: 'gentle',
            voiceId: 'warm',
            speechSpeed: 'normal',
            language: 'tr',
            feature: 'luna',
            source: 'oracle',
          },
        },
      });
    }

    it('valid record → 200 success, provider called exactly once (/audio/speech)', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      const { app, calls, speechUrls } = await lockedTtsApp(store);
      const res = await speakLocked(app, 'or-tts-lk-ok-0001');
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      expect(res.json().success).toBe(true);
      expect(calls()).toBe(1);
      expect(speechUrls[0]).toContain('/audio/speech');
      expect(store.reads).toBe(1);
      await app.close();
    });

    for (const [label, record] of [
      ['no record', null],
      ['withdrawn', { allowed: false, updatedAtMs: 2 }],
      ['wrong textVersion', { textVersion: '2000-01-01' }],
      // D-104 MX5 — a record owned by ANOTHER user under this key never authorises TTS.
      ['owner mismatch', { ownerUid: OTHER }],
    ] as Array<[string, Partial<AiConsentRecord> | null]>) {
      it(`${label} → 403 ai_consent_required, provider 0`, async () => {
        vi.stubEnv('NODE_ENV', 'test');
        const store = new ScriptedConsentStore();
        if (record) store.put(OWNER, record);
        const { app, calls } = await lockedTtsApp(store);
        expectConsentRefusal(await speakLocked(app, `or-tts-lk-${label.replace(/\s/g, '-')}`));
        expect(calls()).toBe(0);
        expect(store.reads).toBe(1);
        await app.close();
      });
    }

    it('no record + forged header "1" → 403 ai_consent_required, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore();
      const { app, calls } = await lockedTtsApp(store);
      expectConsentRefusal(await speakLocked(app, 'or-tts-lk-forged-01', { 'x-oracly-ai-consent': '1' }));
      expect(calls()).toBe(0);
      expect(store.reads).toBe(1);
      await app.close();
    });

    it('store read error → exactly 500 internal_error, no error text, provider 0', async () => {
      vi.stubEnv('NODE_ENV', 'test');
      const store = new ScriptedConsentStore().put(OWNER);
      store.failRead = true;
      const { app, calls } = await lockedTtsApp(store);
      const res = await speakLocked(app, 'or-tts-lk-err-0001', { 'x-oracly-ai-consent': '1' });
      expect(res.statusCode).toBe(500);
      expect(res.json().error?.code).toBe('internal_error');
      expect(res.body).not.toContain(READ_ERROR_TEXT);
      expect(store.reads).toBe(1);
      expect(calls()).toBe(0);
      await app.close();
    });
  });
}
