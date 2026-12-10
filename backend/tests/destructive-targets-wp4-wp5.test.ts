/**
 * W-09 / WP4 + WP5 (D-198) — destructive paths (account deletion, deletion
 * codes, Firebase Auth user deletion) and Cloud Storage bound to the target the
 * WP2 startup gate REGISTERED in this process.
 *
 * Isolation (positive): `@google-cloud/firestore`, `@google-cloud/storage`
 * and `google-auth-library` are zero-parameter factory mocks with
 * constructor / request counters (no real module, no importOriginal). Each
 * test uses a fresh module graph; registration happens only on the real
 * startup path (process.env set in the test, read by the gate's reader,
 * frozen loadConfig result). The live project id appears only under the
 * mocks. No network, no real Auth, no real GCS, no production.
 */
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  firestore: [] as unknown[],
  storage: [] as unknown[],
  googleAuth: 0,
  authRequests: [] as Array<{ url: string; data: unknown }>,
}));

vi.mock('@google-cloud/firestore', () => {
  class Firestore {
    readonly __wp45Mock = true;
    constructor(settings?: unknown) { sdk.firestore.push(settings); }
    collection() { throw new Error('wp45-mock-io'); }
    runTransaction() { return Promise.reject(new Error('wp45-mock-io')); }
    batch() { throw new Error('wp45-mock-io'); }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __wp45FactoryMock: true };
});
vi.mock('@google-cloud/storage', () => {
  class Storage {
    readonly __wp45Mock = true;
    constructor(settings?: unknown) { sdk.storage.push(settings); }
    bucket() { throw new Error('wp45-mock-io'); }
  }
  return { Storage, __wp45FactoryMock: true };
});
vi.mock('google-auth-library', () => {
  class GoogleAuth {
    constructor() { sdk.googleAuth += 1; }
    async getClient() {
      return {
        request: async (input: { url: string; data: unknown }) => {
          sdk.authRequests.push({ url: input.url, data: input.data });
          return { status: 200, data: {} };
        },
      };
    }
  }
  class OAuth2Client {}
  return { GoogleAuth, OAuth2Client, __wp45FactoryMock: true };
});

import type { AppConfig } from '../src/config.js';

const KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN', 'STORAGE_EMULATOR_HOST'] as const;
type Env = Record<string, string>;
const saved: Record<string, string | undefined> = {};

const PROD: Env = { K_SERVICE: 'oracly-api', APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613' };
const PROD_BUCKET = 'wp45-production-staging-test';

type Gate = typeof import('../src/firestore-target-startup-gate.js');
type Qa = typeof import('../src/reading/reading-billing-qa.js');

async function graph() {
  vi.resetModules();
  const gate = await import('../src/firestore-target-startup-gate.js');
  const qa = await import('../src/reading/reading-billing-qa.js');
  const { loadConfig } = await import('../src/config.js');
  const deletion = await import('../src/account/account-deletion.js');
  const codes = await import('../src/routes/account-deletion-code.js');
  const authDeleter = await import('../src/account/firebase-auth-deleter.js');
  const staged = await import('../src/reading/staged-object-store.js');
  const cloud = await import('../src/cloud-target-clients.js');
  return { gate, qa, loadConfig, deletion, codes, authDeleter, staged, cloud };
}

function setEnv(env: Env) {
  for (const key of KEYS) {
    if (env[key] === undefined) delete process.env[key];
    else process.env[key] = env[key];
  }
}

function qaEnv(qa: Qa): Env {
  const origin = 'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app';
  return {
    K_SERVICE: qa.PLAY_QA_SERVICE, APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613',
    FIRESTORE_DATABASE_ID: qa.PLAY_QA_DATABASE_ID, ORACLY_READING_BILLING_QA: 'true', READING_STAGING_BUCKET: qa.PLAY_QA_STAGING_BUCKET,
    READING_TASK_QUEUE: qa.PLAY_QA_TASK_QUEUE, READING_TASK_TARGET_URL: `${origin}/internal/reading-tasks/process`, READING_TASK_AUDIENCE: origin,
    READING_TASK_SERVICE_ACCOUNT: 'oracly-api-qa-runtime@oracly-7f613.iam.gserviceaccount.com', GOOGLE_PLAY_USE_ADC: 'true', OPENAI_API_KEY: '',
  };
}

/** IOS-REL-04C B1 — the isolated iOS review service with its own DB / bucket / queue / account. */
function reviewEnv(qa: Qa): Env {
  return {
    K_SERVICE: qa.IOS_REVIEW_SERVICE, APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613',
    FIRESTORE_DATABASE_ID: qa.IOS_REVIEW_DATABASE_ID, APPLE_IAP_ENVIRONMENT: 'sandbox', READING_STAGING_BUCKET: qa.IOS_REVIEW_STAGING_BUCKET,
    READING_TASK_QUEUE: qa.IOS_REVIEW_TASK_QUEUE, READING_TASK_SERVICE_ACCOUNT: qa.IOS_REVIEW_RUNTIME_ACCOUNT, OPENAI_API_KEY: '',
  };
}

/** The real startup path: env on process.env, gate reader S0 / S1, frozen loadConfig. */
function startup(gate: Gate, loadConfig: (env: NodeJS.ProcessEnv) => AppConfig, env: Env): AppConfig {
  setEnv(env);
  const config = loadConfig({ ...env, PORT: '8080' });
  gate.assertFirestoreStartupTarget({ snapshot: gate.readFirestoreEnvSnapshot(process.env), config, recheck: gate.readFirestoreEnvSnapshot(process.env) });
  expect(gate.acceptedFirestoreTarget()).not.toBeNull();
  return config;
}

function ctorCounts() {
  return { firestore: sdk.firestore.length, storage: sdk.storage.length, googleAuth: sdk.googleAuth, authRequests: sdk.authRequests.length };
}
const ZERO = { firestore: 0, storage: 0, googleAuth: 0, authRequests: 0 };

function throws(fn: () => unknown): string {
  try { fn(); } catch (error) { return (error as Error).message; }
  throw new Error('expected a refusal');
}

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  sdk.firestore.length = 0; sdk.storage.length = 0; sdk.googleAuth = 0; sdk.authRequests.length = 0;
});
afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('WP4 / WP5 — no registration, fake decision, invalid match: SDK constructor 0', () => {
  it('D01 no gate registration: deletion repo, deletion codes, Auth deleter and staged objects all fail closed; no SDK constructor', async () => {
    const g = await graph();
    const config = g.loadConfig({ ...PROD, READING_STAGING_BUCKET: PROD_BUCKET, PORT: '8080' });
    expect(config.entitlementDurableRequired).toBe(true);
    await expect(g.deletion.createAccountDeletionRepository(config).deleteForIdentity('sub:x')).rejects.toThrow('account_deletion_storage_unavailable');
    await expect(g.codes.createDeletionCodeStore(config).issue('sub:x', 'x')).rejects.toThrow('deletion_code_storage_unavailable');
    await expect(g.authDeleter.createFirebaseAuthUserDeleter(config).deleteUser('uid-x')).rejects.toThrow('firebase_auth_delete_unavailable');
    await expect(g.staged.createReadingStagedObjectStore(config).delete('reading-staging/x')).rejects.toThrow('staged_object_storage_unavailable');
    expect(throws(() => g.cloud.stagingStorageFor(config))).toBe('cloud_target:target_missing');
    expect(ctorCounts()).toEqual(ZERO);
  });

  it('D02 fake decision: a caller-built snapshot decision is never registered → every destructive path refused, SDK 0', async () => {
    const g = await graph();
    const config = g.loadConfig({ ...PROD, READING_STAGING_BUCKET: PROD_BUCKET, PORT: '8080' });
    const target = g.gate.assertFirestoreStartupTarget({ snapshot: g.gate.readFirestoreEnvSnapshot({ ...PROD }), config, recheck: g.gate.readFirestoreEnvSnapshot({ ...PROD }) });
    expect(target.context).toBe('production');
    expect(g.gate.acceptedFirestoreTarget()).toBeNull();
    expect(throws(() => g.cloud.firebaseAuthDeletionProjectFor(config))).toBe('cloud_target:target_missing');
    expect(throws(() => g.cloud.stagingStorageFor(config))).toBe('cloud_target:target_missing');
    await expect(g.authDeleter.createFirebaseAuthUserDeleter(config).deleteUser('uid-x')).rejects.toThrow('firebase_auth_delete_unavailable');
    await expect(g.deletion.createAccountDeletionRepository(config).deleteForIdentity('sub:x')).rejects.toThrow('account_deletion_storage_unavailable');
    expect(ctorCounts()).toEqual(ZERO);
  });

  it('D03 invalid project / database / bucket match → refused, SDK 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, { ...PROD, READING_STAGING_BUCKET: PROD_BUCKET });
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, firebaseProjectId: 'oracly-other1' }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, firestoreDatabaseId: 'oracly-play-qa' }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: 'another-bucket' }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: g.qa.PLAY_QA_STAGING_BUCKET }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: null }))).toBe('cloud_target:bucket_missing');
    await expect(g.deletion.createAccountDeletionRepository({ ...config, readingStagingBucket: 'another-bucket' }).deleteForIdentity('sub:x')).rejects.toThrow('account_deletion_storage_unavailable');
    expect(sdk.storage).toHaveLength(0);
  });

  it('D04 production registered with the Play QA bucket as its own → bucket_mismatch (production never touches QA objects), Storage 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, { ...PROD, READING_STAGING_BUCKET: g.qa.PLAY_QA_STAGING_BUCKET });
    expect(throws(() => g.cloud.stagingStorageFor(config))).toBe('cloud_target:bucket_mismatch');
    expect(sdk.storage).toHaveLength(0);
  });

  it('D05 local / emulator registration: no approved bucket and no live Auth → target_not_live, Storage / GoogleAuth 0', async () => {
    const g = await graph();
    const env = { APP_ENV: 'development', NODE_ENV: 'test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)', ORACLY_ENTITLEMENT_DURABLE: 'true', READING_STAGING_BUCKET: 'local-bucket' };
    const config = startup(g.gate, g.loadConfig, env);
    expect(throws(() => g.cloud.stagingStorageFor(config))).toBe('cloud_target:target_not_live');
    expect(throws(() => g.cloud.firebaseAuthDeletionProjectFor(config))).toBe('cloud_target:target_not_live');
    await expect(g.authDeleter.createFirebaseAuthUserDeleter(config).deleteUser('uid-x')).rejects.toThrow('firebase_auth_delete_unavailable');
    expect(sdk.storage).toHaveLength(0);
    expect(sdk.googleAuth).toBe(0);
  });

  it('D06 storage emulator variable present at construction → env_changed, Storage 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, { ...PROD, READING_STAGING_BUCKET: PROD_BUCKET });
    process.env.STORAGE_EMULATOR_HOST = '127.0.0.1:9199';
    expect(throws(() => g.cloud.stagingStorageFor(config))).toBe('cloud_target:env_changed');
    expect(sdk.storage).toHaveLength(0);
  });

  it('D07 durable required: a non-durable config never builds a destructive client (SDK 0)', async () => {
    const g = await graph();
    const env = { APP_ENV: 'development', NODE_ENV: 'test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)' };
    const config = startup(g.gate, g.loadConfig, env);
    expect(config.entitlementDurableRequired).toBe(false);
    await expect(g.deletion.createAccountDeletionRepository(config).deleteForIdentity('sub:x')).rejects.toThrow('account_deletion_storage_unavailable');
    await expect(g.codes.createDeletionCodeStore(config).issue('sub:x', 'x')).rejects.toThrow('deletion_code_storage_unavailable');
    expect(sdk.firestore).toHaveLength(0);
  });
});

describe('WP4 — Firebase Auth deletion: production only (PO D-147)', () => {
  it('D08 Play QA: Auth deletion refused (auth_delete_forbidden); deleter fails closed; GoogleAuth 0, Identity Toolkit requests 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, qaEnv(g.qa));
    expect(throws(() => g.cloud.firebaseAuthDeletionProjectFor(config))).toBe('cloud_target:auth_delete_forbidden');
    const deleter = g.authDeleter.createFirebaseAuthUserDeleter(config);
    expect(deleter).toBeInstanceOf(g.authDeleter.FailClosedUserDeleter);
    await expect(deleter.deleteUser('real-production-uid')).rejects.toThrow('firebase_auth_delete_unavailable');
    expect(sdk.googleAuth).toBe(0);
    expect(sdk.authRequests).toHaveLength(0);
  });

  it('D09 Play QA web deletion with a valid code: Auth delete refused → 503 retry; Firestore deletion 0 (only the existing code markRedeeming step ran), no Auth request', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, qaEnv(g.qa));
    const calls: string[] = [];
    const codes = {
      issue: async () => null,
      resolve: async () => ({ kind: 'pending' as const, docId: 'doc-1', identityKey: 'sub:victim', subject: 'victim-uid' }),
      markRedeeming: async () => { calls.push('markRedeeming'); },
    };
    const repository = { deleteForIdentity: async () => { calls.push('deleteForIdentity'); throw new Error('must not run'); } };
    const { MemorySharedWindowStore } = await import('../src/rate-limit/shared-window-store.js');
    const app = Fastify();
    await g.codes.registerAccountDeletionCodeRoutes(app, config, {
      codes: codes as never,
      repository: repository as never,
      sharedWindowStore: new MemorySharedWindowStore(),
      appCheck: { configured: false, verify: async () => ({ ok: false }) } as never,
    });
    await app.ready();
    const response = await app.inject().post('/v1/account/deletion/web').payload({ code: 'ABCD-EFGH-JKMN-PQRS-TVWX-YZ01', confirm: true }).end();
    expect(response.statusCode).toBe(503);
    expect(response.json()).toMatchObject({ status: 'retry' });
    // Existing route order (account-deletion-code.ts :168-170): the code is
    // marked `redeeming` first; the Auth refusal then stops the request before
    // any Firestore deletion.
    expect(calls).toEqual(['markRedeeming']);
    expect(sdk.googleAuth).toBe(0);
    expect(sdk.authRequests).toHaveLength(0);
    await app.close();
  });

  it('D10 production: Auth deleter bound to the target project; one Identity Toolkit delete for the uid (mocked)', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, PROD);
    const deleter = g.authDeleter.createFirebaseAuthUserDeleter(config);
    expect(deleter).toBeInstanceOf(g.authDeleter.IdentityToolkitUserDeleter);
    await deleter.deleteUser('uid-prod-1');
    expect(sdk.authRequests).toEqual([{ url: 'https://identitytoolkit.googleapis.com/v1/projects/oracly-7f613/accounts:delete', data: { localId: 'uid-prod-1' } }]);
    expect(sdk.googleAuth).toBe(1);
  });
});

describe('WP5 / E2 — one Firestore and one Storage client per process for the registered target', () => {
  it('D11 production: deletion repo, deletion codes, staged objects share ONE Firestore (gate target) and ONE Storage (target project, own bucket)', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, { ...PROD, READING_STAGING_BUCKET: PROD_BUCKET });
    const repo = g.deletion.createAccountDeletionRepository(config);
    expect(repo).toBeInstanceOf(g.deletion.FirestoreAccountDeletionRepository);
    g.codes.createDeletionCodeStore(config);
    const staged = g.staged.createReadingStagedObjectStore(config);
    expect(staged).toBeInstanceOf(g.staged.GcsReadingStagedObjectStore);
    expect(sdk.firestore).toEqual([{ projectId: 'oracly-7f613', databaseId: '(default)' }]);
    expect(sdk.storage).toEqual([{ projectId: 'oracly-7f613' }]);
    const { storage, bucket } = g.cloud.stagingStorageFor(config);
    expect(bucket).toBe(PROD_BUCKET);
    expect((storage as unknown as { __wp45Mock?: boolean }).__wp45Mock).toBe(true);
    expect(sdk.storage).toHaveLength(1);
  });

  it('D12 Play QA: Storage only for the Play QA bucket of the QA target; a production bucket from QA is refused (Storage 0 for it)', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, qaEnv(g.qa));
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: PROD_BUCKET }))).toBe('cloud_target:config_mismatch');
    expect(sdk.storage).toHaveLength(0);
    const { bucket } = g.cloud.stagingStorageFor(config);
    expect(bucket).toBe(g.qa.PLAY_QA_STAGING_BUCKET);
    expect(sdk.storage).toEqual([{ projectId: 'oracly-7f613' }]);
    expect(sdk.firestore).toHaveLength(0);
  });
});

describe('IOS-REL-04C B1 — iOS review service: own DB / bucket only; production, Play QA and review isolated from each other', () => {
  it('B1-01 review: staged objects and account deletion use the review DB and ONLY the review bucket (no config_mismatch)', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, reviewEnv(g.qa));
    expect(config.iosReviewService).toBe(true);
    expect(config.playQaService).toBe(false);
    const { bucket } = g.cloud.stagingStorageFor(config);
    expect(bucket).toBe(g.qa.IOS_REVIEW_STAGING_BUCKET);
    expect(g.staged.createReadingStagedObjectStore(config)).toBeInstanceOf(g.staged.GcsReadingStagedObjectStore);
    expect(g.deletion.createAccountDeletionRepository(config)).toBeInstanceOf(g.deletion.FirestoreAccountDeletionRepository);
    expect(sdk.firestore).toEqual([{ projectId: 'oracly-7f613', databaseId: g.qa.IOS_REVIEW_DATABASE_ID }]);
    expect(sdk.storage).toEqual([{ projectId: 'oracly-7f613' }]);
  });

  it('B1-02 review: a caller config naming the production / Play QA bucket, or claiming Play QA / production role → refused, Storage 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, reviewEnv(g.qa));
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: PROD_BUCKET }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: g.qa.PLAY_QA_STAGING_BUCKET }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, playQaService: true, iosReviewService: false }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, playQaService: true }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, iosReviewService: false }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, firestoreDatabaseId: g.qa.PLAY_QA_DATABASE_ID }))).toBe('cloud_target:config_mismatch');
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-03 review: Firebase Auth deletion stays production-only (PO D-147) → auth_delete_forbidden, GoogleAuth 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, reviewEnv(g.qa));
    expect(throws(() => g.cloud.firebaseAuthDeletionProjectFor(config))).toBe('cloud_target:auth_delete_forbidden');
    expect(g.authDeleter.createFirebaseAuthUserDeleter(config)).toBeInstanceOf(g.authDeleter.FailClosedUserDeleter);
    expect(sdk.googleAuth).toBe(0);
    expect(sdk.authRequests).toHaveLength(0);
  });

  it('B1-04 production registered with the iOS review bucket → bucket_mismatch (reverse direction closed); staged store / deletion repo fail closed, Storage 0', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, { ...PROD, READING_STAGING_BUCKET: g.qa.IOS_REVIEW_STAGING_BUCKET });
    expect(throws(() => g.cloud.stagingStorageFor(config))).toBe('cloud_target:bucket_mismatch');
    expect(g.staged.createReadingStagedObjectStore(config)).toBeInstanceOf(g.staged.FailClosedReadingStagedObjectStore);
    await expect(g.deletion.createAccountDeletionRepository(config).deleteForIdentity('sub:x')).rejects.toThrow('account_deletion_storage_unavailable');
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-05 production: a caller config claiming the review role → config_mismatch; production DB from the review service and review DB on production refused at startup', async () => {
    const g = await graph();
    const config = startup(g.gate, g.loadConfig, { ...PROD, READING_STAGING_BUCKET: PROD_BUCKET });
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, iosReviewService: true }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.firebaseAuthDeletionProjectFor({ ...config, iosReviewService: true }))).toBe('cloud_target:config_mismatch');
    expect(sdk.storage).toHaveLength(0);
    // Startup: production service + review DB, review service + production DB.
    const g2 = await graph();
    setEnv({ ...PROD, FIRESTORE_DATABASE_ID: g2.qa.IOS_REVIEW_DATABASE_ID });
    const prodWithReviewDb = g2.loadConfig({ ...PROD, FIRESTORE_DATABASE_ID: g2.qa.IOS_REVIEW_DATABASE_ID, PORT: '8080' });
    expect(() => g2.gate.assertFirestoreStartupTarget({ snapshot: g2.gate.readFirestoreEnvSnapshot(process.env), config: prodWithReviewDb, recheck: g2.gate.readFirestoreEnvSnapshot(process.env) })).toThrow('firestore_target:production_rejects_qa_database');
    expect(() => g2.loadConfig({ ...reviewEnv(g2.qa), FIRESTORE_DATABASE_ID: '(default)', PORT: '8080' })).toThrow('firestore_database:qa_mismatch');
    expect(g2.gate.acceptedFirestoreTarget()).toBeNull();
  });

  it('B1-06 Play QA and review reject each other: bucket / queue / account / DB cross-pairing refused at startup; QA target with a review-role config refused', async () => {
    const g = await graph();
    const env = (base: Env, extra: Env) => ({ ...base, ...extra, PORT: '8080' });
    // Review service with Play QA targets.
    expect(() => g.loadConfig(env(reviewEnv(g.qa), { READING_STAGING_BUCKET: g.qa.PLAY_QA_STAGING_BUCKET }))).toThrow('play_qa_isolation:storage');
    expect(() => g.loadConfig(env(reviewEnv(g.qa), { READING_TASK_QUEUE: g.qa.PLAY_QA_TASK_QUEUE }))).toThrow('play_qa_isolation:task_queue');
    expect(() => g.loadConfig(env(reviewEnv(g.qa), { FIRESTORE_DATABASE_ID: g.qa.PLAY_QA_DATABASE_ID }))).toThrow('firestore_database:qa_mismatch');
    // Play QA service with review targets.
    expect(() => g.loadConfig(env(qaEnv(g.qa), { READING_STAGING_BUCKET: g.qa.IOS_REVIEW_STAGING_BUCKET }))).toThrow('play_qa_isolation:storage');
    expect(() => g.loadConfig(env(qaEnv(g.qa), { READING_TASK_QUEUE: g.qa.IOS_REVIEW_TASK_QUEUE }))).toThrow('play_qa_isolation:task_queue');
    expect(() => g.loadConfig(env(qaEnv(g.qa), { READING_TASK_SERVICE_ACCOUNT: g.qa.IOS_REVIEW_RUNTIME_ACCOUNT }))).toThrow('play_qa_isolation:task_account');
    expect(() => g.loadConfig(env(qaEnv(g.qa), { FIRESTORE_DATABASE_ID: g.qa.IOS_REVIEW_DATABASE_ID }))).toThrow('firestore_database:qa_mismatch');
    // Registered Play QA target: a caller config claiming the review role is refused.
    const config = startup(g.gate, g.loadConfig, qaEnv(g.qa));
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, iosReviewService: true }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, playQaService: false, iosReviewService: true }))).toBe('cloud_target:config_mismatch');
    expect(throws(() => g.cloud.stagingStorageFor({ ...config, readingStagingBucket: g.qa.IOS_REVIEW_STAGING_BUCKET }))).toBe('cloud_target:config_mismatch');
    expect(sdk.storage).toHaveLength(0);
  });

  it('B1-07 (F2) review startup gate: an Apple IAP private key, a non-Sandbox Apple environment or a wrong / missing DB is refused', async () => {
    const g = await graph();
    const env = (extra: Env) => ({ ...reviewEnv(g.qa), ...extra, PORT: '8080' });
    expect(() => g.loadConfig(env({ APPLE_IAP_PRIVATE_KEY: 'f2-placeholder-not-a-key' }))).toThrow('play_qa_isolation:store_credentials');
    expect(() => g.loadConfig(env({ APPLE_IAP_ENVIRONMENT: 'production' }))).toThrow('play_qa_isolation:store_credentials');
    expect(() => g.loadConfig(env({ FIRESTORE_DATABASE_ID: 'oracly-other-db' }))).toThrow('firestore_database:qa_mismatch');
    const missingDb = env({});
    delete (missingDb as Env).FIRESTORE_DATABASE_ID;
    expect(() => g.loadConfig(missingDb)).toThrow('firestore_database:missing');
    expect(() => g.loadConfig(env({}))).not.toThrow();
  });
});
