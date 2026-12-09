/**
 * PO FIX 26 — OIDC-bound Play QA scheduler routes for existing workers.
 * LOCAL ONLY: authorize seam stubbed; no Cloud Scheduler / network.
 */
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PLAY_QA_SERVICE, PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import {
  ENERGY_PENDING_CONSUME_PATH,
  HELD_RECONCILE_PATH,
  registerQaSchedulerWorkerRoutes,
} from '../src/routes/qa-scheduler-workers.js';
import { testConfig } from './helpers-core.js';

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('FIX 26 QA scheduler worker routes', () => {
  it('registers only on Play QA; OIDC deny → 401; authorize seam runs the existing workers', async () => {
    const prod = Fastify();
    await registerQaSchedulerWorkerRoutes(
      prod,
      testConfig({
        APP_ENV: 'production',
        NODE_ENV: 'production',
        K_SERVICE: PRODUCTION_SERVICE,
        FIREBASE_PROJECT_ID: 'oracly-7f613',
      }),
      { firestore: null, packs: null, heldWorker: null },
      async () => true,
    );
    expect((await prod.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH })).statusCode).toBe(404);
    expect((await prod.inject({ method: 'POST', url: HELD_RECONCILE_PATH })).statusCode).toBe(404);
    await prod.close();

    const deny = Fastify();
    const qaConfig = testConfig({
      APP_ENV: 'production',
      NODE_ENV: 'production',
      K_SERVICE: PLAY_QA_SERVICE,
      FIREBASE_PROJECT_ID: 'oracly-7f613',
      FIRESTORE_DATABASE_ID: 'oracly-play-qa',
      GOOGLE_PLAY_PACKAGE_NAME: 'com.oracly.app',
    });
    await registerQaSchedulerWorkerRoutes(
      deny,
      qaConfig,
      { firestore: null, packs: null, heldWorker: null },
      async () => false,
    );
    expect((await deny.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH })).statusCode).toBe(401);
    expect((await deny.inject({ method: 'POST', url: HELD_RECONCILE_PATH })).statusCode).toBe(401);
    await deny.close();

    let pendingCalls = 0;
    let heldCalls = 0;
    const allow = Fastify();
    const fakeStore = {
      collection: () => ({
        where: () => ({
          orderBy: () => ({
            limit: () => ({
              get: async () => {
                pendingCalls += 1;
                return { docs: [] };
              },
            }),
          }),
        }),
      }),
    };
    await registerQaSchedulerWorkerRoutes(
      allow,
      qaConfig,
      {
        firestore: fakeStore as never,
        packs: {
          retryPendingPlayConsume: async () => {
            throw new Error('should_not_run_on_empty');
          },
        },
        heldWorker: {
          runBatch: async () => {
            heldCalls += 1;
            return { scanned: 0, items: [], nextCursor: null };
          },
        },
      },
      async () => true,
    );
    expect((await allow.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH, payload: {} })).statusCode)
      .toBe(200);
    expect((await allow.inject({ method: 'POST', url: HELD_RECONCILE_PATH, payload: {} })).json())
      .toMatchObject({ status: 'ok', scanned: 0 });
    expect(pendingCalls).toBe(1);
    expect(heldCalls).toBe(1);
    await allow.close();
  });

  it('createHeldReconcileWorker qaSchedulerBound only when K_SERVICE is Play QA', async () => {
    vi.resetModules();
    const { createHeldReconcileWorker } = await import('../src/energy/orchestrator/spend-orchestrator.js');
    const { SpendError } = await import('../src/energy/orchestrator/spend-decision-model.js');
    const { MemoryDocumentStore } = await import('../src/reading/memory-document-store.js');
    const store = new MemoryDocumentStore();
    const clock = { now: () => new Date(0) };
    const deps = {
      candidates: async () => [],
      qaSchedulerBound: true as const,
      energyLedger: null,
      costTable: null,
      weeklyFreeKinds: null,
      adapters: null,
    };
    vi.stubEnv('K_SERVICE', PRODUCTION_SERVICE);
    vi.stubEnv('VITEST', 'true');
    expect(() => createHeldReconcileWorker(store as never, clock, deps as never)).toThrow(SpendError);

    vi.stubEnv('K_SERVICE', PLAY_QA_SERVICE);
    // Still fails closed on missing orchestrator deps — but not test_factory_not_allowed.
    try {
      createHeldReconcileWorker(store as never, clock, deps as never);
      expect.unreachable('must fail closed on deps');
    } catch (error) {
      expect(error).toBeInstanceOf(SpendError);
      expect((error as InstanceType<typeof SpendError>).code).not.toBe('test_factory_not_allowed');
    }
  });
});
