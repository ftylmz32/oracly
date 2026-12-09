import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import {
  COFFEE_SPEND_PRODUCTION_ENABLED,
  coffeeSpendOrchestratorEnabled,
  loadConfig,
  productionEnergyAuthorized,
} from '../src/config.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import { createHeldReconcileWorker, createSpendOrchestrator } from '../src/energy/orchestrator/spend-orchestrator.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import {
  APPROVED_PILOT_ENERGY_COST_TABLE,
  coffeeSpendPrerequisitesFor,
  createQaHeldReconcileWorker,
} from '../src/reading/coffee-spend-port-resolver.js';
import { createCoffeeSpendProtectedAdapters } from '../src/energy/orchestrator/adapters/index.js';
import { COFFEE_V3_CAPTURE_CONTRACT } from '../src/reading/operation-model.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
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

      // 4. Real buildServer + createQaHeldReconcileWorker + createCoffeeSpendProtectedAdapters:
      //    - activation=false & admissionCeilingMicros=null
      //    - synthetic held_unknown reservation genuinely recovered to released (balance restored)
      //    - new energy spend remains closed (createReserve === null)
      type Doc = Record<string, unknown>;
      const docs = new Map<string, Doc>();
      const makeRef = (path: string) => ({
        path,
        async get() {
          const d = docs.get(path);
          return { exists: d !== undefined, data: () => (d ? { ...d } : undefined) };
        },
      });
      const fakeDb = {
        collection(name: string) {
          const makeQuery = (filters: Array<[string, unknown]>, order: string | null, after: unknown, lim: number | null) => ({
            where: (field: string, _op: string, value: unknown) => makeQuery([...filters, [field, value]], order, after, lim),
            orderBy: (field: unknown) => makeQuery(filters, field as string, after, lim),
            startAfter: (value: unknown) => makeQuery(filters, order, value, lim),
            limit: (n: number) => makeQuery(filters, order, after, n),
            async get() {
              let rows = [...docs.entries()]
                .filter(([path]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/'))
                .map(([path, data]) => ({ id: path.slice(name.length + 1), data }))
                .filter((r) => filters.every(([f, v]) => r.data[f] === v));
              if (order) rows.sort((x, y) => String(x.data[order]).localeCompare(String(y.data[order])));
              if (order && after !== undefined) rows = rows.filter((r) => String(r.data[order]) > String(after));
              if (lim !== null) rows = rows.slice(0, lim);
              return { docs: rows.map((r) => ({ id: r.id, data: () => ({ ...r.data }) })) };
            },
          });
          return { doc: (id: string) => makeRef(`${name}/${id}`), ...makeQuery([], null, undefined, null) };
        },
        async runTransaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
          const pending = new Map<string, Doc | null>();
          const p = (ref: unknown) => (ref as { path: string }).path;
          const tx = {
            get: async (ref: unknown) => {
              const d = pending.has(p(ref)) ? pending.get(p(ref)) : docs.get(p(ref));
              return { exists: d != null, data: () => (d ? { ...d } : undefined) };
            },
            set: (ref: unknown, data: Doc) => { pending.set(p(ref), { ...data }); },
            update: (ref: unknown, data: Doc) => { pending.set(p(ref), { ...(docs.get(p(ref)) ?? {}), ...data }); },
            delete: (ref: unknown) => { pending.set(p(ref), null); },
          };
          const out = await fn(tx);
          for (const [path, data] of pending) {
            if (data === null) docs.delete(path);
            else docs.set(path, data);
          }
          return out;
        },
      };

      const owner = 'sub:rel02d2-synthetic-owner';
      const operationId = createHash('sha256').update('rel02d2-synthetic-held-op').digest('hex').slice(0, 32);
      const clock = { now: () => new Date('2026-12-09T12:00:00Z'), nowMs: () => Date.parse('2026-12-09T12:00:00Z') };
      const sourceRef = 'synthetic\0rel02d2-lot';
      const lotId = lotIdFor('purchase', sourceRef);
      docs.set(`energyLots/${lotId}`, {
        schemaVersion: 2, lotId, identityKey: owner, ownerRemoved: false, source: 'purchase',
        sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: 20, remaining: 20, reserved: 0,
        committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
      });
      docs.set(`energyBalances/${balanceId(owner)}`, {
        schemaVersion: 1, identityKey: owner, available: 20, reserved: 0,
        openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
        version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
      });
      docs.set(`readingOperations/${operationId}`, {
        schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr', status: 'waiting',
        createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000, sourceRequestId: 'synthetic-src-rel02d2',
        resultId: null, failureCode: null, acceleratedAtMs: null, gemDebitId: null, executionStartedAtMs: null,
        executionMode: 'durable', coffeeIntention: null, coffeeInputContract: null, coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
      });

      // Seed a canonical held_unknown decision using the real orchestrator in local test setup,
      // then transition the operation to failed so persisted evidence proves not_delivered -> refund.
      const prevVitest = process.env.VITEST;
      process.env.VITEST = 'true';
      try {
        const creditLedger = new FirestoreReadingCreditLedger(fakeDb as never, clock as never);
        const seedPort = createSpendOrchestrator(fakeDb as never, clock as never, {
          energyLedger: new FirestoreEnergyLedger(fakeDb as never, clock as never),
          costTable: APPROVED_PILOT_ENERGY_COST_TABLE,
          weeklyFreeKinds: new Set(),
          adapters: createCoffeeSpendProtectedAdapters(fakeDb as never, creditLedger),
          readingFlowSettlement: true,
        });
        await seedPort.reserve({ identityKey: owner }, { operationId });
        // Mark operation as failed without delivery so release transitions through held_unknown → reconciled
        const dId = decisionIdFor(owner, operationId);
        const decisionDoc = docs.get(`spendDecisions/${dId}`)!;
        docs.set(`spendDecisions/${dId}`, { ...decisionDoc, state: 'held_unknown', heldAtMs: clock.nowMs() });
        docs.set(`readingOperations/${operationId}`, {
          ...docs.get(`readingOperations/${operationId}`)!,
          status: 'failed',
          failureCode: 'unavailable',
        });
      } finally {
        if (prevVitest === undefined) delete process.env.VITEST;
        else process.env.VITEST = prevVitest;
      }

      const dId = decisionIdFor(owner, operationId);
      assert.equal(docs.get(`spendDecisions/${dId}`)?.state, 'held_unknown');
      assert.equal((docs.get(`energyBalances/${balanceId(owner)}`)?.reserved as number) > 0, true);

      // Verify new energy spend remains CLOSED when protectedAdapters=null (activation=false)
      const closedNewSpend = coffeeSpendPrerequisitesFor({
        costTable: APPROVED_PILOT_ENERGY_COST_TABLE,
        firstFreePolicy: 'oncePerAccountPilot',
        weeklyFreeKinds: new Set(['coffee']),
        spendCapMicros: 5_000_000,
        killSwitch: false,
        admissionCeilingMicros: null,
        protectedAdapters: null,
      });
      assert.equal(closedNewSpend.createReserve, null);
      assert.equal(closedNewSpend.createBinding, null);

      // Now assemble the REAL production held-reconcile worker (activation=false, admissionCeilingMicros=null)
      const realWorker = createQaHeldReconcileWorker(
        {
          costTable: APPROVED_PILOT_ENERGY_COST_TABLE,
          firstFreePolicy: 'oncePerAccountPilot',
          weeklyFreeKinds: new Set(['coffee']),
          spendCapMicros: 5_000_000,
          killSwitch: false,
          admissionCeilingMicros: null,
          protectedAdapters: createCoffeeSpendProtectedAdapters,
        },
        fakeDb as never,
        clock as never,
      );
      assert.ok(realWorker !== null, 'heldWorker must assemble even with admissionCeilingMicros=null and activation=false');
      const liveApp = await buildServer({
        config: config as never,
        appCheck: { mode: 'bypass', verify: async () => ({ ok: true }) } as never,
        aiConsentRecords: stubConsent,
        registerReviewAccess: async () => {},
        registerEnergyWallet: async (routeApp, routeConfig) => {
          await registerQaSchedulerWorkerRoutes(
            routeApp,
            routeConfig,
            { firestore: fakeDb as never, packs: null, heldWorker: realWorker },
            async () => true,
          );
        },
      });
      const heldRes = await liveApp.inject({ method: 'POST', url: HELD_RECONCILE_PATH, payload: {} });
      assert.equal(heldRes.statusCode, 200);
      const heldBody = heldRes.json() as { status: string; scanned: number; items: Array<{ decisionId: string; outcome: string }> };
      assert.equal(heldBody.status, 'ok');
      assert.equal(heldBody.scanned, 1);
      assert.equal(heldBody.items[0]?.decisionId, dId);
      assert.equal(heldBody.items[0]?.outcome, 'released');
      assert.equal(docs.get(`spendDecisions/${dId}`)?.state, 'released');
      assert.equal(docs.get(`energyBalances/${balanceId(owner)}`)?.available, 20);
      assert.equal(docs.get(`energyBalances/${balanceId(owner)}`)?.reserved, 0);
      await liveApp.close();
    } finally {
      if (prevService === undefined) delete process.env.K_SERVICE;
      else process.env.K_SERVICE = prevService;
    }
  });
});
