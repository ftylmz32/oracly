/**
 * D-222 B2 — buildServer takes the reviewer-access route registrar from the composition root.
 *
 * - The registrar is REQUIRED: missing / not a function → buildServer rejects with the fixed
 *   startup code `server:review_routes_missing` before any route is registered.
 * - When present it is called exactly once, at the former registration point (after /health,
 *   before the fortune-pack access route), on the same app, with the server's own appCheck,
 *   clock and shared window store.
 * - Routes it registers run through the REAL server hooks, error handler and auth.
 *
 * The registrar here is an explicit synthetic test dependency; buildServer itself is real.
 * Not production evidence.
 */
import { describe, expect, it } from 'vitest';
import { buildServer, SERVER_REVIEW_ROUTES_MISSING, type ReviewAccessRouteRegistrar } from '../src/server.js';
import { ErrorCode, errorEnvelope } from '../src/errors.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { StaticAppCheckVerifier } from '../src/auth/app-check.js';
import { createFakePremiumAckTimer, defaultFetch, testApp, testOnlyNoReviewAccessRoutes } from './helpers-app.js';
import { testConfig } from './helpers-core.js';

const PROBE = '/v1/test-only/review-probe';

function baseOptions() {
  return {
    config: testConfig(),
    fetchImpl: defaultFetch,
    logger: false,
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    premiumAckTimer: createFakePremiumAckTimer().scheduler,
  };
}

describe('D-222 B2 buildServer review route registrar (fail closed)', () => {
  it('rejects when registerReviewAccess is missing', async () => {
    const options = baseOptions() as unknown as Parameters<typeof buildServer>[0];
    await expect(buildServer(options)).rejects.toThrow(SERVER_REVIEW_ROUTES_MISSING);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['string', 'registerReviewAccessRoutes'],
    ['object', { register: async () => {} }],
    ['number', 1],
  ])('rejects when registerReviewAccess is %s', async (_label, value) => {
    const options = { ...baseOptions(), registerReviewAccess: value } as unknown as Parameters<typeof buildServer>[0];
    await expect(buildServer(options)).rejects.toThrow(SERVER_REVIEW_ROUTES_MISSING);
  });

  it('uses the fixed startup code only (no value in the message)', async () => {
    const options = { ...baseOptions(), registerReviewAccess: 'x' } as unknown as Parameters<typeof buildServer>[0];
    await expect(buildServer(options)).rejects.toThrow(/^server:review_routes_missing$/);
    expect(SERVER_REVIEW_ROUTES_MISSING).toBe('server:review_routes_missing');
  });
});

describe('D-222 B2 buildServer review route registrar (wired)', () => {
  it('calls the registrar once, at the former point, with the server dependencies', async () => {
    const calls: Array<{ app: unknown; deps: Parameters<ReviewAccessRouteRegistrar>[2]; healthBefore: boolean; accessBefore: boolean }> = [];
    const appCheck = new StaticAppCheckVerifier('test-app-check');
    const base = baseOptions();
    const registrar: ReviewAccessRouteRegistrar = async (app, _config, deps) => {
      calls.push({
        app,
        deps,
        healthBefore: app.hasRoute({ method: 'GET', url: '/health' }),
        accessBefore: app.hasRoute({ method: 'GET', url: '/v1/billing/fortune-packs/access' }),
      });
    };
    const app = await buildServer({ ...base, appCheck, registerReviewAccess: registrar });
    try {
      expect(calls).toHaveLength(1);
      expect(calls[0].app).toBe(app);
      expect(calls[0].deps.appCheck).toBe(appCheck);
      expect(calls[0].deps.sharedWindowStore).toBe(base.sharedWindowStore);
      expect(calls[0].deps.clock).toBeUndefined();
      expect(calls[0].healthBefore).toBe(true);
      expect(calls[0].accessBefore).toBe(false);
      expect(app.hasRoute({ method: 'GET', url: '/v1/billing/fortune-packs/access' })).toBe(true);
    } finally {
      await app.close();
    }
  });

  it('routes registered by the registrar run through the real hooks and error handler', async () => {
    const registrar: ReviewAccessRouteRegistrar = async (app) => {
      app.get(PROBE, async () => {
        throw new Error('probe failure');
      });
    };
    const app = await buildServer({ ...baseOptions(), registerReviewAccess: registrar });
    try {
      const res = await app.inject({ method: 'GET', url: PROBE });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual(errorEnvelope(ErrorCode.internalError));
      expect(res.headers['x-request-id']).toBeTruthy();
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
    } finally {
      await app.close();
    }
  });
});

describe('D-222 B2 testApp uses the explicit test-only registrar', () => {
  it('testOnlyNoReviewAccessRoutes registers no route', async () => {
    const registered: string[] = [];
    const fakeApp = {
      get: (url: string) => registered.push(url),
      post: (url: string) => registered.push(url),
      route: (o: { url: string }) => registered.push(o.url),
    };
    await testOnlyNoReviewAccessRoutes(fakeApp as never, testConfig(), { appCheck: new StaticAppCheckVerifier('test-app-check') });
    expect(registered).toEqual([]);
  });

  it('testApp starts with real health, auth and error behaviour', async () => {
    const app = await testApp(testConfig());
    try {
      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);
      expect(health.json()).toEqual({ status: 'ok' });
      expect(health.headers['cache-control']).toBe('no-store');

      const unauth = await app.inject({ method: 'GET', url: '/v1/billing/fortune-packs/access' });
      expect(unauth.statusCode).toBe(401);
      expect(unauth.json()).toEqual(errorEnvelope(ErrorCode.unauthorized));

      const missing = await app.inject({ method: 'GET', url: PROBE });
      expect(missing.statusCode).toBe(404);
    } finally {
      await app.close();
    }
  });
});
