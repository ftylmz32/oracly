/**
 * W-09 / WP3 (D-196 / D-197) — central Firestore client factory: E1–E5, the
 * WP2 startup-gate registration and the SDK construction inventory.
 *
 * Isolation (positive): `@google-cloud/firestore` is replaced by a zero-
 * parameter factory mock whose `Firestore` is a counting class (no real
 * module is loaded, no importOriginal); every test asserts the counter and
 * that each returned client is an instance of that mock class. The live
 * project id appears ONLY under this mock. Registration happens only on the
 * real startup path: the eight keys are set on process.env inside the test,
 * read with the gate's reader and checked against a frozen config, in a fresh
 * module graph (vi.resetModules) — there is no reset function. No network,
 * no credentials, no production; not production evidence.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const sdk = vi.hoisted(() => ({
  calls: [] as unknown[],
  fail: false,
}));

vi.mock('@google-cloud/firestore', () => {
  class Firestore {
    readonly __wp3Mock = true;
    readonly settings: unknown;
    constructor(settings?: unknown) {
      sdk.calls.push(settings);
      if (sdk.fail) throw new TypeError('wp3 mock ctor failure for sentinel-wp3-project');
      this.settings = settings;
    }
    collection() { throw new Error('wp3-mock-io'); }
    runTransaction() { return Promise.reject(new Error('wp3-mock-io')); }
  }
  class Timestamp {
    static now() { return new Timestamp(); }
    static fromMillis() { return new Timestamp(); }
    static fromDate() { return new Timestamp(); }
    toMillis() { return 0; }
  }
  const FieldValue = { serverTimestamp: () => ({}), increment: () => ({}), arrayUnion: () => ({}), arrayRemove: () => ({}), delete: () => ({}) };
  class FieldPath { static documentId() { return new FieldPath(); } }
  return { Firestore, Timestamp, FieldValue, FieldPath, __wp3FactoryMock: true };
});

import type { AppConfig } from '../src/config.js';

type Gate = typeof import('../src/firestore-target-startup-gate.js');
type Factory = typeof import('../src/firestore-client-factory.js');
type Env = Partial<Record<(typeof KEYS)[number], string>>;

const KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
const saved: Record<string, string | undefined> = {};

const EMU: Env = { APP_ENV: 'development', NODE_ENV: 'test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080', FIREBASE_PROJECT_ID: 'demo-oracly', FIRESTORE_DATABASE_ID: '(default)' };
const EMU_OTHER_DB: Env = { ...EMU, FIRESTORE_DATABASE_ID: 'other-db' };
const PROD: Env = { K_SERVICE: 'oracly-api', APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613' };
const QA: Env = { K_SERVICE: 'oracly-api-play-qa', APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: 'oracly-7f613', FIRESTORE_DATABASE_ID: 'oracly-play-qa' };

type GateConfig = Pick<AppConfig, 'firebaseProjectId' | 'firestoreDatabaseId' | 'playQaService' | 'appEnv' | 'entitlementDurableRequired'>;
const EMU_CFG: GateConfig = Object.freeze({ firebaseProjectId: 'demo-oracly', firestoreDatabaseId: '(default)', playQaService: false, appEnv: 'development', entitlementDurableRequired: true });
const EMU_OTHER_CFG: GateConfig = Object.freeze({ ...EMU_CFG, firestoreDatabaseId: 'other-db' });
const PROD_CFG: GateConfig = Object.freeze({ firebaseProjectId: 'oracly-7f613', firestoreDatabaseId: '(default)', playQaService: false, appEnv: 'production', entitlementDurableRequired: true });
const QA_CFG: GateConfig = Object.freeze({ firebaseProjectId: 'oracly-7f613', firestoreDatabaseId: 'oracly-play-qa', playQaService: true, appEnv: 'production', entitlementDurableRequired: true });

function setEnv(env: Env) {
  for (const key of KEYS) {
    const value = env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function load(): Promise<{ gate: Gate; factory: Factory }> {
  vi.resetModules();
  const gate = await import('../src/firestore-target-startup-gate.js');
  const factory = await import('../src/firestore-client-factory.js');
  return { gate, factory };
}

/** The real startup path: process.env → gate reader (S0, S1) → frozen config. */
function startup(gate: Gate, env: Env, config: GateConfig) {
  setEnv(env);
  return gate.assertFirestoreStartupTarget({
    snapshot: gate.readFirestoreEnvSnapshot(process.env),
    config,
    recheck: gate.readFirestoreEnvSnapshot(process.env),
  });
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    expect(Object.keys(error as object)).toEqual([]);
    expect((error as { cause?: unknown }).cause).toBeUndefined();
    return (error as Error).message;
  }
  throw new Error('expected a refusal');
}

const isMock = (value: unknown) => (value as { __wp3Mock?: boolean }).__wp3Mock === true;

beforeEach(() => {
  for (const key of KEYS) saved[key] = process.env[key];
  sdk.calls.length = 0;
  sdk.fail = false;
});

afterEach(() => {
  for (const key of KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('WP3 E1 — only the target registered on the real startup path', () => {
  it('F01 missing decision: firestoreClientFor(null / undefined) and durableFirestoreFor before the gate → target_missing, SDK 0', async () => {
    const { factory } = await load();
    expect(codeOf(() => factory.firestoreClientFor(null, EMU_CFG))).toBe('firestore_client:target_missing');
    expect(codeOf(() => factory.firestoreClientFor(undefined, EMU_CFG))).toBe('firestore_client:target_missing');
    expect(codeOf(() => factory.durableFirestoreFor(PROD_CFG))).toBe('firestore_client:target_missing');
    expect(sdk.calls).toHaveLength(0);
  });

  it('F02 copied / wrapped / Proxy of the registered target → target_unverified, SDK 0', async () => {
    const { gate, factory } = await load();
    const real = startup(gate, EMU, EMU_CFG);
    expect(gate.acceptedFirestoreTarget()).toBe(real);
    const copies: unknown[] = [Object.freeze({ ...real }), Object.freeze({ ok: true, target: real }), new Proxy(real, {}), 'demo-oracly'];
    for (const forged of copies) expect(codeOf(() => factory.firestoreClientFor(forged, EMU_CFG))).toBe('firestore_client:target_unverified');
    expect(sdk.calls).toHaveLength(0);
  });

  it('F03 hand-built production target without any gate → target_unverified, SDK 0', async () => {
    const { factory } = await load();
    const forged = Object.freeze({ context: 'production', projectId: 'oracly-7f613', databaseId: '(default)', databaseSource: 'explicit', emulatorHost: null, cacheIdentity: 'x' });
    expect(codeOf(() => factory.firestoreClientFor(forged, PROD_CFG))).toBe('firestore_client:target_unverified');
    expect(sdk.calls).toHaveLength(0);
  });

  it('F04 refused targets never register: the gate throws first, nothing registered, SDK 0', async () => {
    const { gate, factory } = await load();
    const invalid: Array<[Env, GateConfig, string]> = [
      [{ APP_ENV: 'development', NODE_ENV: 'test' }, EMU_CFG, 'firestore_target:live_target_forbidden_in_context'],
      [{ ...PROD, FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, PROD_CFG, 'firestore_target:cloud_run_emulator_host_present'],
      [{ ...PROD, FIRESTORE_DATABASE_ID: 'oracly-play-qa' }, PROD_CFG, 'firestore_target:production_rejects_qa_database'],
      [{ ...PROD, FIREBASE_PROJECT_ID: 'oracly-other1' }, PROD_CFG, 'firestore_target:project_mismatch'],
    ];
    for (const [env, config, code] of invalid) expect(codeOf(() => startup(gate, env, config))).toBe(code);
    expect(gate.acceptedFirestoreTarget()).toBeNull();
    expect(codeOf(() => factory.durableFirestoreFor(PROD_CFG))).toBe('firestore_client:target_missing');
    expect(sdk.calls).toHaveLength(0);
  });

  it('F05 caller project / database differs from the registered target and frozen config → config_mismatch, SDK 0', async () => {
    const { gate, factory } = await load();
    const prod = startup(gate, PROD, PROD_CFG);
    for (const cfg of [
      { firebaseProjectId: 'oracly-7f613', firestoreDatabaseId: 'oracly-play-qa' },
      { firebaseProjectId: 'demo-oracly', firestoreDatabaseId: '(default)' },
      { firebaseProjectId: null, firestoreDatabaseId: '(default)' },
    ]) {
      expect(codeOf(() => factory.firestoreClientFor(prod, cfg))).toBe('firestore_client:config_mismatch');
    }
    expect(sdk.calls).toHaveLength(0);
  });

  it('F06 fake snapshot: caller-built, copied or Proxy env snapshots are accepted as decisions but NEVER registered; SDK 0', async () => {
    const { gate, factory } = await load();
    setEnv(PROD);
    const genuine = gate.readFirestoreEnvSnapshot(process.env);
    const attempts = [
      { snapshot: gate.readFirestoreEnvSnapshot({ ...PROD }), recheck: gate.readFirestoreEnvSnapshot({ ...PROD }) },
      { snapshot: Object.freeze({ ...genuine }), recheck: Object.freeze({ ...genuine }) },
      { snapshot: gate.readFirestoreEnvSnapshot(new Proxy(process.env, {})), recheck: gate.readFirestoreEnvSnapshot(new Proxy(process.env, {})) },
      { snapshot: genuine, recheck: gate.readFirestoreEnvSnapshot({ ...PROD }) },
      { snapshot: genuine, recheck: genuine },
    ];
    for (const a of attempts) {
      const target = gate.assertFirestoreStartupTarget({ snapshot: a.snapshot, config: PROD_CFG, recheck: a.recheck });
      expect(target.context).toBe('production');
      expect(gate.acceptedFirestoreTarget()).toBeNull();
      expect(codeOf(() => factory.firestoreClientFor(target, PROD_CFG))).toBe('firestore_client:target_unverified');
    }
    expect(codeOf(() => factory.durableFirestoreFor(PROD_CFG))).toBe('firestore_client:target_missing');
    expect(sdk.calls).toHaveLength(0);
  });

  it('F07 an unfrozen config never registers (the gate requires a frozen config); SDK 0', async () => {
    const { gate, factory } = await load();
    const target = startup(gate, PROD, { ...PROD_CFG });
    expect(target.context).toBe('production');
    expect(gate.acceptedFirestoreTarget()).toBeNull();
    expect(codeOf(() => factory.durableFirestoreFor(PROD_CFG))).toBe('firestore_client:target_missing');
    expect(sdk.calls).toHaveLength(0);
  });
});

describe('WP3 E2 — one target, one client per process', () => {
  it('F08 second gate call (genuine, other database): not registered; the first target stays; second target refused, SDK 0 for it', async () => {
    const { gate, factory } = await load();
    const first = startup(gate, EMU, EMU_CFG);
    const a = factory.durableFirestoreFor(EMU_CFG);
    expect(sdk.calls).toEqual([{ projectId: 'demo-oracly', databaseId: '(default)' }]);
    const second = startup(gate, EMU_OTHER_DB, EMU_OTHER_CFG);
    expect(second.cacheIdentity).not.toBe(first.cacheIdentity);
    expect(gate.acceptedFirestoreTarget()).toBe(first);
    expect(codeOf(() => factory.firestoreClientFor(second, EMU_OTHER_CFG))).toBe('firestore_client:target_unverified');
    setEnv(EMU);
    expect(codeOf(() => factory.durableFirestoreFor(EMU_OTHER_CFG))).toBe('firestore_client:config_mismatch');
    expect(factory.durableFirestoreFor(EMU_CFG)).toBe(a);
    expect(sdk.calls).toHaveLength(1);
  });

  it('F09 no second factory instance: the module exports no factory constructor; a re-import shares the one lock and client', async () => {
    const { gate, factory } = await load();
    startup(gate, PROD, PROD_CFG);
    const a = factory.durableFirestoreFor(PROD_CFG);
    const again = await import('../src/firestore-client-factory.js');
    expect(again).toBe(factory);
    expect(again.durableFirestoreFor(PROD_CFG)).toBe(a);
    expect(Object.keys(factory).sort()).toEqual(['FIRESTORE_CLIENT_FACTORY_ERROR_CODES', 'durableFirestoreFor', 'firestoreClientFor']);
    expect(sdk.calls).toHaveLength(1);
  });

  it('F10 a failed construction is not cached; the lock still holds (other target refused), same target retried', async () => {
    const { gate, factory } = await load();
    startup(gate, QA, QA_CFG);
    sdk.fail = true;
    const message = codeOf(() => factory.durableFirestoreFor(QA_CFG));
    expect(message).toBe('firestore_client:construct_failed');
    expect(message).not.toContain('sentinel');
    expect(codeOf(() => factory.durableFirestoreFor(PROD_CFG))).toBe('firestore_client:config_mismatch');
    sdk.fail = false;
    expect(isMock(factory.durableFirestoreFor(QA_CFG))).toBe(true);
    expect(sdk.calls).toHaveLength(2);
  });
});

describe('WP3 E3 — explicit project / database, frozen config, construction-time environment', () => {
  it('F11 QA target → exactly { projectId: oracly-7f613, databaseId: oracly-play-qa }', async () => {
    const { gate, factory } = await load();
    startup(gate, QA, QA_CFG);
    expect(isMock(factory.durableFirestoreFor(QA_CFG))).toBe(true);
    expect(sdk.calls).toEqual([{ projectId: 'oracly-7f613', databaseId: 'oracly-play-qa' }]);
    expect(Object.keys(sdk.calls[0] as object).sort()).toEqual(['databaseId', 'projectId']);
  });

  it('F12 production target (mock SDK only) → exactly { projectId: oracly-7f613, databaseId: (default) }, one shared client', async () => {
    const { gate, factory } = await load();
    const prod = startup(gate, PROD, PROD_CFG);
    expect(prod.databaseSource).toBe('production_implicit_default');
    const a = factory.durableFirestoreFor(PROD_CFG);
    expect(factory.firestoreClientFor(prod, PROD_CFG)).toBe(a);
    expect(sdk.calls).toEqual([{ projectId: 'oracly-7f613', databaseId: '(default)' }]);
  });

  it('F13 TOCTOU: emulator host appears (empty too) for a live target, or is removed / changed for an emulator target, or a universe domain appears → env_changed, SDK 0', async () => {
    const live = await load();
    const prod = startup(live.gate, PROD, PROD_CFG);
    for (const extra of [{ FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080' }, { FIRESTORE_EMULATOR_HOST: '' }, { GOOGLE_CLOUD_UNIVERSE_DOMAIN: '' }, { GOOGLE_CLOUD_UNIVERSE_DOMAIN: 'sentinel-universe.invalid' }]) {
      setEnv({ ...PROD, ...extra });
      expect(codeOf(() => live.factory.firestoreClientFor(prod, PROD_CFG))).toBe('firestore_client:env_changed');
    }
    const emu = await load();
    const target = startup(emu.gate, EMU, EMU_CFG);
    for (const host of [undefined, '127.0.0.1:9090']) {
      setEnv({ ...EMU, FIRESTORE_EMULATOR_HOST: host });
      expect(codeOf(() => emu.factory.firestoreClientFor(target, EMU_CFG))).toBe('firestore_client:env_changed');
    }
    expect(sdk.calls).toHaveLength(0);
  });

  it('F14 config changed after the gate: a loadConfig result is frozen (assignment throws), the registered config cannot change; SDK 0', async () => {
    const { gate, factory } = await load();
    const { loadConfig } = await import('../src/config.js');
    setEnv(PROD);
    const config = loadConfig({ ...PROD, PORT: '8080' } as NodeJS.ProcessEnv);
    expect(Object.isFrozen(config)).toBe(true);
    startup(gate, PROD, config);
    expect(() => { (config as { firebaseProjectId: string | null }).firebaseProjectId = 'demo-oracly'; }).toThrow(TypeError);
    expect(() => { (config as { firestoreDatabaseId: string }).firestoreDatabaseId = 'oracly-play-qa'; }).toThrow(TypeError);
    expect(() => { (config as { entitlementDurableRequired: boolean }).entitlementDurableRequired = false; }).toThrow(TypeError);
    expect(config.firebaseProjectId).toBe('oracly-7f613');
    expect(gate.acceptedFirestoreConfig()).toBe(config);
    const changedCopy = { ...config, firestoreDatabaseId: 'oracly-play-qa' };
    expect(codeOf(() => factory.durableFirestoreFor(changedCopy))).toBe('firestore_client:config_mismatch');
    expect(sdk.calls).toHaveLength(0);
  });

  it('F15 exports: gate and factory expose no setter / override / reset; codes are a frozen closed list', async () => {
    const { gate, factory } = await load();
    expect(Object.isFrozen(factory.FIRESTORE_CLIENT_FACTORY_ERROR_CODES)).toBe(true);
    expect([...factory.FIRESTORE_CLIENT_FACTORY_ERROR_CODES]).toEqual(['target_missing', 'target_unverified', 'target_invariant', 'config_mismatch', 'env_changed', 'construct_failed']);
    expect(Object.keys(gate).sort()).toEqual([
      'FIRESTORE_ENV_SNAPSHOT_KEYS', 'FIRESTORE_GATE_ACCEPTED_LINE', 'acceptedFirestoreConfig', 'acceptedFirestoreTarget', 'assertFirestoreStartupTarget',
      'constructionEnvMatches', 'deriveFirestoreStartupContext', 'firestoreTargetInputFor', 'isGateIssuedFirestoreTarget', 'readFirestoreEnvSnapshot',
    ]);
  });
});

describe('WP3 wiring — no SDK client before the gate decision', () => {
  it('F16 durable wiring without a registration fails closed (no client); after the real startup path one shared mocked client', async () => {
    const { gate } = await load();
    const { createProductionReadingWiring } = await import('../src/reading/production-wiring.js');
    const { loadConfig } = await import('../src/config.js');
    setEnv(PROD);
    const config = loadConfig({ ...PROD, PORT: '8080' } as NodeJS.ProcessEnv);
    expect(config.entitlementDurableRequired).toBe(true);
    const before = createProductionReadingWiring(config);
    expect(before.firestore).toBeNull();
    expect(before.readingFlow).toBeNull();
    expect(sdk.calls).toHaveLength(0);
    startup(gate, PROD, config);
    const after = createProductionReadingWiring(config);
    expect(after.readingFlow).not.toBeNull();
    expect(isMock(after.firestore)).toBe(true);
    expect(sdk.calls).toEqual([{ projectId: 'oracly-7f613', databaseId: '(default)' }]);
  });

  it('F17 import time: importing the factory and the eight wired modules builds no SDK client', async () => {
    await load();
    for (const spec of [
      '../src/content-reports/content-report-repository.js', '../src/middleware/response-replay-repository.js',
      '../src/rate-limit/shared-window-store.js', '../src/billing/entitlement-repository.js',
      '../src/reading/operation-input-repository.js', '../src/reading/production-wiring.js',
      '../src/reading/operation-repository.js', '../src/reading/operation-staged-image-repository.js',
      '../src/billing/premium-play-ack.js', '../src/firestore-client-factory.js',
    ]) {
      await import(/* @vite-ignore */ spec);
    }
    expect(sdk.calls).toHaveLength(0);
  });
});

describe('WP3 inventory — SDK construction sites in backend/src', () => {
  const SRC = fileURLToPath(new URL('../src/', import.meta.url));
  function walk(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) return walk(path);
      return entry.name.endsWith('.ts') ? [path] : [];
    });
  }
  const files = walk(SRC).map((path) => ({ rel: relative(SRC, path).replace(/\\/g, '/'), text: readFileSync(path, 'utf8') }));

  /** WP6 / WP7 exceptions (D-198: WP4 done): NOT completed and NOT accepted as safe — only listed. */
  const OUT_OF_SCOPE = [
    'account/deletion-reconcile-cli.ts', // WP6 CLI
    'reading/deep-tarot-pass-migration-cli.ts', // WP6 CLI
    'review/review-access-cli.ts', // WP6 CLI
    'review/apple-ownership-review-cli.ts', // WP6 CLI (own target check)
  ];
  const WIRED = [
    'content-reports/content-report-repository.ts',
    'middleware/response-replay-repository.ts',
    'rate-limit/shared-window-store.ts',
    'billing/entitlement-repository.ts',
    'reading/operation-input-repository.ts',
    'reading/production-wiring.ts',
    'reading/operation-repository.ts',
    'reading/operation-staged-image-repository.ts',
    'account/account-deletion.ts', // WP4 (D-198)
    'routes/account-deletion-code.ts', // WP4 (D-198)
  ];

  it('F22 Storage (WP5): `new Storage(` only in the cloud-target policy (once) and the WP6 reconcile CLI; staged objects and account deletion use the policy', () => {
    const sites = files.filter((f) => /\bnew\s+Storage\s*\(/.test(f.text)).map((f) => f.rel).sort();
    expect(sites).toEqual(['account/deletion-reconcile-cli.ts', 'cloud-target-clients.ts']);
    const policy = files.find((f) => f.rel === 'cloud-target-clients.ts')!;
    expect(policy.text.match(/\bnew\s+Storage\s*\(/g)).toHaveLength(1);
    expect(policy.text).toContain('new Storage({ projectId: target.projectId })');
    for (const rel of ['reading/staged-object-store.ts', 'account/account-deletion.ts']) {
      const f = files.find((x) => x.rel === rel)!;
      expect(f.text, rel).toContain('stagingStorageFor(config)');
      expect(f.text, rel).toMatch(/import type \{ Storage \} from '@google-cloud\/storage'/);
    }
  });

  it('F23 Auth (WP4) and GoogleAuth inventory: Identity Toolkit user deletion only in firebase-auth-deleter behind the production-only policy; no firebase-admin; GoogleAuth sites are the known non-Auth-admin set', () => {
    const deletes = files.filter((f) => f.text.includes('accounts:delete')).map((f) => f.rel);
    expect(deletes).toEqual(['account/firebase-auth-deleter.ts']);
    const deleter = files.find((f) => f.rel === 'account/firebase-auth-deleter.ts')!;
    expect(deleter.text).toContain('new IdentityToolkitUserDeleter(firebaseAuthDeletionProjectFor(config))');
    expect(deleter.text.match(/new IdentityToolkitUserDeleter\(/g)).toHaveLength(1);
    expect(files.filter((f) => /firebase-admin|getAuth\(/.test(f.text)).map((f) => f.rel)).toEqual([]);
    const googleAuth = files.filter((f) => /\bnew\s+GoogleAuth\s*\(/.test(f.text)).map((f) => f.rel).sort();
    expect(googleAuth).toEqual([
      'account/firebase-auth-deleter.ts', // Auth deletion (policy-gated, production only)
      'billing/fortune-pack-store.ts', // Play Developer API
      'billing/google-play.ts', // Play Developer API
      'billing/premium-ack-wake.ts', // Cloud Tasks
      'reading/reading-consumable-verifier.ts', // Play Developer API
      'reading/reading-notifications.ts', // FCM send
      'reading/reading-task-scheduler.ts', // Cloud Tasks
      'review/apple-ownership-review-cli.ts', // WP6 CLI (operator ADC principal)
    ]);
  });

  it('F25 WP6-a reconcile CLI: its own `new Firestore(` / `new Storage(` (listed WP6 exception) run only after resolveReconcileTarget verified the target', () => {
    const cli = files.find((f) => f.rel === 'account/deletion-reconcile-cli.ts')!.text;
    const body = cli.slice(cli.indexOf('export async function runDeletionReconcile('));
    const verifyAt = body.indexOf('const target = resolveReconcileTarget(argv, env);');
    expect(verifyAt).toBeGreaterThan(-1);
    expect(cli.match(/\bnew\s+Firestore\s*\(/g)).toHaveLength(1);
    expect(cli.match(/\bnew\s+Storage\s*\(/g)).toHaveLength(1);
    expect(body.indexOf('new Firestore(')).toBeGreaterThan(verifyAt);
    expect(body.indexOf('new Storage(')).toBeGreaterThan(body.indexOf('if (!target.apply) return;'));
    expect(cli.slice(0, cli.indexOf('export async function runDeletionReconcile('))).not.toMatch(/\bnew\s+(Firestore|Storage)\s*\(/);
  });

  it('F24 index.ts (P2(a)): the accepted decision must be the gate-registered one before the marker and any SDK client', () => {
    const index = files.find((f) => f.rel === 'index.ts')!.text;
    const assertAt = index.indexOf('const firestoreTarget = assertFirestoreStartupTarget(');
    const checkAt = index.indexOf("if (!isGateIssuedFirestoreTarget(firestoreTarget)) throw new Error('firestore_target:firestore_target_gate_invariant');");
    const markerAt = index.indexOf('console.info(FIRESTORE_GATE_ACCEPTED_LINE);');
    const wiringAt = index.indexOf('createProductionReadingWiring(config)');
    expect(assertAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(assertAt);
    expect(markerAt).toBeGreaterThan(checkAt);
    expect(wiringAt).toBeGreaterThan(markerAt);
  });

  it('F18 `new Firestore(` appears only in the factory (once) and the explicit WP4–WP7 exception list', () => {
    const sites = files.filter((f) => /\bnew\s+Firestore\s*\(/.test(f.text)).map((f) => f.rel).sort();
    expect(sites).toEqual([...OUT_OF_SCOPE, 'firestore-client-factory.ts'].sort());
    const factory = files.find((f) => f.rel === 'firestore-client-factory.ts')!;
    expect(factory.text.match(/\bnew\s+Firestore\s*\(/g)).toHaveLength(1);
    const body = factory.text.slice(factory.text.indexOf('export function firestoreClientFor('), factory.text.indexOf('export function durableFirestoreFor('));
    expect(body).toMatch(/\bnew\s+Firestore\s*\(/);
    expect(body.indexOf('new Firestore(')).toBeGreaterThan(body.indexOf("refuse('env_changed')"));
  });

  it('F19 the eight WP3 sites use the central factory and import no Firestore constructor value', () => {
    for (const rel of WIRED) {
      const file = files.find((f) => f.rel === rel);
      expect(file, rel).toBeDefined();
      expect(file!.text, rel).toContain("from '../firestore-client-factory.js'");
      expect(file!.text, rel).toMatch(/durableFirestoreFor\(config\)/);
      const valueImports = [...file!.text.matchAll(/import\s*\{([^}]*)\}\s*from\s*'@google-cloud\/firestore'/g)]
        .flatMap((m) => m[1].split(',').map((s) => s.trim()))
        .filter((name) => name === 'Firestore');
      expect(valueImports, rel).toEqual([]);
    }
  });

  it('F21 assertFirestoreStartupTarget is CALLED in src only by index.ts (exactly once); elsewhere only its definition', () => {
    const strip = (t: string) => t.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const callers = files
      .map((f) => ({ rel: f.rel, calls: (strip(f.text).match(/(?<!function\s)\bassertFirestoreStartupTarget\s*\(/g) ?? []).length }))
      .filter((f) => f.calls > 0);
    expect(callers).toEqual([{ rel: 'index.ts', calls: 1 }]);
    const gate = files.find((f) => f.rel === 'firestore-target-startup-gate.ts')!;
    expect(strip(gate.text).match(/export function assertFirestoreStartupTarget\(/g)).toHaveLength(1);
  });

  it('F20 no factory constructor, no setter and no reset anywhere in src', () => {
    for (const f of files) {
      expect(f.text, f.rel).not.toContain('createFirestoreClientFactory');
      expect(f.text, f.rel).not.toMatch(/resetSharedDurableFirestores|ForTests\s*\(/);
    }
  });
});
