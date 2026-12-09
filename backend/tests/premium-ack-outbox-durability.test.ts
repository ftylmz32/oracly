/**
 * G10C-DURABILITY (RISK-ACK-OUTBOX-MEMORY-FALLBACK) — the Premium ack outbox
 * never falls back to process memory when durable storage is required.
 *
 *  B  durable + no project / setup failure → FailClosedPremiumAckOutbox
 *     (every method rejects; never a healthy-looking empty answer).
 *  C  entitlement repository, outbox and the Play RTDN path share ONE
 *     configured Firestore object, keyed by (projectId, databaseId).
 *  D  one ERROR at construction: fixed code + Error.name only.
 *  E  memory only when durable storage is not required (dev/test unchanged).
 *  Routes: sweep and recover answer 5xx on a storage failure; a healthy
 *  store with nothing to do keeps the idempotent 200.
 *
 * Test seams only: `new Firestore()` returns an in-memory transactional
 * store (or throws while `injected.fail` is set); the Google OIDC verifier
 * is a scripted fake. Play is a scripted fake. No network, no credentials,
 * no production. Not production evidence; the real client is exercised by
 * `emulator/premium-ack-durability.test.ts` (emulator only).
 */
import Fastify from 'fastify';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const injected = vi.hoisted(() => ({
  fail: false,
  created: [] as Array<{ settings: unknown; store: unknown }>,
}));
vi.mock('@google-cloud/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google-cloud/firestore')>();
  const { MemoryDocumentStore } = await import('../src/reading/memory-document-store.js');
  function Firestore(this: unknown, settings?: unknown) {
    if (injected.fail) {
      // The message carries values that must never reach a log.
      throw new TypeError('settings.host for g10cd-hidden-project / g10cd-hidden-db is not valid');
    }
    const store = new MemoryDocumentStore();
    injected.created.push({ settings, store });
    return store;
  }
  return { ...actual, Firestore };
});

const OIDC = vi.hoisted(() => ({
  rtdnToken: 'rtdn-oidc-good',
  taskToken: 'task.oidc.good',
  rtdnAudience: 'https://rtdn.example/push',
  rtdnAccount: 'rtdn-push@example.test',
  taskAudience: 'https://tasks.example/aud',
  taskAccount: 'tasks@example.test',
}));
vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  class OAuth2Client {
    async verifyIdToken(input: { idToken: string; audience: string }) {
      if (input.idToken === OIDC.rtdnToken && input.audience === OIDC.rtdnAudience) {
        return { getPayload: () => ({ email: OIDC.rtdnAccount, email_verified: true }) };
      }
      if (input.idToken === OIDC.taskToken && input.audience === OIDC.taskAudience) {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: OIDC.taskAudience,
            email: OIDC.taskAccount,
            email_verified: true,
            sub: 'task-sub',
          }),
        };
      }
      throw new Error('invalid_token');
    }
  }
  return { ...actual, OAuth2Client };
});

import type { AppConfig } from '../src/config.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  FailClosedEntitlementRepository,
  FirestoreEntitlementRepository,
  InMemoryEntitlementRepository,
  createEntitlementRepository,
  purchaseBindingKey,
} from '../src/billing/entitlement-repository.js';
import type { FirestoreLike, PlayAckWrite } from '../src/billing/entitlement-repository.js';
import {
  FailClosedPremiumAckOutbox,
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  PREMIUM_ACK_OUTBOX_UNAVAILABLE,
  PremiumAckStorageUnavailable,
  ackBudgetEndMs,
  ackJobId,
  createPremiumAckOutbox,
  runPremiumAckSweep,
} from '../src/billing/premium-play-ack.js';
import type { AckJob, PremiumAckOutbox } from '../src/billing/premium-play-ack.js';
import type { PremiumAckTaskScheduler } from '../src/billing/premium-ack-wake.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, PlayAcknowledgeResult, StoreVerifier } from '../src/billing/types.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { registerPremiumAckSweepRoute, runPremiumAckTimerSweep } from '../src/routes/premium-ack-sweep.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { signHs256, testApp, testConfig } from './helpers.js';

const LIFETIME = 'app.oracly.premium.lifetime';
const SECRET = 'g10cd-test-secret';
const ISSUER = 'https://issuer.example';
const AUDIENCE = 'g10cd-aud';
const HOUR = 60 * 60 * 1000;
const SWEEP_PATH = '/v1/billing/premium-ack/sweep';
const RECOVER_PATH = '/v1/billing/premium-ack/recover';
const VERIFY_PATH = '/v1/billing/verify';
const RTDN_PATH = '/v1/billing/fortune-packs/notifications/google';

function baseConfig(): AppConfig {
  return {
    ...testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: SECRET,
      AI_JWT_ISSUER: ISSUER,
      AI_JWT_AUDIENCE: AUDIENCE,
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
    }),
    playRtdnAudience: OIDC.rtdnAudience,
    playRtdnPushServiceAccount: OIDC.rtdnAccount,
    readingTaskAudience: OIDC.taskAudience,
    readingTaskServiceAccount: OIDC.taskAccount,
    readingTaskQueue: null,
  } as AppConfig;
}

function durable(projectId: string | null, databaseId = '(default)'): AppConfig {
  return { ...baseConfig(), entitlementDurableRequired: true, firebaseProjectId: projectId, firestoreDatabaseId: databaseId } as AppConfig;
}

function nonDurable(projectId: string | null): AppConfig {
  return { ...baseConfig(), entitlementDurableRequired: false, firebaseProjectId: projectId } as AppConfig;
}

const bearer = (sub: string) => `Bearer ${signHs256(SECRET, { sub, iss: ISSUER, aud: AUDIENCE })}`;

/** In-process Fastify inject only; never a network call. */
function postJson(app: FastifyInstance, url: string, authorization?: string, payload?: object) {
  let chain = app.inject().post(url);
  if (authorization) chain = chain.headers({ authorization });
  return (payload ? chain.payload(payload) : chain).end();
}

function captureLog() {
  const entries: Array<{ level: string; fields: Record<string, unknown>; msg: string }> = [];
  const at = (level: string) => (fields: Record<string, unknown>, msg: string) => { entries.push({ level, fields, msg }); };
  const log = {
    error: at('error'), warn: at('warn'), info: at('info'), fatal: at('fatal'),
    debug: () => undefined, trace: () => undefined, silent: () => undefined,
    level: 'info',
    child: () => log,
  } as unknown as FastifyBaseLogger;
  return { log, entries, text: () => JSON.stringify(entries) };
}

function linesApp() {
  const lines: string[] = [];
  const app = Fastify({ logger: { level: 'info', stream: { write: (line: string) => { lines.push(line); } } } });
  return {
    app,
    logs: () => lines.map((line) => JSON.parse(line) as Record<string, unknown>),
    text: () => lines.join('\n'),
  };
}

const quietTasks: PremiumAckTaskScheduler = {
  wake: async () => 'scheduled',
  recover: async () => 'scheduled',
};

function activePending(): BillingVerifyResult {
  return { ...billingResult('active', 'product_purchased'), acknowledgementPending: true };
}

const ackOk = async (): Promise<PlayAcknowledgeResult> => ({ ok: true, permanent: false, already: false });
const ackFail = async (): Promise<PlayAcknowledgeResult> => ({ ok: false, permanent: false, already: false });

function scriptedPlay(ack: 'ok' | 'fail' = 'fail') {
  const play = { acks: 0, verifies: 0, mode: ack, verifier: null as unknown as StoreVerifier };
  play.verifier = {
    configured: true,
    verify: async () => {
      play.verifies += 1;
      return activePending();
    },
    acknowledge: async () => {
      play.acks += 1;
      return play.mode === 'ok' ? ackOk() : ackFail();
    },
  };
  return play;
}

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  const now = Date.now();
  return {
    id: ackJobId('android', token),
    identityKey: keyOf('g10cd-owner'),
    platform: 'android',
    productId: LIFETIME,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: now,
    nextAttemptAtMs: now,
    status: 'pending',
    lastReason: 'awaiting_ack',
    ...overrides,
  };
}

const ackDoc = (store: MemoryDocumentStore, token: string) => store.docs.get(`billingAckOutbox/${ackJobId('android', token)}`);
const bindingDocs = (store: MemoryDocumentStore) => [...store.docs.entries()].filter(([path]) => path.startsWith('purchaseBindings/'));

/** Firestore-shaped store whose every read, query and transaction fails with a gRPC code. */
class BrokenStore implements FirestoreLike {
  calls = 0;
  constructor(private readonly code: number) {}
  private fail(): Promise<never> {
    this.calls += 1;
    return Promise.reject(Object.assign(new Error('grpc g10cd-hidden-project failure'), { code: this.code }));
  }
  collection() {
    const query = {
      where: () => query,
      orderBy: () => query,
      limit: () => query,
      startAfter: () => query,
      get: () => this.fail(),
    };
    return { ...query, doc: () => ({ get: () => this.fail() }) };
  }
  runTransaction<T>(): Promise<T> {
    return this.fail();
  }
}

/** Healthy outbox whose `method` fails mid-recovery with UNAVAILABLE (14). */
class MidFailOutbox implements PremiumAckOutbox {
  constructor(private readonly inner: PremiumAckOutbox, private readonly method: 'markDone' | 'release' | 'close') {}
  private fail(): Promise<never> {
    return Promise.reject(Object.assign(new Error('unavailable'), { code: 14 }));
  }
  enqueue(j: AckJob) { return this.inner.enqueue(j); }
  claim(...a: Parameters<PremiumAckOutbox['claim']>) { return this.inner.claim(...a); }
  markDone(...a: Parameters<PremiumAckOutbox['markDone']>) { return this.method === 'markDone' ? this.fail() : this.inner.markDone(...a); }
  close(...a: Parameters<PremiumAckOutbox['close']>) { return this.method === 'close' ? this.fail() : this.inner.close(...a); }
  recordFailure(...a: Parameters<PremiumAckOutbox['recordFailure']>) { return this.inner.recordFailure(...a); }
  release(...a: Parameters<PremiumAckOutbox['release']>) { return this.method === 'release' ? this.fail() : this.inner.release(...a); }
  listDue(n: number) { return this.inner.listDue(n); }
  listRecoverable() { return this.inner.listRecoverable(); }
  get(id: string) { return this.inner.get(id); }
}

async function routeApp(
  outbox: PremiumAckOutbox,
  options: {
    authorize?: 'real' | (() => Promise<boolean>);
    reverify?: () => Promise<BillingVerifyResult>;
    acknowledge?: () => Promise<PlayAcknowledgeResult>;
  } = {},
) {
  const { app, logs, text } = linesApp();
  const deps = {
    outbox,
    reverify: options.reverify ?? (async () => activePending()),
    acknowledge: options.acknowledge ?? ackOk,
  };
  if (options.authorize === 'real') await registerPremiumAckSweepRoute(app, baseConfig(), deps);
  else await registerPremiumAckSweepRoute(app, baseConfig(), deps, options.authorize ?? (async () => true));
  await app.ready();
  return { app, logs, text };
}

async function billingApp(config: AppConfig, google: StoreVerifier, repository?: FirestoreEntitlementRepository | FailClosedEntitlementRepository, ackOutbox?: PremiumAckOutbox) {
  const { app, logs, text } = linesApp();
  await registerBillingRoutes(app, config, { google }, repository, new MemorySharedWindowStore(), undefined, {
    ackTasks: quietTasks,
    ...(ackOutbox ? { ackOutbox } : {}),
  });
  await app.ready();
  return { app, logs, text };
}

/** A job that spent its automatic budget: closed + recoverable (stalled). */
async function stalled(outbox: PremiumAckOutbox, token: string): Promise<AckJob> {
  const entry = job(token, { createdAtMs: Date.now() - 80 * HOUR, nextAttemptAtMs: Date.now() - 1 });
  await outbox.enqueue(entry);
  const tally = await runPremiumAckSweep({ outbox, nowMs: Math.max(Date.now(), ackBudgetEndMs(entry)), reverify: async () => activePending() });
  expect(tally.closed).toBe(1);
  return entry;
}

function expectNoSecrets(text: string, tokens: string[] = []) {
  expect(text).not.toContain('g10cd-hidden-project');
  expect(text).not.toContain('g10cd-hidden-db');
  expect(text).not.toMatch(/purchaseToken|identityKey|sub:g10cd|settings\.host/);
  for (const token of tokens) {
    expect(text).not.toContain(token);
    expect(text).not.toContain(ackJobId('android', token));
  }
}

/**
 * D-196 (WP2 + WP3): a durable Firestore client exists only for the target the
 * WP2 startup gate accepted in this module graph, and only ONE target per
 * process (E2). Each factory test therefore gets a fresh module graph
 * (vi.resetModules) with the gate run on the approved emulator target
 * (demo-oracly, loopback host, explicit database); the shared-client reset
 * function no longer exists (E4). The static graph of this file never runs
 * the gate: every durable construction there is refused (fail closed).
 */
const GATE_EMULATOR_HOST = '127.0.0.1:8080';
const GATED_PROJECT = 'demo-oracly';
const GATE_KEYS = ['APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
const GATE_ENV: Record<string, string> = {
  APP_ENV: 'development',
  FIREBASE_PROJECT_ID: GATED_PROJECT,
  FIRESTORE_DATABASE_ID: '(default)',
  FIRESTORE_EMULATOR_HOST: GATE_EMULATOR_HOST,
};
const savedGateEnv: Record<string, string | undefined> = {};

type FreshGraph = {
  repo: typeof import('../src/billing/entitlement-repository.js');
  ack: typeof import('../src/billing/premium-play-ack.js');
};

/**
 * Fresh graph; when `gate` is true the WP2 gate registers the emulator target
 * on the real startup path (D-197: process.env read by the gate's reader,
 * frozen config, one-shot). NODE_ENV keeps the runner's value.
 */
async function freshGraph(gate: boolean): Promise<FreshGraph> {
  vi.resetModules();
  for (const key of GATE_KEYS) {
    if (key === 'NODE_ENV') continue;
    if (GATE_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = GATE_ENV[key];
  }
  if (gate) {
    const startupGate = await import('../src/firestore-target-startup-gate.js');
    startupGate.assertFirestoreStartupTarget({
      snapshot: startupGate.readFirestoreEnvSnapshot(process.env),
      config: Object.freeze(durable(GATED_PROJECT)),
      recheck: startupGate.readFirestoreEnvSnapshot(process.env),
    });
    expect(startupGate.acceptedFirestoreTarget()).not.toBeNull();
  }
  const repo = await import('../src/billing/entitlement-repository.js');
  const ack = await import('../src/billing/premium-play-ack.js');
  return { repo, ack };
}

beforeEach(() => {
  for (const key of GATE_KEYS) savedGateEnv[key] = process.env[key];
  injected.fail = false;
  injected.created.length = 0;
});

afterEach(() => {
  injected.fail = false;
  vi.useRealTimers();
  for (const key of GATE_KEYS) {
    if (savedGateEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedGateEnv[key];
  }
});

// ---------------------------------------------------------------------------
// U1–U2 factory matrix: durable × projectId × setup (outbox and entitlement)
// ---------------------------------------------------------------------------

describe('G10C-DURABILITY U1 outbox factory matrix', () => {
  it('not durable, no project: memory outbox, no Firestore client, no log', () => {
    const { log, entries } = captureLog();
    expect(createPremiumAckOutbox(nonDurable(null), { log })).toBeInstanceOf(MemoryPlayAckOutbox);
    expect(injected.created).toHaveLength(0);
    expect(entries).toEqual([]);
  });

  it('not durable, project set: still memory (dev/test unchanged), no Firestore client', () => {
    const { log, entries } = captureLog();
    expect(createPremiumAckOutbox(nonDurable('g10cd-dev'), { log })).toBeInstanceOf(MemoryPlayAckOutbox);
    expect(injected.created).toHaveLength(0);
    expect(entries).toEqual([]);
  });

  it('durable, no project: fail-closed outbox (never memory), one ERROR project_missing, no client', () => {
    const { log, entries } = captureLog();
    const outbox = createPremiumAckOutbox(durable(null), { log });
    expect(outbox).toBeInstanceOf(FailClosedPremiumAckOutbox);
    expect(outbox).not.toBeInstanceOf(MemoryPlayAckOutbox);
    expect(injected.created).toHaveLength(0);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: 'error',
      msg: PREMIUM_ACK_OUTBOX_UNAVAILABLE,
      fields: { severity: 'ERROR', errorCode: PREMIUM_ACK_OUTBOX_UNAVAILABLE, diagnosticStage: 'project_missing', operation: 'premium_ack_outbox' },
    });
  });

  it('durable, setup throws (gated target): fail-closed outbox, one ERROR setup_failed, error class only (SDK message masked by the factory)', async () => {
    const { ack } = await freshGraph(true);
    injected.fail = true;
    const { log, entries, text } = captureLog();
    const outbox = ack.createPremiumAckOutbox(durable(GATED_PROJECT), { log });
    expect(outbox).toBeInstanceOf(ack.FailClosedPremiumAckOutbox);
    expect(entries).toHaveLength(1);
    // D-196 E5: the factory never forwards the SDK error; the caller sees only
    // a fixed-code Error (name 'Error', no SDK TypeError / message).
    expect(entries[0]).toMatchObject({
      level: 'error',
      fields: { severity: 'ERROR', errorCode: PREMIUM_ACK_OUTBOX_UNAVAILABLE, diagnosticStage: 'setup_failed', errorName: 'Error' },
    });
    expect(Object.keys(entries[0].fields).sort()).toEqual(['diagnosticStage', 'errorCode', 'errorName', 'operation', 'requestId', 'severity']);
    expectNoSecrets(text());
    expect(text()).not.toContain(GATED_PROJECT);
    expect(text()).not.toContain(GATE_EMULATOR_HOST);
    expect(text()).not.toContain('firestore_client');
    expect(injected.created).toHaveLength(0);
  });

  it('durable, no gate decision in this process: fail-closed outbox, ERROR setup_failed, SDK constructor 0', async () => {
    const { ack } = await freshGraph(false);
    const { log, entries, text } = captureLog();
    const outbox = ack.createPremiumAckOutbox(durable('g10cd-hidden-project', 'g10cd-hidden-db'), { log });
    expect(outbox).toBeInstanceOf(ack.FailClosedPremiumAckOutbox);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ level: 'error', fields: { diagnosticStage: 'setup_failed', errorName: 'Error' } });
    expectNoSecrets(text());
    expect(injected.created).toHaveLength(0);
  });

  it('durable, setup ok (gated target): Firestore outbox on the shared client, one construction, no log', async () => {
    const { ack } = await freshGraph(true);
    const { log, entries } = captureLog();
    const outbox = ack.createPremiumAckOutbox(durable(GATED_PROJECT), { log });
    expect(outbox).toBeInstanceOf(ack.FirestorePlayAckOutbox);
    expect(injected.created).toHaveLength(1);
    expect(injected.created[0].settings).toEqual({ projectId: GATED_PROJECT, databaseId: '(default)' });
    expect(entries).toEqual([]);
  });

  it('a fail-closed outbox logs only at construction: its rejected calls add no log line', async () => {
    const { log, entries } = captureLog();
    const outbox = createPremiumAckOutbox(durable(null), { log });
    await expect(outbox.listDue(Date.now())).rejects.toBeInstanceOf(PremiumAckStorageUnavailable);
    await expect(outbox.claim('x', { nowMs: 1, mode: 'due' })).rejects.toBeInstanceOf(PremiumAckStorageUnavailable);
    expect(entries).toHaveLength(1);
  });
});

describe('G10C-DURABILITY U2 entitlement factory matrix (D-196: decision from the WP2 gate, one target)', () => {
  it('not durable → in-memory; durable no project → fail closed; no gate decision → fail closed (no client); setup throws → fail closed; ok → Firestore; other target → fail closed', async () => {
    expect(createEntitlementRepository(nonDurable('g10cd-dev'))).toBeInstanceOf(InMemoryEntitlementRepository);
    expect(createEntitlementRepository(durable(null))).toBeInstanceOf(FailClosedEntitlementRepository);
    // Static graph: the gate never ran → refused before any construction.
    expect(createEntitlementRepository(durable(GATED_PROJECT))).toBeInstanceOf(FailClosedEntitlementRepository);
    expect(injected.created).toHaveLength(0);
    const { repo } = await freshGraph(true);
    injected.fail = true;
    expect(repo.createEntitlementRepository(durable(GATED_PROJECT))).toBeInstanceOf(repo.FailClosedEntitlementRepository);
    injected.fail = false;
    expect(repo.createEntitlementRepository(durable(GATED_PROJECT))).toBeInstanceOf(repo.FirestoreEntitlementRepository);
    expect(injected.created).toHaveLength(1);
    expect(repo.createEntitlementRepository(durable(GATED_PROJECT, 'g10cd-qa-db'))).toBeInstanceOf(repo.FailClosedEntitlementRepository);
    expect(repo.createEntitlementRepository(durable('g10cd-b'))).toBeInstanceOf(repo.FailClosedEntitlementRepository);
    expect(injected.created).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// U3 fail-closed outbox: every method rejects, nothing looks healthy
// ---------------------------------------------------------------------------

describe('G10C-DURABILITY U3 FailClosedPremiumAckOutbox', () => {
  it('every method rejects with PremiumAckStorageUnavailable; paged listings exist and reject too', async () => {
    const outbox: PremiumAckOutbox = new FailClosedPremiumAckOutbox();
    const calls: Array<[string, () => Promise<unknown>]> = [
      ['enqueue', () => outbox.enqueue(job('u3'))],
      ['claim', () => outbox.claim('id', { nowMs: 1, mode: 'due' })],
      ['claim-recover', () => outbox.claim('id', { nowMs: 1, mode: 'recover' })],
      ['markDone', () => outbox.markDone('id', 'lease')],
      ['close', () => outbox.close('id', 'reason', 'lease')],
      ['recordFailure', () => outbox.recordFailure('id', 'reason', 2, 'lease')],
      ['release', () => outbox.release('id', 'lease')],
      ['listDue', () => outbox.listDue(1)],
      ['listRecoverable', () => outbox.listRecoverable()],
      ['get', () => outbox.get('id')],
      ['listDuePage', () => outbox.listDuePage!(1, { limit: 10 })],
      ['listRecoverablePage', () => outbox.listRecoverablePage!({ limit: 10 })],
    ];
    for (const [, call] of calls) {
      await expect(call()).rejects.toBeInstanceOf(PremiumAckStorageUnavailable);
    }
    expect(typeof outbox.listDuePage).toBe('function');
    expect(typeof outbox.listRecoverablePage).toBe('function');
    expect('listMode' in outbox).toBe(false);
  });

  it('settle on a fail-closed outbox throws (never "pending" or "acknowledged")', async () => {
    const { settlePremiumPlayAckDetailed } = await import('../src/billing/premium-play-ack.js');
    let acks = 0;
    await expect(settlePremiumPlayAckDetailed({
      request: { platform: 'android', productId: LIFETIME, purchaseToken: 'u3-settle' },
      result: activePending(),
      identityKey: keyOf('u3'),
      outbox: new FailClosedPremiumAckOutbox(),
      acknowledge: async () => { acks += 1; return ackOk(); },
      nowMs: Date.now(),
    })).rejects.toBeInstanceOf(PremiumAckStorageUnavailable);
    expect(acks).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// U5–U7 one shared, keyed Firestore object
// ---------------------------------------------------------------------------

describe('G10C-DURABILITY U5 one shared Firestore object for the ONE gate-accepted target (D-196 E2)', () => {
  it('same target → the same object, one construction; a different project or database → refused, no construction', async () => {
    const { repo } = await freshGraph(true);
    const a1 = repo.sharedDurableFirestore(durable(GATED_PROJECT));
    const a2 = repo.sharedDurableFirestore(durable(GATED_PROJECT));
    expect(a2).toBe(a1);
    expect(a1).toBe(injected.created[0].store);
    expect(injected.created).toHaveLength(1);
    expect(() => repo.sharedDurableFirestore(durable('g10cd-b'))).toThrow(/^firestore_client:config_mismatch$/);
    expect(() => repo.sharedDurableFirestore(durable(GATED_PROJECT, 'g10cd-qa-db'))).toThrow(/^firestore_client:config_mismatch$/);
    expect(injected.created.map((c) => c.settings)).toEqual([
      { projectId: GATED_PROJECT, databaseId: '(default)' },
    ]);
  });

  it('a setup failure is not cached: the next construction may succeed', async () => {
    const { repo } = await freshGraph(true);
    injected.fail = true;
    expect(() => repo.sharedDurableFirestore(durable(GATED_PROJECT))).toThrow(/^firestore_client:construct_failed$/);
    injected.fail = false;
    expect(repo.sharedDurableFirestore(durable(GATED_PROJECT))).toBe(injected.created[0].store);
    expect(injected.created).toHaveLength(1);
  });

  it('entitlement factory and outbox factory share the object: a job committed with the claim is the job the outbox reads', async () => {
    const { repo, ack: ackMod } = await freshGraph(true);
    const config = durable(GATED_PROJECT);
    const repository = repo.createEntitlementRepository(config) as FirestoreEntitlementRepository;
    const outbox = ackMod.createPremiumAckOutbox(config);
    expect(injected.created).toHaveLength(1);
    const entry = job('u5-shared');
    const ack: PlayAckWrite = { ...entry, status: 'pending' };
    expect(await repository.claimWithPlayAck(purchaseBindingKey('android', entry.purchaseToken), entry.identityKey, { platform: 'android', productId: LIFETIME }, ack)).toBe('claimed');
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'pending', purchaseToken: entry.purchaseToken });
    // Another database is a second target: refused (fail closed), never a client.
    const otherDb = ackMod.createPremiumAckOutbox(durable(GATED_PROJECT, 'g10cd-qa-db'), { log: captureLog().log });
    expect(otherDb).toBeInstanceOf(ackMod.FailClosedPremiumAckOutbox);
    await expect(otherDb.get(entry.id)).rejects.toBeInstanceOf(ackMod.PremiumAckStorageUnavailable);
    expect(injected.created).toHaveLength(1);
  });

  it('a Firestore repository passed in: the outbox reuses its own store, no new client is built', async () => {
    const store = new MemoryDocumentStore();
    const repository = new FirestoreEntitlementRepository(store);
    expect(repository.durableStore).toBe(store);
    const outbox = createPremiumAckOutbox(durable('g10cd-a'), { repository });
    expect(injected.created).toHaveLength(0);
    await new FirestorePlayAckOutbox(store).enqueue(job('u7'));
    expect(await outbox.get(ackJobId('android', 'u7'))).toMatchObject({ status: 'pending' });
  });

  it('a fail-closed repository is not a store: the outbox uses the shared client (or fails closed)', async () => {
    const first = await freshGraph(true);
    const outbox = first.ack.createPremiumAckOutbox(durable(GATED_PROJECT), { repository: new first.repo.FailClosedEntitlementRepository() });
    expect(outbox).toBeInstanceOf(first.ack.FirestorePlayAckOutbox);
    expect(injected.created).toHaveLength(1);
    // A new process (fresh graph, gate accepted) whose client cannot be set up.
    injected.fail = true;
    const second = await freshGraph(true);
    expect(second.ack.createPremiumAckOutbox(durable(GATED_PROJECT), { repository: new second.repo.FailClosedEntitlementRepository(), log: captureLog().log })).toBeInstanceOf(second.ack.FailClosedPremiumAckOutbox);
    expect(injected.created).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// R1–R5 route contract
// ---------------------------------------------------------------------------

describe('G10C-DURABILITY R1/R2 storage unavailable → sweep 5xx, recover 5xx', () => {
  it('sweep on a fail-closed outbox: 500, ERROR premium_ack_sweep_failed, no Play call', async () => {
    const play = scriptedPlay('ok');
    const { app, logs, text } = await routeApp(new FailClosedPremiumAckOutbox(), { reverify: play.verifier.verify as never, acknowledge: play.verifier.acknowledge as never });
    const response = await postJson(app, SWEEP_PATH, undefined, {});
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: { code: 'internal_error' } });
    expect(logs().find((l) => l.msg === 'premium_ack_sweep_failed')).toMatchObject({ severity: 'ERROR', status: 500, errorCode: 'PremiumAckStorageUnavailable' });
    expect(play.verifies + play.acks).toBe(0);
    expectNoSecrets(text());
    await app.close();
  });

  it('recover task (one job) on a fail-closed outbox: 500 (not 200), ERROR premium_ack_recovery_failed', async () => {
    const { app, logs, text } = await routeApp(new FailClosedPremiumAckOutbox());
    const response = await postJson(app, RECOVER_PATH, undefined, { jobId: ackJobId('android', 'r2-task') });
    expect(response.statusCode).toBe(500);
    expect(response.json()).toMatchObject({ error: { code: 'internal_error' } });
    expect(logs().find((l) => l.msg === 'premium_ack_recovery_failed')).toMatchObject({ severity: 'ERROR', status: 500, errorCode: 'PremiumAckStorageUnavailable' });
    expectNoSecrets(text(), ['r2-task']);
    await app.close();
  });

  it('recover-all (manual trigger) on a fail-closed outbox: 500', async () => {
    const { app } = await routeApp(new FailClosedPremiumAckOutbox());
    expect((await postJson(app, RECOVER_PATH, undefined, {})).statusCode).toBe(500);
    await app.close();
  });
});

describe('G10C-DURABILITY R3 storage errors after setup (PERMISSION_DENIED 7, UNAVAILABLE 14)', () => {
  for (const code of [7, 14]) {
    it(`code ${code}: sweep 500, recover task 500, recover-all 500; verify fails closed, no ack`, async () => {
      const broken = new BrokenStore(code);
      const outbox = FirestorePlayAckOutbox.withQueries(broken as never);
      const { app, logs, text } = await routeApp(outbox);
      expect((await postJson(app, SWEEP_PATH, undefined, {})).statusCode).toBe(500);
      expect((await postJson(app, RECOVER_PATH, undefined, { jobId: ackJobId('android', `r3-${code}`) })).statusCode).toBe(500);
      expect((await postJson(app, RECOVER_PATH, undefined, {})).statusCode).toBe(500);
      expect(logs().filter((l) => l.severity === 'ERROR' && String(l.msg).endsWith('_failed'))).toHaveLength(3);
      expectNoSecrets(text(), [`r3-${code}`]);
      await app.close();

      const play = scriptedPlay('ok');
      const billing = await billingApp(durable('g10cd-a'), play.verifier, new FirestoreEntitlementRepository(broken));
      const verify = await postJson(billing.app, VERIFY_PATH, bearer('r3-user'), { platform: 'android', productId: LIFETIME, purchaseToken: `r3-verify-${code}` });
      expect(verify.json()).toEqual({ status: 'error', reason: 'entitlement_binding_unavailable' });
      expect(play.acks).toBe(0);
      await billing.app.close();
    });
  }
});

describe('G10C-DURABILITY R4 healthy empty store vs unreachable store', () => {
  it('healthy, nothing due: sweep 200 ok; recover of an unknown job 200 skipped; recover of a done job 200 skipped', async () => {
    const store = new MemoryDocumentStore();
    const outbox = FirestorePlayAckOutbox.withQueries(store as never);
    const done = job('r4-done');
    await outbox.enqueue(done);
    const lease = await outbox.claim(done.id, { nowMs: Date.now(), mode: 'due' });
    expect(await outbox.markDone(done.id, lease!.lease)).toBe(true);
    const play = scriptedPlay('ok');
    const { app } = await routeApp(outbox, { reverify: play.verifier.verify as never, acknowledge: play.verifier.acknowledge as never });
    const sweep = await postJson(app, SWEEP_PATH, undefined, {});
    expect(sweep.statusCode).toBe(200);
    expect(sweep.json()).toMatchObject({ status: 'ok', done: 0, closed: 0, pending: 0 });
    const unknown = await postJson(app, RECOVER_PATH, undefined, { jobId: ackJobId('android', 'r4-unknown') });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toMatchObject({ status: 'ok', skipped: 1 });
    const doneRecover = await postJson(app, RECOVER_PATH, undefined, { jobId: done.id });
    expect(doneRecover.statusCode).toBe(200);
    expect(doneRecover.json()).toMatchObject({ status: 'ok', skipped: 1, done: 0 });
    expect(play.verifies + play.acks).toBe(0);
    await app.close();
  });

  it('the same requests on an unreachable outbox are 500 (never the healthy 200)', async () => {
    const { app } = await routeApp(new FailClosedPremiumAckOutbox());
    expect((await postJson(app, SWEEP_PATH, undefined, {})).statusCode).toBe(500);
    expect((await postJson(app, RECOVER_PATH, undefined, { jobId: ackJobId('android', 'r4-unknown') })).statusCode).toBe(500);
    await app.close();
  });
});

describe('G10C-DURABILITY R5 mid-recovery storage failure vs Play failure', () => {
  for (const method of ['markDone', 'release'] as const) {
    it(`${method} fails with UNAVAILABLE during recovery: 500`, async () => {
      const store = new MemoryDocumentStore();
      const inner = new FirestorePlayAckOutbox(store);
      const entry = await stalled(inner, `r5-${method}`);
      const reverify = method === 'release'
        ? async () => billingResult('error', 'play_http_503')
        : async () => activePending();
      const { app } = await routeApp(new MidFailOutbox(inner, method), { reverify });
      const response = await postJson(app, RECOVER_PATH, undefined, { jobId: entry.id });
      expect(response.statusCode).toBe(500);
      // The lease simply expires; the job stays stalled and recoverable.
      expect(ackDoc(store, entry.purchaseToken)).toMatchObject({ status: 'closed', recoverable: true });
      await app.close();
    });
  }

  it('terminal close fails with UNAVAILABLE during recovery: 500, reflect not called', async () => {
    const store = new MemoryDocumentStore();
    const inner = new FirestorePlayAckOutbox(store);
    const entry = await stalled(inner, 'r5-close');
    const { app } = await routeApp(new MidFailOutbox(inner, 'close'), { reverify: async () => billingResult('inactive', 'product_canceled') });
    expect((await postJson(app, RECOVER_PATH, undefined, { jobId: entry.id })).statusCode).toBe(500);
    expect(ackDoc(store, entry.purchaseToken)).toMatchObject({ status: 'closed', recoverable: true });
    await app.close();
  });

  it('Play reverify 503 (not storage) on a healthy store: unchanged 200 stalled, ERROR log', async () => {
    const store = new MemoryDocumentStore();
    const outbox = new FirestorePlayAckOutbox(store);
    const entry = await stalled(outbox, 'r5-play');
    const { app, logs } = await routeApp(outbox, { reverify: async () => billingResult('error', 'play_http_503') });
    const response = await postJson(app, RECOVER_PATH, undefined, { jobId: entry.id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', stalled: 1 });
    expect(logs().find((l) => l.msg === 'premium_ack_recovery')).toMatchObject({ severity: 'ERROR', ackPending: 1 });
    await app.close();
  });

  it('Play acknowledge failure (not storage) during recovery: unchanged 200 stalled', async () => {
    const store = new MemoryDocumentStore();
    const outbox = new FirestorePlayAckOutbox(store);
    const entry = await stalled(outbox, 'r5-ack');
    const { app } = await routeApp(outbox, { acknowledge: ackFail });
    const response = await postJson(app, RECOVER_PATH, undefined, { jobId: entry.id });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: 'ok', stalled: 1 });
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// R6 two revisions on one store · R7 restart and re-verify · existing rights
// ---------------------------------------------------------------------------

describe('G10C-DURABILITY R6 two revisions: a fail-closed revision never consumes a healthy job', () => {
  it('healthy verify writes the job; fail-closed sweep/recover answer 500 and leave it; healthy sweep finishes it', async () => {
    const store = new MemoryDocumentStore();
    const play = scriptedPlay('fail');
    const healthy = await billingApp(durable('g10cd-a'), play.verifier, new FirestoreEntitlementRepository(store));
    const verify = await postJson(healthy.app, VERIFY_PATH, bearer('r6-user'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r6-token' });
    expect(verify.json()).toMatchObject({ status: 'active' });
    const before = ackDoc(store, 'r6-token');
    expect(before).toMatchObject({ status: 'pending', attempts: 1, leaseOwner: null });

    // Revision B: durable required, Firestore could not be set up (D-196: in
    // this static graph no gate decision exists, so the factory refuses before
    // any construction — the same fail-closed outbox).
    injected.fail = true;
    const { log } = captureLog();
    const failClosed = createPremiumAckOutbox(durable('g10cd-a'), { log });
    expect(failClosed).toBeInstanceOf(FailClosedPremiumAckOutbox);
    const revisionB = await routeApp(failClosed, { acknowledge: ackOk });
    expect((await postJson(revisionB.app, SWEEP_PATH, undefined, { atMs: Number(before?.nextAttemptAtMs) })).statusCode).toBe(500);
    expect((await postJson(revisionB.app, RECOVER_PATH, undefined, { jobId: ackJobId('android', 'r6-token') })).statusCode).toBe(500);
    expect(ackDoc(store, 'r6-token')).toEqual(before);
    await revisionB.app.close();

    // Revision A (healthy) finishes the same job later.
    play.mode = 'ok';
    const tally = await runPremiumAckSweep({
      outbox: new FirestorePlayAckOutbox(store),
      nowMs: Number(before?.nextAttemptAtMs),
      reverify: async () => activePending(),
      acknowledge: play.verifier.acknowledge,
    });
    expect(tally).toMatchObject({ done: 1 });
    expect(ackDoc(store, 'r6-token')).toMatchObject({ status: 'done', lastReason: 'acknowledged' });
    // The existing right is untouched throughout.
    expect(bindingDocs(store)).toHaveLength(1);
    expect(bindingDocs(store)[0][1]).toMatchObject({ identityKey: keyOf('r6-user'), status: 'active' });
    await healthy.app.close();
  });
});

describe('G10C-DURABILITY R7 restart and re-verify of the same purchase', () => {
  it('a new app on the same store: same job id, no rewrite of the pending job, one binding, other account refused', async () => {
    const store = new MemoryDocumentStore();
    const play = scriptedPlay('fail');
    const first = await billingApp(durable('g10cd-a'), play.verifier, new FirestoreEntitlementRepository(store));
    expect((await postJson(first.app, VERIFY_PATH, bearer('r7-user'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r7-token' })).json()).toMatchObject({ status: 'active' });
    const pending = ackDoc(store, 'r7-token');
    await first.app.close();

    // Restart: new repository, new outbox, same durable store.
    const second = await billingApp(durable('g10cd-a'), play.verifier, new FirestoreEntitlementRepository(store));
    expect((await postJson(second.app, VERIFY_PATH, bearer('r7-user'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r7-token' })).json()).toMatchObject({ status: 'active' });
    const after = ackDoc(store, 'r7-token');
    // Inside the backoff window: same job, not reset (attempts, createdAtMs, nextAttemptAtMs kept).
    expect(after).toMatchObject({ id: ackJobId('android', 'r7-token'), attempts: pending?.attempts, createdAtMs: pending?.createdAtMs, nextAttemptAtMs: pending?.nextAttemptAtMs, status: 'pending' });
    expect(play.acks).toBe(1);
    expect((await postJson(second.app, VERIFY_PATH, bearer('r7-other'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r7-token' })).json()).toEqual({ status: 'unverified', reason: 'purchase_bound_to_other_account' });
    expect(bindingDocs(store)).toHaveLength(1);
    expect(bindingDocs(store)[0][1]).toMatchObject({ identityKey: keyOf('r7-user') });
    expect([...store.docs.keys()].filter((p) => p.startsWith('billingAckOutbox/')).sort()).toEqual([`billingAckOutbox/${ackJobId('android', 'r7-token')}`, 'billingAckOutbox/index'].sort());
    await second.app.close();
  });

  it('durable without a project (fail-closed app): verify never answers active, never acknowledges, one construction ERROR', async () => {
    const play = scriptedPlay('ok');
    const { app, logs, text } = await billingApp(durable(null), play.verifier);
    const verify = await postJson(app, VERIFY_PATH, bearer('r7-closed'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r7-closed-token' });
    expect(verify.json()).toEqual({ status: 'error', reason: 'entitlement_binding_unavailable' });
    expect(play.acks).toBe(0);
    expect(logs().filter((l) => l.errorCode === PREMIUM_ACK_OUTBOX_UNAVAILABLE)).toHaveLength(1);
    expectNoSecrets(text(), ['r7-closed-token']);
    await app.close();
  });

  it('not durable (dev/test): memory path unchanged — verify active, sweep 200', async () => {
    const play = scriptedPlay('ok');
    const { app } = await billingApp(nonDurable(null), play.verifier, undefined);
    expect((await postJson(app, VERIFY_PATH, bearer('r7-dev'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r7-dev-token' })).json()).toMatchObject({ status: 'active' });
    expect(play.acks).toBe(1);
    expect(injected.created).toHaveLength(0);
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// R8 Play RTDN path uses the app's shared outbox and store
// ---------------------------------------------------------------------------

function purchasedNotice(token: string) {
  return {
    message: {
      messageId: `m-${token}-${Math.random()}`,
      data: Buffer.from(JSON.stringify({
        packageName: 'app.oracly',
        eventTimeMillis: String(Date.now()),
        oneTimeProductNotification: { purchaseToken: token, sku: LIFETIME, notificationType: 1 },
      })).toString('base64'),
    },
  };
}

describe('G10C-DURABILITY R8 RTDN purchase notice: shared outbox, no per-notice client', () => {
  it('the notice sweep works on the job the verify wrote (same store); no Firestore client is built per notice', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const store = new MemoryDocumentStore();
    const repository = new FirestoreEntitlementRepository(store);
    const play = scriptedPlay('fail');
    const app = await testApp(durable('g10cd-rtdn'), undefined, { billing: { google: play.verifier }, entitlementRepository: repository });
    expect((await postJson(app, VERIFY_PATH, bearer('r8-user'), { platform: 'android', productId: LIFETIME, purchaseToken: 'r8-token' })).json()).toMatchObject({ status: 'active' });
    expect(ackDoc(store, 'r8-token')).toMatchObject({ status: 'pending', attempts: 1 });
    const builtBefore = injected.created.length;

    vi.setSystemTime(Date.now() + HOUR); // past the first backoff slot
    const forged = await postJson(app, RTDN_PATH, 'Bearer not-the-push-account', purchasedNotice('r8-token'));
    expect(forged.statusCode).toBe(401);
    const notice = await postJson(app, RTDN_PATH, `Bearer ${OIDC.rtdnToken}`, purchasedNotice('r8-token'));
    expect(notice.statusCode).toBe(200);
    // The RTDN sweep claimed and wrote THIS store's job (reverify through the
    // unconfigured server Play client → a fenced failure write, attempts + 1).
    expect(ackDoc(store, 'r8-token')).toMatchObject({ status: 'pending', attempts: 2, leaseOwner: null });
    expect(String(ackDoc(store, 'r8-token')?.lastReason)).toMatch(/^reverify_/);
    expect(injected.created.length).toBe(builtBefore);
    expect(bindingDocs(store)).toHaveLength(1);
    await app.close();
  });
});

// ---------------------------------------------------------------------------
// R9 auth regression · R10 timer
// ---------------------------------------------------------------------------

describe('G10C-DURABILITY R9 OIDC unchanged: auth before storage', () => {
  it('no token / malformed token → 401 on sweep and recover, storage never touched; a valid task token reaches storage', async () => {
    const broken = new BrokenStore(14);
    const { app } = await routeApp(FirestorePlayAckOutbox.withQueries(broken as never), { authorize: 'real' });
    for (const path of [SWEEP_PATH, RECOVER_PATH]) {
      expect((await postJson(app, path, undefined, {})).statusCode).toBe(401);
      expect((await postJson(app, path, 'Bearer not-a-jwt', {})).statusCode).toBe(401);
      expect((await postJson(app, path, 'Bearer a.b.c', {})).statusCode).toBe(401);
    }
    expect(broken.calls).toBe(0);
    expect((await postJson(app, SWEEP_PATH, `Bearer ${OIDC.taskToken}`, {})).statusCode).toBe(500);
    expect((await postJson(app, RECOVER_PATH, `Bearer ${OIDC.taskToken}`, {})).statusCode).toBe(500);
    expect(broken.calls).toBeGreaterThan(0);
    await app.close();
  });

  it('fail-closed outbox: unauthenticated calls stay 401 (not 500)', async () => {
    const { app } = await routeApp(new FailClosedPremiumAckOutbox(), { authorize: 'real' });
    expect((await postJson(app, SWEEP_PATH, undefined, {})).statusCode).toBe(401);
    expect((await postJson(app, RECOVER_PATH, undefined, {})).statusCode).toBe(401);
    await app.close();
  });
});

describe('G10C-DURABILITY R10 timer sweep on a fail-closed outbox', () => {
  it('never throws; logs premium_ack_sweep_failed with the error class only', async () => {
    const { log, entries, text } = captureLog();
    await expect(runPremiumAckTimerSweep(log, { outbox: new FailClosedPremiumAckOutbox(), reverify: async () => activePending() })).resolves.toBeUndefined();
    expect(entries.find((e) => e.msg === 'premium_ack_sweep_failed')).toMatchObject({ fields: { errorCode: 'PremiumAckStorageUnavailable' } });
    expectNoSecrets(text());
  });
});
