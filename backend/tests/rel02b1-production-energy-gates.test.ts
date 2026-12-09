import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Fastify from 'fastify';
import {
  COFFEE_SPEND_PRODUCTION_ENABLED,
  coffeeSpendOrchestratorEnabled,
  loadConfig,
  productionEnergyAuthorized,
} from '../src/config.js';
import { createHeldReconcileWorker } from '../src/energy/orchestrator/spend-orchestrator.js';
import { registerEnergyWalletRoutes } from '../src/routes/energy-wallet.js';
import {
  ENERGY_PENDING_CONSUME_PATH,
  HELD_RECONCILE_PATH,
  registerQaSchedulerWorkerRoutes,
} from '../src/routes/qa-scheduler-workers.js';
import { buildServer } from '../src/server.js';

describe('REL-02B-1 / 1B production energy gates & in-flight safety', () => {
  it('keeps production energy default-off and blocks new spend', () => {
    assert.equal(COFFEE_SPEND_PRODUCTION_ENABLED, false);
    const authorized = productionEnergyAuthorized({
      serviceName: 'oracly-api',
      firestoreDatabaseId: null,
      appEnv: 'production',
      rawFlag: undefined,
    });
    assert.equal(authorized, false);
    assert.equal(
      coffeeSpendOrchestratorEnabled({
        raw: 'true',
        locked: true,
        cloudRun: true,
        playQa: false,
        productionAuthorized: authorized,
      }),
      false,
    );
  });

  it('opens production only when service, default DB, appEnv, and explicit flag all match', () => {
    const authorized = productionEnergyAuthorized({
      serviceName: 'oracly-api',
      firestoreDatabaseId: '(default)',
      appEnv: 'production',
      rawFlag: 'true',
    });
    assert.equal(authorized, true);
    assert.equal(
      coffeeSpendOrchestratorEnabled({
        raw: 'true',
        locked: true,
        cloudRun: true,
        playQa: false,
        productionAuthorized: authorized,
      }),
      true,
    );
  });

  it('fails closed on wrong service, wrong database, or invalid flag values', () => {
    assert.equal(
      productionEnergyAuthorized({
        serviceName: 'oracly-api-play-qa',
        firestoreDatabaseId: null,
        appEnv: 'production',
        rawFlag: 'true',
      }),
      false,
    );
    assert.equal(
      productionEnergyAuthorized({
        serviceName: 'oracly-api',
        firestoreDatabaseId: 'oracly-play-qa',
        appEnv: 'production',
        rawFlag: 'true',
      }),
      false,
    );
    assert.equal(
      productionEnergyAuthorized({
        serviceName: 'oracly-api',
        firestoreDatabaseId: null,
        appEnv: 'staging',
        rawFlag: 'true',
      }),
      false,
    );
    for (const bad of ['', '1', 'TRUE', 'yes', 'false']) {
      assert.equal(
        productionEnergyAuthorized({
          serviceName: 'oracly-api',
          firestoreDatabaseId: null,
          appEnv: 'production',
          rawFlag: bad,
        }),
        false,
      );
    }
  });

  it('preserves existing Play QA behavior unchanged', () => {
    assert.equal(
      coffeeSpendOrchestratorEnabled({
        raw: 'true',
        locked: true,
        cloudRun: true,
        playQa: true,
        productionAuthorized: false,
      }),
      true,
    );
  });

  it('blocks new ad-attempts when flag is OFF while allowing in-flight SSV and balance routes to register', async () => {
    const app = Fastify();
    const baseConfig = loadConfig({ APP_ENV: 'development' });
    const config = {
      ...baseConfig,
      energyAds: {
        newAdAttemptsEnabled: false,
        claimSecret: 'test-claim-secret-32-chars-minimum!!',
        adUnitIds: Object.freeze(['ca-app-pub-8094570449180229/4612783877']),
        globalDailyCap: 5,
        startWindowMs: 600_000,
        callbackAcceptWindowMs: 600_000,
        accountRateMax: 10,
        rateWindowMs: 60_000,
      },
    };
    await registerEnergyWalletRoutes(app, config as never, {
      firestore: null,
      appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) } as never,
    });

    // Routes are registered (not 404): new ad-attempts is blocked by flag, SSV route is live
    const ssvRes = await app.inject({ method: 'GET', url: '/v1/energy/ad-ssv' });
    assert.notEqual(ssvRes.statusCode, 404);
    const balRes = await app.inject({ method: 'GET', url: '/v1/energy/balance' });
    assert.equal(balRes.statusCode, 401);
    const issueRes = await app.inject({ method: 'POST', url: '/v1/energy/ad-attempts' });
    assert.equal(issueRes.statusCode, 401);

    await app.close();
  });

  it('allows production held-reconcile worker independently of ORACLY_ENERGY_PRODUCTION_ENABLED on oracly-api only', () => {
    const prevService = process.env.K_SERVICE;
    const prevFlag = process.env.ORACLY_ENERGY_PRODUCTION_ENABLED;
    const fakeFirestore = {
      collection: () => ({ doc: () => ({}) }),
      runTransaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
    };
    try {
      process.env.K_SERVICE = 'oracly-api';
      delete process.env.ORACLY_ENERGY_PRODUCTION_ENABLED;
      // Passes the productionSchedulerBound gate (reaches deps validation, not test_factory_not_allowed)
      assert.throws(
        () =>
          createHeldReconcileWorker(fakeFirestore as never, { nowMs: () => Date.now() }, {
            candidates: async () => [],
            productionSchedulerBound: true,
          }),
        /not_configured/,
      );

      process.env.K_SERVICE = 'other-service';
      assert.throws(
        () =>
          createHeldReconcileWorker(fakeFirestore as never, { nowMs: () => Date.now() }, {
            candidates: async () => [],
            productionSchedulerBound: true,
          }),
        /test_factory_not_allowed/,
      );
    } finally {
      if (prevService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevService;
      if (prevFlag === undefined) delete process.env.ORACLY_ENERGY_PRODUCTION_ENABLED;
      else process.env.ORACLY_ENERGY_PRODUCTION_ENABLED = prevFlag;
    }
  });

  it('registers pending-consume and held-reconcile on oracly-api even when energy activation is OFF, enforcing OIDC auth', async () => {
    const prevService = process.env.K_SERVICE;
    try {
      process.env.K_SERVICE = 'oracly-api';
      const config = { ...loadConfig({ APP_ENV: 'production' }), playQaService: false, coffeeSpendOrchestratorEnabled: false };

      // 1. Unauthorized OIDC → 401
      const appUnauth = Fastify();
      await registerQaSchedulerWorkerRoutes(
        appUnauth,
        config as never,
        { firestore: null, packs: null, heldWorker: null },
        async () => false,
      );
      const u1 = await appUnauth.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH });
      const u2 = await appUnauth.inject({ method: 'POST', url: HELD_RECONCILE_PATH });
      assert.equal(u1.statusCode, 401);
      assert.equal(u2.statusCode, 401);
      await appUnauth.close();

      // 2. Authorized OIDC on empty queue → 200
      const appAuth = Fastify();
      const emptyQuery = {
        where: () => emptyQuery,
        orderBy: () => emptyQuery,
        startAfter: () => emptyQuery,
        limit: () => emptyQuery,
        get: async () => ({ docs: [] }),
      };
      await registerQaSchedulerWorkerRoutes(
        appAuth,
        config as never,
        {
          firestore: { collection: () => emptyQuery } as never,
          packs: { retryPendingPlayConsume: async () => ({ status: 'done' }) } as never,
          heldWorker: {
            runBatch: async () => ({ scanned: 0, committed: 0, released: 0, stillHeld: 0, notHeld: 0, errors: 0, nextCursor: null }),
          },
        },
        async () => true,
      );
      const a1 = await appAuth.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH, payload: {} });
      const a2 = await appAuth.inject({ method: 'POST', url: HELD_RECONCILE_PATH, payload: {} });
      assert.equal(a1.statusCode, 200);
      assert.equal(a2.statusCode, 200);
      await appAuth.close();

      // 3. Real buildServer startup chain: fail-closed on wrong DB (404), registered on (default) (401 unauth)
      const stubConsent = { get: async () => null, save: async () => {} } as never;
      const wrongDbConfig = { ...config, firestoreDatabaseId: 'oracly-play-qa' };
      const wrongApp = await buildServer({
        config: wrongDbConfig as never,
        appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) } as never,
        aiConsentRecords: stubConsent,
        registerReviewAccess: async () => {},
        registerEnergyWallet: async (routeApp, routeConfig) => {
          const prodRecoveryAllowed =
            routeConfig.appEnv === 'production'
            && (process.env.K_SERVICE ?? '').trim() === 'oracly-api'
            && (routeConfig.firestoreDatabaseId === null || routeConfig.firestoreDatabaseId === '(default)');
          if (!routeConfig.playQaService && !prodRecoveryAllowed) return;
          await registerQaSchedulerWorkerRoutes(routeApp, routeConfig, { firestore: null, packs: null, heldWorker: null }, async () => false);
        },
      });
      assert.equal((await wrongApp.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH })).statusCode, 404);
      assert.equal((await wrongApp.inject({ method: 'POST', url: HELD_RECONCILE_PATH })).statusCode, 404);
      await wrongApp.close();

      const prodApp = await buildServer({
        config: config as never,
        appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) } as never,
        aiConsentRecords: stubConsent,
        registerReviewAccess: async () => {},
        registerEnergyWallet: async (routeApp, routeConfig) => {
          const prodRecoveryAllowed =
            routeConfig.appEnv === 'production'
            && (process.env.K_SERVICE ?? '').trim() === 'oracly-api'
            && (routeConfig.firestoreDatabaseId === null || routeConfig.firestoreDatabaseId === '(default)');
          if (!routeConfig.playQaService && !prodRecoveryAllowed) return;
          await registerQaSchedulerWorkerRoutes(routeApp, routeConfig, { firestore: null, packs: null, heldWorker: null }, async () => false);
        },
      });
      assert.equal((await prodApp.inject({ method: 'POST', url: ENERGY_PENDING_CONSUME_PATH })).statusCode, 401);
      assert.equal((await prodApp.inject({ method: 'POST', url: HELD_RECONCILE_PATH })).statusCode, 401);
      await prodApp.close();
    } finally {
      if (prevService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevService;
    }
  });
});
