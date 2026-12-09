/**
 * D-197 / P1-1 compensation (Security option A) — the REAL entry point
 * (src/index.ts, imported in-process) in a locked production configuration
 * whose Firestore client cannot be built must refuse to start with exactly
 * `ai_consent_store_unavailable`:
 *   WP2 gate accepts → WP3 factory `construct_failed` (×5 wiring sites) →
 *   production-wiring firestore null → wireAiConsent null → buildServer
 *   refuses → the top-level await of index.ts rejects (no listener).
 *
 * Why the real index.ts (not the M3b mirror): this test proves the process-
 * level refusal path of the actual entry point; it needs no mirror because it
 * asserts only the outcome, the order of SDK attempts and the absence of
 * network / listen. The child-process test (startup-fail-closed T6–T7) cannot
 * do this without a live project id (D161-BE-9) — T6–T7 stay unchanged.
 *
 * Isolation: every SDK the startup graph imports is a zero-parameter factory
 * mock (the Firestore constructor THROWS and counts); a check before importing
 * index.ts fails the test unless the Firestore export is that mock. The live
 * project id is set on process.env ONLY in this in-process test and restored
 * afterwards; ORACLY_SKIP_DOTENV=1 so no .env file is read. fetch, socket
 * connect and server listen are spied (0 calls expected). Not production
 * evidence.
 */
import { createRequire } from 'node:module';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const p11 = vi.hoisted(() => ({
  firestoreCalls: [] as Array<{ settings: unknown; site: string }>,
  other: { storage: 0, googleAuth: 0, oauth2: 0, jwks: 0, apple: 0 },
}));

vi.mock('@google-cloud/firestore', () => {
  const Firestore = vi.fn(function FirestoreThrowingMock(settings?: unknown) {
    const frame = (new Error().stack ?? '').split('\n').find((line) => /[\\/]src[\\/]/.test(line)) ?? '';
    const site = /[\\/]src[\\/]([^:()]+\.ts)/.exec(frame);
    p11.firestoreCalls.push({ settings, site: site ? site[1].replace(/\\/g, '/') : 'unknown' });
    throw new Error('p11-mock-firestore-ctor');
  });
  Object.assign(Firestore, { __p11Mock: true });
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __p11FactoryMock: true };
});
vi.mock('@google-cloud/storage', () => ({ Storage: vi.fn(function StorageMock() { p11.other.storage += 1; }), __p11FactoryMock: true }));
vi.mock('google-auth-library', () => ({
  GoogleAuth: vi.fn(function GoogleAuthMock() { p11.other.googleAuth += 1; }),
  OAuth2Client: vi.fn(function OAuth2Mock() { p11.other.oauth2 += 1; }),
  __p11FactoryMock: true,
}));
vi.mock('jose', () => ({
  createRemoteJWKSet: vi.fn(() => { p11.other.jwks += 1; return vi.fn(() => Promise.reject(new Error('p11-mock-io'))); }),
  jwtVerify: vi.fn(() => Promise.reject(new Error('p11-mock-io'))),
  __p11FactoryMock: true,
}));
vi.mock('@apple/app-store-server-library', () => {
  const AppStoreServerAPIClient = vi.fn(function AppleClientMock() { p11.other.apple += 1; });
  const SignedDataVerifier = vi.fn(function AppleVerifierMock() { p11.other.apple += 1; });
  class ReceiptUtility { extractTransactionIdFromAppReceipt() { return null; } }
  class VerificationException extends Error {}
  return {
    AppStoreServerAPIClient, SignedDataVerifier, ReceiptUtility, VerificationException,
    Environment: { PRODUCTION: 'Production', SANDBOX: 'Sandbox', XCODE: 'Xcode', LOCAL_TESTING: 'LocalTesting' },
    Status: { ACTIVE: 1, EXPIRED: 2, BILLING_RETRY: 3, BILLING_GRACE_PERIOD: 4, REVOKED: 5 },
    VerificationStatus: { OK: 0, VERIFICATION_FAILURE: 1 },
    Type: { AUTO_RENEWABLE_SUBSCRIPTION: 'Auto-Renewable Subscription' },
    OrderLookupStatus: { VALID: 0, INVALID: 1 },
    __p11FactoryMock: true,
  };
});

const SET: Record<string, string> = {
  ORACLY_SKIP_DOTENV: '1',
  K_SERVICE: 'oracly-api',
  APP_ENV: 'production',
  NODE_ENV: 'production',
  FIREBASE_PROJECT_ID: 'oracly-7f613',
  AI_JWT_SECRET: 'p11-sentinel-secret',
  AI_JWT_ISSUER: 'https://issuer.example',
  AI_JWT_AUDIENCE: 'p11-aud',
  OPENAI_API_KEY: 'p11-sentinel-openai',
  METADATA_SERVER_DETECTION: 'none',
  HOST: '127.0.0.1',
  PORT: '0',
};
const REMOVE = [
  'CLOUD_RUN_JOB', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN',
  'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_PROJECT', 'GCLOUD_PROJECT', 'STORAGE_EMULATOR_HOST',
  'READING_STAGING_BUCKET', 'READING_TASK_QUEUE', 'READING_TASK_TARGET_URL', 'READING_TASK_AUDIENCE',
  'READING_TASK_SERVICE_ACCOUNT', 'ORACLY_READING_BILLING_QA', 'AI_JWKS_URL', 'ORACLY_ENTITLEMENT_DURABLE',
];
const saved = new Map<string, string | undefined>();

beforeEach(() => {
  for (const key of [...Object.keys(SET), ...REMOVE]) saved.set(key, process.env[key]);
  for (const key of REMOVE) delete process.env[key];
  for (const [key, value] of Object.entries(SET)) process.env[key] = value;
  p11.firestoreCalls.length = 0;
  for (const key of Object.keys(p11.other) as Array<keyof typeof p11.other>) p11.other[key] = 0;
});

afterEach(() => {
  for (const [key, value] of saved) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  saved.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('P1-1 — locked production, Firestore cannot be built → real entry point refuses with ai_consent_store_unavailable', () => {
  it('P11-01 gate accepts, factory construct_failed ×5, consent store null → index.ts rejects with exactly ai_consent_store_unavailable; no firestore_target code, no network, no listen', async () => {
    vi.resetModules();
    // (i) fail-closed precondition: the Firestore export must be the throwing mock.
    const sdk = (await import('@google-cloud/firestore')) as unknown as { Firestore: unknown; __p11FactoryMock?: boolean };
    expect(sdk.__p11FactoryMock).toBe(true);
    expect(vi.isMockFunction(sdk.Firestore)).toBe(true);
    expect((sdk.Firestore as { __p11Mock?: boolean }).__p11Mock).toBe(true);
    expect(process.env.ORACLY_SKIP_DOTENV).toBe('1');

    // (iv) network / listen spies.
    const fetchStub = vi.fn(() => Promise.reject(new Error('p11-fetch-blocked')));
    vi.stubGlobal('fetch', fetchStub);
    const connectSpy = vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket) {
      throw new Error('p11-connect-blocked');
    });
    const listenSpy = vi.spyOn(net.Server.prototype, 'listen').mockImplementation(function (this: net.Server) {
      throw new Error('p11-listen-blocked');
    });
    const infos: unknown[] = [];
    vi.spyOn(console, 'info').mockImplementation((line: unknown) => { infos.push(line); });

    let error: unknown = null;
    try {
      await import('../src/index.ts');
    } catch (e) {
      error = e;
    }

    // (iii) the refusal is the consent startup gate, exactly.
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).toBe('AiConsentStartupError');
    expect((error as Error).message).toBe('ai_consent_store_unavailable');
    expect((error as { code?: string }).code).toBe('ai_consent_store_unavailable');
    expect((error as Error).message).not.toMatch(/firestore_target:|firestore_client:/);
    const text = `${(error as Error).stack ?? ''}`;
    expect(text).not.toContain('p11-sentinel-secret');
    expect(text).not.toContain('p11-sentinel-openai');

    // Gate accepted (marker written once) BEFORE any SDK attempt.
    expect(infos.filter((l) => typeof l === 'string' && l.includes('firestore_target_gate_accepted'))).toHaveLength(1);

    // WP3: exactly 5 construction attempts, all through the central factory,
    // all with the gate target; no WP4 direct path is reached before the refusal.
    expect(p11.firestoreCalls.map((c) => c.site)).toEqual(Array(5).fill('firestore-client-factory.ts'));
    for (const c of p11.firestoreCalls) expect(c.settings).toEqual({ projectId: 'oracly-7f613', databaseId: '(default)' });

    // (ii) the real SDK was never loaded (zero-parameter factory mock), so no real constructor exists.
    const cache = Object.keys(createRequire(import.meta.url).cache);
    expect(cache.filter((p) => /[\\/]node_modules[\\/]@google-cloud[\\/](firestore|firestore-api)[\\/]/.test(p))).toEqual([]);

    // (iv) no network, no listener.
    expect(fetchStub).not.toHaveBeenCalled();
    expect(connectSpy).not.toHaveBeenCalled();
    expect(listenSpy).not.toHaveBeenCalled();
    // Only the App Check JWKS factory ran (inside buildServer, before the consent check); no other SDK client.
    expect(p11.other).toEqual({ storage: 0, googleAuth: 0, oauth2: 0, jwks: 1, apple: 0 });
  });
});
