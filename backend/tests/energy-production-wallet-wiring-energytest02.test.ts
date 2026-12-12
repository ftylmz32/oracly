/**
 * ENERGY-TEST-02 — production energy wallet wiring at RUNTIME (K_SERVICE = the production service)
 * without Play credentials (LOCAL ONLY).
 *
 * PO-approved contract (option A): the production service identity matches, no Play credentials
 * → POST /v1/energy/purchases answers 503 `internal_error` (the pack service IS wired; the Play
 * verifier fails closed with `provider_not_configured` before any network call). The service
 * identity mismatch case (503 `no_configuration`) stays in energy-packs-qa-fix22.test.ts.
 *
 * The REAL production code runs: loadConfig, the startup gate, productionEnergyCatalog,
 * createEnergyWallet / createEnergyStorePacks / createEnergyStoreNotices and
 * registerEnergyWalletRoutes on a bare Fastify instance (buildServer is NOT used: it would build a
 * real Firestore client). Unlike fix22, the gate env stays stubbed while the routes are registered
 * AND called, so the runtime K_SERVICE re-checks (walletLedgerTarget / prodAllowed) see the
 * production service. Durable store: MemoryDocumentStore. `fetch` is a recording stub,
 * `GoogleAuth` a counting mock (no ADC file or metadata server is read), HS256 stands in for
 * Firebase JWKS. Subjects and tokens are SYNTHETIC. Not emulator, store, device or production
 * evidence.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { SignJWT } from 'jose';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { APPROVED_ENERGY_PACK_PRODUCTS } from '../src/billing/energy-pack-products.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { LIVE_PROJECT_ID, PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE, PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';

const fake = vi.hoisted(() => ({ authConstructions: 0 }));

vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class GoogleAuth {
    constructor() {
      fake.authConstructions += 1;
    }
    async getClient() {
      return { getAccessToken: async () => ({ token: 'energytest02-synthetic-access-token' }) };
    }
  }
  return { ...actual, GoogleAuth };
});

const PKG = 'app.oracly';
const PACK_IDS = Object.keys(APPROVED_ENERGY_PACK_PRODUCTS);
const JWT_SECRET = new TextEncoder().encode('energytest02-synthetic-jwt-secret-0123456789');
const APP_CHECK = 'energytest02-app-check';
const GATE_KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

type Process = {
  app: FastifyInstance;
  store: MemoryDocumentStore;
  calls: string[];
  config: import('../src/config.js').AppConfig;
};

/** Fresh module graph: loadConfig + the real startup gate only (nothing else is evaluated). */
async function acceptConfig(service: string, extra: Record<string, string>) {
  vi.resetModules();
  const gateEnv: Record<string, string> = {
    APP_ENV: 'production', NODE_ENV: 'production', K_SERVICE: service, FIREBASE_PROJECT_ID: LIVE_PROJECT_ID,
    ...(service === PLAY_QA_SERVICE ? { FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID } : {}),
  };
  for (const key of GATE_KEYS) vi.stubEnv(key, gateEnv[key] as string);
  const { loadConfig } = await import('../src/config.js');
  const config = loadConfig({ OPENAI_API_KEY: '', OPENAI_VISION: 'false', ...gateEnv, ...extra } as NodeJS.ProcessEnv);
  const gate = await import('../src/firestore-target-startup-gate.js');
  gate.assertFirestoreStartupTarget({
    snapshot: gate.readFirestoreEnvSnapshot(process.env), config, recheck: gate.readFirestoreEnvSnapshot(process.env),
  });
  return config;
}

/**
 * Fresh graph: loadConfig + the real startup gate, then the energy wallet routes. The gate env
 * is NOT unstubbed here: it stays in force for registration and for every route call
 * (afterEach / afterAll clean it up).
 */
async function startProcess(service: string, extra: Record<string, string>): Promise<Process> {
  const config = await acceptConfig(service, extra);
  const store = new MemoryDocumentStore();
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string | URL) => {
    calls.push(String(input));
    return new Response('{}', { status: 599 });
  });
  const { JwksAuthenticationService } = await import('../src/auth/jwt-jwks.js');
  const { Hs256AuthenticationService } = await import('../src/auth/jwt-hs256.js');
  vi.spyOn(JwksAuthenticationService, 'fromUrl').mockImplementation(
    (_url, env) => new Hs256AuthenticationService(JWT_SECRET, env) as never,
  );
  const { registerEnergyWalletRoutes } = await import('../src/routes/energy-wallet.js');
  const { systemClock } = await import('../src/reading/clock.js');
  const app = Fastify();
  app.decorateRequest('identityKey', '');
  app.decorateRequest('authSubject', '');
  app.decorateRequest('signInProvider', '');
  await registerEnergyWalletRoutes(app, config, {
    firestore: store,
    clock: systemClock(),
    appCheck: { mode: 'verify', verify: async (t: unknown) => (t === APP_CHECK ? { ok: true } : { ok: false, reason: 'invalid' }) },
    sharedWindowStore: { consume: async () => true },
  });
  return { app, store, calls, config };
}

async function headers(sub: string) {
  const jwt = await new SignJWT({ firebase: { sign_in_provider: 'google.com' } })
    .setProtectedHeader({ alg: 'HS256' }).setSubject(sub).setExpirationTime('10m')
    .setIssuer(`https://securetoken.google.com/${LIVE_PROJECT_ID}`).setAudience(LIVE_PROJECT_ID).sign(JWT_SECRET);
  return { authorization: `Bearer ${jwt}`, 'x-firebase-appcheck': APP_CHECK };
}

const docs = (p: Process, prefix: string) => [...p.store.docs.keys()].filter((k) => k.startsWith(prefix));

describe('ENERGY-TEST-02 — production energy wallet wiring at runtime (K_SERVICE = production service)', () => {
  it('no Play credentials: wired pack service, 503 internal_error, balance unchanged, no ledger records, no Play call', async () => {
    const prod = await startProcess(PRODUCTION_SERVICE, { GOOGLE_PLAY_PACKAGE_NAME: PKG });
    // runtime identity really is the production service while the routes run
    expect(process.env.K_SERVICE === PRODUCTION_SERVICE).toBe(true);
    expect(prod.config.appEnv).toBe('production');
    expect(prod.config.firestoreDatabaseId === '(default)').toBe(true);
    expect(prod.config.googlePlayCredentials).toBeNull();
    expect(prod.config.googlePlayUseAdc).toBe(false);

    // catalog: the approved packs resolve 20 / 60 / 200 on the production service
    const catalog = await import('../src/energy/energy-catalog.js');
    expect(catalog.productionEnergyCatalog()).not.toBe(catalog.EMPTY_ENERGY_CATALOG);
    expect(PACK_IDS.map((id) => catalog.productionEnergyCatalog().resolve('play_purchase', id))).toEqual([20, 60, 200]);

    // wiring: the real composition gives a production ledger and a pack service (not the no_configuration branch)
    const wiring = await import('../src/routes/energy-wallet-wiring.js');
    const { systemClock } = await import('../src/reading/clock.js');
    const wallet = wiring.createEnergyWallet(prod.config, { firestore: prod.store, clock: systemClock(), rateLimiter: null });
    expect(wallet.ledger).not.toBeNull();
    expect(wallet.packs).not.toBeNull();
    expect(wiring.createEnergyStorePacks(prod.config, prod.store, systemClock()).packs).not.toBeNull();

    const h = await headers('energytest02-a');
    const before = await prod.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: h });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().data.available).toBe(0);
    const storeBefore = [...prod.store.docs.keys()].sort();

    for (const [i, productId] of PACK_IDS.entries()) {
      const res = await prod.app.inject({
        method: 'POST', url: '/v1/energy/purchases', headers: h,
        payload: { platform: 'android', productId, purchaseToken: `energytest02-tok-${i}`, amount: 999999 },
      });
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json()).toEqual({ success: false, error: { code: 'internal_error' } });
    }

    const after = await prod.app.inject({ method: 'GET', url: '/v1/energy/balance', headers: h });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json()).toEqual(before.json());

    expect(docs(prod, 'energyLots/')).toEqual([]);
    expect(docs(prod, 'energyBalances/')).toEqual([]);
    expect(docs(prod, 'energyPackDeliveries/')).toEqual([]);
    expect([...prod.store.docs.keys()].sort()).toEqual(storeBefore);

    expect(prod.calls).toEqual([]);
    expect(fake.authConstructions).toBe(0);

    // refund notice on the same production wiring: no Play read without credentials, no record
    const notices = wiring.createEnergyStoreNotices(prod.config, { firestore: prod.store, clock: systemClock() });
    expect(await notices({ platform: 'android', noticeId: 'play:energytest02', purchaseToken: 'energytest02-tok-0', productId: null, intent: 'revoke' }))
      .toBeNull();
    expect(prod.calls).toEqual([]);
    expect(fake.authConstructions).toBe(0);
  });

  it('spend / ad activation defaults are unchanged on the production service', async () => {
    const prod = await startProcess(PRODUCTION_SERVICE, { GOOGLE_PLAY_PACKAGE_NAME: PKG });
    const config = await import('../src/config.js');
    expect(config.COFFEE_SPEND_PRODUCTION_ENABLED).toBe(false);
    expect(prod.config.coffeeSpendOrchestratorEnabled).toBe(false);
    expect(prod.config.energyAds?.newAdAttemptsEnabled).toBe(false);
    expect(config.productionEnergyAuthorized({
      serviceName: PRODUCTION_SERVICE, firestoreDatabaseId: prod.config.firestoreDatabaseId, appEnv: prod.config.appEnv,
      rawFlag: undefined,
    })).toBe(false);
    const res = await prod.app.inject({ method: 'POST', url: '/v1/energy/ad-attempts', headers: await headers('energytest02-a'), payload: {} });
    expect(res.statusCode, res.body).toBe(503);
    expect(res.json()).toEqual({ success: false, error: { code: 'no_configuration' } });
    expect(prod.calls).toEqual([]);
  });

  it('isolation: the production config never reaches the QA target', async () => {
    const prod = await startProcess(PRODUCTION_SERVICE, { GOOGLE_PLAY_PACKAGE_NAME: PKG });
    const { energyLedgerTarget } = await import('../src/energy/verifiers/energy-ledger-target.js');
    const { createProductionEnergyVerifiers } = await import('../src/energy/verifiers/production-energy-verifiers.js');
    expect(prod.config.playQaService).toBe(false);
    expect(energyLedgerTarget(prod.config)).toBe('production');
    expect(createProductionEnergyVerifiers(prod.config).ledgerTarget).toBe('production');
    // runtime re-check with the QA service identity: walletLedgerTarget / prodAllowed close, never 'qa'
    vi.stubEnv('K_SERVICE', PLAY_QA_SERVICE);
    vi.stubEnv('FIRESTORE_DATABASE_ID', PLAY_QA_DATABASE_ID);
    // Catalog semantics: energy-catalog.ts caches its decision per accepted config object on the FIRST
    // productionEnergyCatalog() call (energy-catalog.ts:52/:69). Route registration above already made that
    // call under the production identity, so a later env change does not re-decide the catalog (Cloud Run
    // K_SERVICE is fixed for the process lifetime). The catalog under a mismatched identity is proven in a
    // clean module graph in the next test; the wallet (walletLedgerTarget) re-checks live and closes here.
    const wiring = await import('../src/routes/energy-wallet-wiring.js');
    const { systemClock } = await import('../src/reading/clock.js');
    const wallet = wiring.createEnergyWallet(prod.config, { firestore: prod.store, clock: systemClock(), rateLimiter: null });
    expect(wallet.ledger).toBeNull();
    expect(wallet.packs).toBeNull();
    expect(energyLedgerTarget(prod.config)).toBe('production');
    expect(prod.calls).toEqual([]);
  });

  it('isolation: production config accepted, first catalog decision under the QA identity → empty catalog, closed wallet', async () => {
    const config = await acceptConfig(PRODUCTION_SERVICE, { GOOGLE_PLAY_PACKAGE_NAME: PKG });
    const calls: string[] = [];
    vi.stubGlobal('fetch', async (input: string | URL) => {
      calls.push(String(input));
      return new Response('{}', { status: 599 });
    });
    // runtime identity switched BEFORE any route registration or catalog call in this module graph
    vi.stubEnv('K_SERVICE', PLAY_QA_SERVICE);
    vi.stubEnv('FIRESTORE_DATABASE_ID', PLAY_QA_DATABASE_ID);
    const catalog = await import('../src/energy/energy-catalog.js');
    expect(catalog.productionEnergyCatalog()).toBe(catalog.EMPTY_ENERGY_CATALOG);
    expect(PACK_IDS.map((id) => catalog.productionEnergyCatalog().resolve('play_purchase', id))).toEqual([null, null, null]);
    const wiring = await import('../src/routes/energy-wallet-wiring.js');
    const { systemClock } = await import('../src/reading/clock.js');
    const store = new MemoryDocumentStore();
    const wallet = wiring.createEnergyWallet(config, { firestore: store, clock: systemClock(), rateLimiter: null });
    expect(wallet.ledger).toBeNull();
    expect(wallet.packs).toBeNull();
    const { energyLedgerTarget } = await import('../src/energy/verifiers/energy-ledger-target.js');
    expect(energyLedgerTarget(config)).toBe('production');
    expect(calls).toEqual([]);
    expect(fake.authConstructions).toBe(0);
  });

  it('isolation: a Play QA service config never reaches the production target', async () => {
    const qa = await startProcess(PLAY_QA_SERVICE, { GOOGLE_PLAY_PACKAGE_NAME: PKG });
    const { energyLedgerTarget } = await import('../src/energy/verifiers/energy-ledger-target.js');
    const { createProductionEnergyVerifiers } = await import('../src/energy/verifiers/production-energy-verifiers.js');
    expect(qa.config.playQaService).toBe(true);
    // runtime identity flipped to the production service: the playQaService branch keeps 'qa'
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    vi.stubEnv('FIRESTORE_DATABASE_ID', undefined as unknown as string);
    expect(energyLedgerTarget(qa.config)).toBe('qa');
    expect(createProductionEnergyVerifiers(qa.config).ledgerTarget).toBe('qa');
    const wiring = await import('../src/routes/energy-wallet-wiring.js');
    const { systemClock } = await import('../src/reading/clock.js');
    const wallet = wiring.createEnergyWallet(qa.config, { firestore: qa.store, clock: systemClock(), rateLimiter: null });
    expect(wallet.ledger).not.toBeNull();
    expect(createProductionEnergyVerifiers(qa.config).ledgerTarget).not.toBe('production');
    expect(qa.calls).toEqual([]);
  });
});
