/**
 * IOS-REL-05B — iOS review service gate (src/server.ts global preHandler): the grant-exempt
 * path set is injected by the composition root as a plain `ReadonlySet<string>`.
 *
 * Uses a SYNTHETIC exempt set (`/v1/test-exempt`) and synthetic routes registered through the
 * mandatory route-registrar option. No reviewer module is imported and no reviewer route path
 * appears here. Gate order under test (unchanged):
 *   health/internal exemptions -> empty allowlist 403 -> auth 401 -> UID allowlist 403
 *   -> exempt-path check -> active grant 403.
 * An exempt path never skips auth, the UID allowlist or route-level App Check.
 *
 * HS256 test tokens with a fixed test secret, StaticAppCheckVerifier, in-memory stores,
 * fake OpenAI fetch (never called). No network, no credentials, no Firestore, no production.
 * Not production or device evidence.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import type { AppConfig } from '../src/config.js';
import { StaticAppCheckVerifier } from '../src/auth/app-check.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { requireAppCheck } from '../src/middleware/app-check.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  buildServer,
  SERVER_IOS_REVIEW_EXEMPT_PATHS_INVALID,
  SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING,
  type BuildOptions,
  type EnergyWalletRouteRegistrar,
} from '../src/server.js';
import { createFakePremiumAckTimer, defaultFetch } from './helpers-app.js';
import { signHs256, testConfig } from './helpers-core.js';

const SECRET = 'iosrel05b-test-only-hs256-secret-0123456789';
const ALLOWED_SUB = 'allowedReviewer05b';
const OTHER_SUB = 'notAllowedUser05b';
const APP_CHECK_TOKEN = 'iosrel05b-app-check';
const EXEMPT = '/v1/test-exempt';
const PLAIN = '/v1/test-plain';

type GateConfigOptions = { iosReview?: boolean; allowed?: readonly string[] };

function gateConfig({ iosReview = true, allowed = [ALLOWED_SUB] }: GateConfigOptions = {}): AppConfig {
  const base = testConfig({ AI_JWT_SECRET: SECRET });
  return {
    ...base,
    iosReviewService: iosReview,
    appleReviewAllowedIdentityKeys: new Set(allowed.map((s) => identityKeyFromSubject(s))),
    // Grant flag on, so the grant step is decided by the injected verifier below.
    reviewAccessEnabled: true,
  };
}

function bearer(sub: string): Record<string, string> {
  return { authorization: `Bearer ${signHs256(SECRET, { sub })}` };
}

const appCheckOk = { 'X-Firebase-AppCheck': APP_CHECK_TOKEN };

/** Synthetic routes: the exempt one carries route-level App Check, like the real grant routes. */
const registerSyntheticRoutes: EnergyWalletRouteRegistrar = async (app, _config, deps) => {
  app.get(EXEMPT, { preHandler: [requireAppCheck(deps.appCheck)] }, async (request) => ({
    ok: true,
    exempt: true,
    hasIdentity: Boolean(request.identityKey),
  }));
  app.get(PLAIN, async () => ({ ok: true, exempt: false }));
  // Catch-all so near-miss variants of the exempt path reach the gate instead of a 404.
  app.get('/v1/*', async () => ({ ok: true, catchAll: true }));
};

const openApps: FastifyInstance[] = [];

async function gateApp(
  config: AppConfig,
  extra: { exempt?: ReadonlySet<string> | undefined; omitExempt?: boolean; grant?: (k: string, n: number) => Promise<boolean> } = {},
) {
  const grant = vi.fn(extra.grant ?? (async () => false));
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
    ...(extra.omitExempt ? {} : { iosReviewGrantExemptPaths: 'exempt' in extra ? extra.exempt : new Set([EXEMPT]) }),
  };
  const app = await buildServer(options);
  openApps.push(app);
  return { app, grant };
}

afterEach(async () => {
  while (openApps.length) await openApps.pop()!.close();
});

describe('IOS-REL-05B gate order with a synthetic exempt path', () => {
  it('exempt path without auth -> 401 (auth is never skipped)', async () => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'GET', url: EXEMPT, headers: appCheckOk });
    expect(res.statusCode).toBe(401);
    expect(grant).not.toHaveBeenCalled();
  });

  it('exempt path with an authenticated UID outside the allowlist -> 403', async () => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'GET', url: EXEMPT, headers: { ...bearer(OTHER_SUB), ...appCheckOk } });
    expect(res.statusCode).toBe(403);
    expect(grant).not.toHaveBeenCalled();
  });

  it('empty allowlist -> 403 on exempt and plain paths, even with a valid token, before auth', async () => {
    const { app, grant } = await gateApp(gateConfig({ allowed: [] }));
    for (const url of [EXEMPT, PLAIN]) {
      expect((await app.inject({ method: 'GET', url, headers: { ...bearer(ALLOWED_SUB), ...appCheckOk } })).statusCode).toBe(403);
      // No token at all: still 403 (the empty-allowlist check runs before auth).
      expect((await app.inject({ method: 'GET', url, headers: appCheckOk })).statusCode).toBe(403);
    }
    expect(grant).not.toHaveBeenCalled();
  });

  it('exempt path with auth + allowed UID and NO grant -> passes the grant step (grant never consulted)', async () => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'GET', url: EXEMPT, headers: { ...bearer(ALLOWED_SUB), ...appCheckOk } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true, exempt: true, hasIdentity: true });
    expect(grant).not.toHaveBeenCalled();
  });

  it('exempt path still runs route-level App Check after the gate -> 401 without App Check', async () => {
    const { app } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'GET', url: EXEMPT, headers: bearer(ALLOWED_SUB) });
    expect(res.statusCode).toBe(401);
  });

  it('non-exempt path with auth + allowed UID and no grant -> 403 (grant consulted once)', async () => {
    const { app, grant } = await gateApp(gateConfig());
    const res = await app.inject({ method: 'GET', url: PLAIN, headers: { ...bearer(ALLOWED_SUB), ...appCheckOk } });
    expect(res.statusCode).toBe(403);
    expect(grant).toHaveBeenCalledTimes(1);
    expect(grant.mock.calls[0][0]).toBe(identityKeyFromSubject(ALLOWED_SUB));
  });

  it('non-exempt path: a throwing grant verifier fails closed -> 403', async () => {
    const { app } = await gateApp(gateConfig(), { grant: async () => { throw new Error('store down'); } });
    const res = await app.inject({ method: 'GET', url: PLAIN, headers: bearer(ALLOWED_SUB) });
    expect(res.statusCode).toBe(403);
  });

  it('positive control: non-exempt path with an active grant -> 200', async () => {
    const { app, grant } = await gateApp(gateConfig(), { grant: async () => true });
    const res = await app.inject({ method: 'GET', url: PLAIN, headers: bearer(ALLOWED_SUB) });
    expect(res.statusCode).toBe(200);
    expect(grant).toHaveBeenCalledTimes(1);
  });

  it('exact match only: query is stripped, but suffix / case / trailing-slash variants are not exempt', async () => {
    const { app } = await gateApp(gateConfig());
    const ok = await app.inject({ method: 'GET', url: `${EXEMPT}?x=1`, headers: { ...bearer(ALLOWED_SUB), ...appCheckOk } });
    // Query passes the gate as the exact path; the synthetic route has no query schema.
    expect(ok.statusCode).toBe(200);
    for (const url of [`${EXEMPT}/`, '/v1/TEST-EXEMPT', `${EXEMPT}x`]) {
      const res = await app.inject({ method: 'GET', url, headers: { ...bearer(ALLOWED_SUB), ...appCheckOk } });
      expect(res.statusCode).toBe(403);
    }
    // Control: the same variants are routable (catch-all) once a grant is active.
    const { app: granted } = await gateApp(gateConfig(), { grant: async () => true });
    for (const url of [`${EXEMPT}/`, '/v1/TEST-EXEMPT', `${EXEMPT}x`]) {
      const res = await granted.inject({ method: 'GET', url, headers: bearer(ALLOWED_SUB) });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ ok: true, catchAll: true });
    }
  });

  it('the caller set is snapshotted at startup: adding to it later does not widen the exemption', async () => {
    const callerSet = new Set([EXEMPT]);
    const { app, grant } = await gateApp(gateConfig(), { exempt: callerSet });
    callerSet.add(PLAIN);
    const res = await app.inject({ method: 'GET', url: PLAIN, headers: bearer(ALLOWED_SUB) });
    expect(res.statusCode).toBe(403);
    expect(grant).toHaveBeenCalledTimes(1);
  });
});

describe('IOS-REL-05B fail-closed startup', () => {
  it('iosReviewService with the option missing -> startup throws (missing)', async () => {
    await expect(gateApp(gateConfig(), { omitExempt: true })).rejects.toThrow(SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING);
    await expect(gateApp(gateConfig(), { exempt: undefined })).rejects.toThrow(SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING);
  });

  it('iosReviewService with an empty set -> startup throws (missing)', async () => {
    await expect(gateApp(gateConfig(), { exempt: new Set() })).rejects.toThrow(SERVER_IOS_REVIEW_EXEMPT_PATHS_MISSING);
  });

  it.each([
    ['not under /v1/', '/x'],
    ['query mark', '/v1/a?b'],
    ['fragment mark', '/v1/a#b'],
    ['relative', 'v1/a'],
    ['empty string', ''],
  ])('invalid element (%s) -> startup throws (invalid)', async (_name, bad) => {
    await expect(gateApp(gateConfig(), { exempt: new Set([EXEMPT, bad]) })).rejects.toThrow(SERVER_IOS_REVIEW_EXEMPT_PATHS_INVALID);
  });

  it('invalid element is rejected even outside the iOS review service', async () => {
    await expect(gateApp(gateConfig({ iosReview: false }), { exempt: new Set(['/x']) })).rejects.toThrow(
      SERVER_IOS_REVIEW_EXEMPT_PATHS_INVALID,
    );
  });

  it('outside the iOS review service the option stays optional and no gate is installed', async () => {
    const { app, grant } = await gateApp(gateConfig({ iosReview: false }), { omitExempt: true });
    const res = await app.inject({ method: 'GET', url: PLAIN });
    expect(res.statusCode).toBe(200);
    expect(grant).not.toHaveBeenCalled();
  });
});
