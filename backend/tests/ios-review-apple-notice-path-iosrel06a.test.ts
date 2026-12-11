/**
 * IOS-REL-06A — iOS review service gate (src/server.ts global preHandler): the App Store
 * Server Notifications V2 route `/v1/billing/fortune-packs/notifications/apple` is exempt
 * from the Firebase auth / UID allowlist / grant gate by EXACT path match, so Apple's
 * unauthenticated JWS-signed POST reaches its own handler. Near-miss paths (prefix, suffix,
 * trailing slash, case, Google RTDN, the old singular `fortune-pack` path, the old
 * `/v1/billing/apple-notifications` entry) are NOT exempt and stay behind the gate.
 *
 * "Reached the handler" is told apart from "stopped by the gate" by the reply body: the
 * notification handler answers an empty body with `{ status: 'rejected', reason:
 * 'invalid_notification' }` (before any verifier, so no Apple key or network is touched),
 * while the gate answers with the `{ success: false, error }` envelope.
 *
 * Synthetic grant-exempt set and synthetic catch-all route via the mandatory route-registrar
 * option; no reviewer module is imported and no reviewer route path appears here.
 * HS256 test tokens with a fixed test secret, StaticAppCheckVerifier, in-memory stores,
 * fake OpenAI fetch (never called). No network, no credentials, no Firestore, no production.
 * Not production or device evidence.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../src/config.js';
import { StaticAppCheckVerifier } from '../src/auth/app-check.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { buildServer, type BuildOptions, type EnergyWalletRouteRegistrar } from '../src/server.js';
import { createFakePremiumAckTimer, defaultFetch } from './helpers-app.js';
import { signHs256, testConfig } from './helpers-core.js';

const SECRET = 'iosrel06a-test-only-hs256-secret-0123456789';
const ALLOWED_SUB = 'allowedReviewer06a';
const APP_CHECK_TOKEN = 'iosrel06a-app-check';
const SYNTHETIC_EXEMPT = '/v1/test-exempt-06a';
const APPLE_NOTICE = '/v1/billing/fortune-packs/notifications/apple';

const HANDLER_EMPTY_BODY_REPLY = { status: 'rejected', reason: 'invalid_notification' };

const NEAR_MISS_PATHS: readonly string[] = [
  '/v1/billing/fortune-packs/notifications',
  '/v1/billing/fortune-packs/notifications/',
  '/v1/billing/fortune-packs/notifications/appl',
  '/v1/billing/fortune-packs/notifications/applex',
  '/v1/billing/fortune-packs/notifications/apple/',
  '/v1/billing/fortune-packs/notifications/apple/x',
  '/v1/billing/fortune-packs/notifications/APPLE',
  '/v1/billing/fortune-packs/notifications/google',
  '/v1/billing/fortune-pack/notifications/apple',
  '/v1/billing/fortune-pack/notifications',
  '/v1/billing/apple-notifications',
];

function gateConfig(allowed: readonly string[] = [ALLOWED_SUB]): AppConfig {
  const base = testConfig({ AI_JWT_SECRET: SECRET });
  return {
    ...base,
    iosReviewService: true,
    appleReviewAllowedIdentityKeys: new Set(allowed.map((s) => identityKeyFromSubject(s))),
    reviewAccessEnabled: true,
  };
}

function bearer(sub: string): Record<string, string> {
  return { authorization: `Bearer ${signHs256(SECRET, { sub })}` };
}

/** Catch-all so near-miss variants without a real route reach the gate and are routable once granted. */
const registerSyntheticRoutes: EnergyWalletRouteRegistrar = async (app) => {
  app.post('/v1/*', async () => ({ ok: true, catchAll: true }));
};

const openApps: FastifyInstance[] = [];

async function gateApp(config: AppConfig, grantImpl: (k: string, n: number) => Promise<boolean> = async () => false) {
  const grant = vi.fn(grantImpl);
  const options: BuildOptions = {
    config,
    fetchImpl: defaultFetch,
    logger: false,
    appCheck: new StaticAppCheckVerifier(APP_CHECK_TOKEN),
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    premiumAckTimer: createFakePremiumAckTimer().scheduler,
    registerReviewAccess: registerSyntheticRoutes,
    iosReviewAccessActive: grant,
    iosReviewGrantExemptPaths: new Set([SYNTHETIC_EXEMPT]),
  };
  const app = await buildServer(options);
  openApps.push(app);
  return { app, grant };
}

function expectGateEnvelope(body: unknown): void {
  expect(body).toMatchObject({ success: false });
  expect((body as { error?: unknown }).error).toBeDefined();
  expect(body).not.toHaveProperty('status');
}

afterEach(async () => {
  while (openApps.length) await openApps.pop()!.close();
});

describe('IOS-REL-06A Apple notification path is exempt from the review gate (exact match)', () => {
  it('unauthenticated POST reaches the notification handler (no Firebase auth, grant never consulted)', async () => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'POST', url: APPLE_NOTICE, payload: {} });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual(HANDLER_EMPTY_BODY_REPLY);
    expect(grant).not.toHaveBeenCalled();
  });

  it('query string is stripped before the match: still reaches the handler', async () => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'POST', url: `${APPLE_NOTICE}?x=1`, payload: {} });
    expect(res.json()).toEqual(HANDLER_EMPTY_BODY_REPLY);
    expect(grant).not.toHaveBeenCalled();
  });

  it('the exemption runs before the empty-allowlist check (like /health and /internal/)', async () => {
    const { app, grant } = await gateApp(gateConfig([]));
    const res = await app.inject({ method: 'POST', url: APPLE_NOTICE, payload: {} });
    expect(res.json()).toEqual(HANDLER_EMPTY_BODY_REPLY);
    expect(grant).not.toHaveBeenCalled();
  });

  it.each(NEAR_MISS_PATHS)('near-miss %s without auth -> 401 from the gate (handler not reached)', async (url) => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'POST', url, payload: {} });
    expect(res.statusCode).toBe(401);
    expectGateEnvelope(res.json());
    expect(grant).not.toHaveBeenCalled();
  });

  it.each(NEAR_MISS_PATHS)('near-miss %s with empty allowlist -> 403 from the gate', async (url) => {
    const { app, grant } = await gateApp(gateConfig([]));
    const res = await app.inject({ method: 'POST', url, payload: {} });
    expect(res.statusCode).toBe(403);
    expectGateEnvelope(res.json());
    expect(grant).not.toHaveBeenCalled();
  });

  it.each(NEAR_MISS_PATHS)('near-miss %s with allowed UID and no grant -> 403 (grant consulted)', async (url) => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'POST', url, headers: bearer(ALLOWED_SUB), payload: {} });
    expect(res.statusCode).toBe(403);
    expectGateEnvelope(res.json());
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('control: near-miss paths are routable (catch-all) once the full gate passes, so the 401/403 above come from the gate', async () => {
    const { app, grant } = await gateApp(gateConfig(), async () => true);
    for (const url of NEAR_MISS_PATHS.filter((p) => !p.endsWith('/google'))) {
      const res = await app.inject({ method: 'POST', url, headers: bearer(ALLOWED_SUB), payload: {} });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, catchAll: true });
    }
    expect(grant).toHaveBeenCalledTimes(NEAR_MISS_PATHS.length - 1);
  });
});
