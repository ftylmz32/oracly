/**
 * D-223 COFFEE-PROD-ASSEMBLY — component tests (synthetic, LOCAL ONLY).
 *
 *  - production binding builder (coffee-spend-port-resolver.ts): every missing prerequisite
 *    (cost table, spend cap, K0 ceiling) → no builder / no port (fail-closed, today's
 *    production state); all present → a binding with gate, settle, held port and K0 release
 *    built from the REAL parts on ONE in-memory client;
 *  - reserve port: K0 admission is MANDATORY (missing ceiling → no port); a refused admission
 *    ends the create before any spend decision; an admitted create without a spend source
 *    returns its K0 hold;
 *  - K8 / K10 409 branches answer BEFORE any write (no operation, no review credit);
 *  - a spendRequired operation never reaches the legacy payment path (flag-off flow).
 *
 * In-memory MemoryDocumentStore + bare Fastify app (no server.ts, no tests/helpers*.ts other
 * than helpers-core). Not emulator evidence, not production evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { StaticAppCheckVerifier } from '../src/auth/app-check.js';
import type { AppConfig } from '../src/config.js';
import {
  DeepTarotPassAdapter,
  FortunePackAdapter,
  ReadingCommerceAdapter,
} from '../src/energy/orchestrator/adapters/index.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import { ErrorCode, errorEnvelope } from '../src/errors.js';
import { bindAiConsentToServer } from '../src/privacy/third-party-consent.js';
import type { ServerClock } from '../src/reading/clock.js';
import { coffeeBudgetAdmissionKey } from '../src/reading/coffee-budget-admission.js';
import {
  coffeeSpendAssemblyReady,
  coffeeSpendPrerequisitesFor,
  createCoffeeSpendBindingBuilder,
  createCoffeeSpendReservePort,
  resolveCoffeeSpendSettlementPort,
  type CoffeeSpendAssemblyInputs,
} from '../src/reading/coffee-spend-port-resolver.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationError, ReadingOperationService } from '../src/reading/operation-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import { registerPaidReadingOperationRoute } from '../src/routes/paid-reading-operations.js';
import { registerReadingOperationRoutes } from '../src/routes/reading-operations.js';
import { signHs256, testConfig } from './helpers-core.js';

class FixedClock implements ServerClock {
  ms = Date.parse('2026-12-07T10:00:00.000Z');
  now(): Date {
    return new Date(this.ms);
  }
}

class SpyRepository extends FirestoreReadingOperationRepository {
  readonly creates: ReadingOperationRecord[] = [];
  override async createIfAbsent(
    ...args: Parameters<FirestoreReadingOperationRepository['createIfAbsent']>
  ): ReturnType<FirestoreReadingOperationRepository['createIfAbsent']> {
    this.creates.push(args[0]);
    return super.createIfAbsent(...args);
  }
}

const OWNER = 'owner-d223';
const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const SYNTHETIC_TABLE = Object.freeze({ version: 'synthetic-d223', energyCost: (k: string) => (k === 'coffee' ? 3 : null) });
// The REAL registered adapter classes, injected from the test side (src keeps them unrouted, D-208).
const REAL_ADAPTERS: NonNullable<CoffeeSpendAssemblyInputs['protectedAdapters']> = (firestore, ledger) => [
  new FortunePackAdapter(ledger), new ReadingCommerceAdapter(firestore), new DeepTarotPassAdapter(firestore),
];
const READY: CoffeeSpendAssemblyInputs = Object.freeze({
  costTable: SYNTHETIC_TABLE,
  spendCapMicros: 1_000_000,
  killSwitch: false,
  admissionCeilingMicros: 100_000,
  protectedAdapters: REAL_ADAPTERS,
});
const POLICY = () => provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });

describe('D-223 binding builder prerequisites (fail-closed)', () => {
  it.each([
    ['no cost table', { ...READY, costTable: null }],
    ['empty table version', { ...READY, costTable: { version: '', energyCost: () => 1 } }],
    ['no spend cap', { ...READY, spendCapMicros: null }],
    ['no K0 ceiling', { ...READY, admissionCeilingMicros: null }],
    ['zero K0 ceiling', { ...READY, admissionCeilingMicros: 0 }],
    ['fractional K0 ceiling', { ...READY, admissionCeilingMicros: 1.5 }],
    ['no protected-right adapter source', { ...READY, protectedAdapters: null }],
  ])('%s → no builder, no port, one value-free log event', (_label, inputs) => {
    expect(coffeeSpendAssemblyReady(inputs)).toBe(false);
    expect(createCoffeeSpendBindingBuilder(inputs)).toBeNull();
    const prerequisites = coffeeSpendPrerequisitesFor(inputs);
    expect(prerequisites.adaptersReady).toBe(false);
    expect(prerequisites.createBinding).toBeNull();
    const events: unknown[] = [];
    expect(resolveCoffeeSpendSettlementPort(prerequisites, (e) => events.push(e))).toBeUndefined();
    expect(events).toHaveLength(1);
    expect(JSON.stringify(events[0])).not.toContain('synthetic-d223');
  });

  it('production state (no cost table approved) → the three missing prerequisites, as before D-223', () => {
    const events: Array<{ missing: readonly string[] }> = [];
    const port = resolveCoffeeSpendSettlementPort(
      coffeeSpendPrerequisitesFor({
        costTable: null, spendCapMicros: 1_000_000, killSwitch: false, admissionCeilingMicros: 100_000, protectedAdapters: null,
      }),
      (e) => events.push(e),
    );
    expect(port).toBeUndefined();
    expect(events).toEqual([{ event: 'coffee_spend_port_not_bound', missing: ['cost_table_unapproved', 'adapters_unavailable', 'binding_builder_unavailable'] }]);
  });

  it('kill switch: the builder exists but the K0 admission refuses every create', () => {
    expect(coffeeSpendAssemblyReady({ ...READY, killSwitch: true })).toBe(true);
  });
});

describe('D-223 binding builder (all prerequisites, synthetic table, one client)', () => {
  it('builds the settlement binding from the real parts: gate, settle, held port, K0 release', () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock();
    const prerequisites = coffeeSpendPrerequisitesFor(READY);
    expect(prerequisites.adaptersReady).toBe(true);
    const port = resolveCoffeeSpendSettlementPort(prerequisites, () => {
      throw new Error('no log expected');
    });
    expect(port).toBeDefined();
    const binding = port!.createBinding(store, clock);
    expect(typeof binding.decisionForProcessing).toBe('function');
    expect(typeof binding.settle).toBe('function');
    expect(typeof binding.held?.decisionState).toBe('function');
    expect(typeof binding.held?.hold).toBe('function');
    expect(typeof binding.budgetAdmission?.release).toBe('function');
  });

  it('a client without transactions is refused (no durable store)', () => {
    const build = createCoffeeSpendBindingBuilder(READY)!;
    expect(() => build({} as never, new FixedClock())).toThrow('coffee_spend_binding:no_durable_store');
  });
});

describe('D-223 reserve port: mandatory K0 admission', () => {
  it('no K0 ceiling → no reserve port', () => {
    expect(createCoffeeSpendReservePort({ ...READY, admissionCeilingMicros: null }, new MemoryDocumentStore(), new FixedClock())).toBeNull();
  });

  it('the built reserve port always carries the admission (admit + release)', () => {
    const built = createCoffeeSpendReservePort(READY, new MemoryDocumentStore(), new FixedClock())!;
    expect(typeof built.reserve.budgetAdmission?.admit).toBe('function');
    expect(typeof built.reserve.budgetAdmission?.release).toBe('function');
    expect(typeof built.reserve.reserve).toBe('function');
  });

  it('refused admission (kill switch): create fails, operation failed, no spend decision, no K0 hold', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock();
    const built = createCoffeeSpendReservePort({ ...READY, killSwitch: true }, store, clock)!;
    const repository = new SpyRepository(store);
    const service = new ReadingOperationService(repository, clock, POLICY(), undefined, undefined, built.reserve);
    const error = await service.create({ ownerUserId: OWNER, readingType: 'coffee', sourceRequestId: 'd223-kill-0001' }).catch((e) => e);
    expect(error).toBeInstanceOf(ReadingOperationError);
    expect((error as ReadingOperationError).code).toBe('unavailable');
    expect(repository.creates).toHaveLength(1);
    const operationId = repository.creates[0].operationId;
    expect(repository.creates[0].spendRequired).toBe(true);
    expect((await repository.getById(operationId))?.status).toBe('failed');
    expect((await store.collection('spendDecisions').doc(decisionIdFor(OWNER, operationId)).get()).exists).toBe(false);
    expect((await store.collection('aiSpendHolds').doc(sha(coffeeBudgetAdmissionKey(operationId))).get()).exists).toBe(false);
  });

  it('admitted create without any spend source: credit_required, operation failed, no decision, K0 hold written then returned', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock();
    const built = createCoffeeSpendReservePort(READY, store, clock)!;
    const repository = new SpyRepository(store);
    const service = new ReadingOperationService(repository, clock, POLICY(), undefined, undefined, built.reserve);
    // Coffee V3 create (the only coffee create accepted with the flag on, K8).
    const error = await service.create({
      ownerUserId: OWNER, readingType: 'coffee', sourceRequestId: 'd223-none-0001',
      coffeeInputContract: 'trusted_intention_v1', coffeeIntention: 'genel bir bakış',
      coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(ReadingOperationError);
    expect((error as ReadingOperationError).code).toBe('credit_required');
    const operationId = repository.creates[0].operationId;
    expect((await repository.getById(operationId))?.status).toBe('failed');
    const decision = await store.collection('spendDecisions').doc(decisionIdFor(OWNER, operationId)).get();
    expect(decision.exists).toBe(false);
    const hold = await store.collection('aiSpendHolds').doc(sha(coffeeBudgetAdmissionKey(operationId))).get();
    expect(hold.exists).toBe(true);
  });
});

describe('D-223 flag off: a spendRequired operation never reaches the legacy payment', () => {
  it('failFinal without a binding ends it failed; legacy fortune settle / restore are never called', async () => {
    const store = new MemoryDocumentStore();
    const clock = new FixedClock();
    const repository = new SpyRepository(store);
    // Explicit synthetic reserve seam (no admission): only to create a spendRequired record.
    const seam = { reserve: async () => 'reserved' as const };
    const creator = new ReadingOperationService(repository, clock, POLICY(), undefined, undefined, seam);
    const record = await creator.create({ ownerUserId: OWNER, readingType: 'coffee', sourceRequestId: 'd223-flag-0001' });
    expect(record.spendRequired).toBe(true);
    const legacy = {
      settleOperation: vi.fn(async () => null),
      inspectByOperation: vi.fn(async () => null),
      restoreByOperation: vi.fn(async () => false),
      noteCompleted: vi.fn(async () => undefined),
    };
    const flow = new ReadingFlow(
      store, clock, new ReadingOperationService(repository, clock, POLICY()), null,
      { restoreByOperation: legacy.restoreByOperation, noteCompleted: legacy.noteCompleted } as never,
      { settleOperation: legacy.settleOperation, inspectByOperation: legacy.inspectByOperation, reconcileAfterMs: null } as never,
    );
    const failed = await flow.failFinal({ ownerUserId: OWNER, operationId: record.operationId });
    expect(failed.status).toBe('failed');
    expect(legacy.settleOperation).not.toHaveBeenCalled();
    expect(legacy.restoreByOperation).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------------------------ K8 / K10 routes
const SECRET = 'd223-test-secret';
const APP_CHECK = 'd223-app-check';

function routeConfig(flag: boolean): AppConfig {
  return testConfig({ AI_JWT_SECRET: SECRET, ...(flag ? { ORACLY_COFFEE_SPEND_ORCHESTRATOR: 'true' } : {}) });
}

async function routeApp(flag: boolean) {
  const store = new MemoryDocumentStore();
  const repository = new SpyRepository(store);
  const config = routeConfig(flag);
  const reviewCredits = { ensureCredit: vi.fn(async () => 'issued' as const) };
  const paidLedger = { mode: 'enforced' as const, enabled: true, reserveForCreate: vi.fn(), releaseReservation: vi.fn() };
  const app = Fastify({ logger: false });
  bindAiConsentToServer(app, { records: null, locked: false });
  const appCheck = new StaticAppCheckVerifier(APP_CHECK);
  await registerReadingOperationRoutes(app, config, { appCheck, repository, clock: new FixedClock(), policy: POLICY() });
  await registerPaidReadingOperationRoute(app, config, {
    appCheck, repository, clock: new FixedClock(), policy: POLICY(), reviewCredits, paidReadingLedger: paidLedger as never,
  });
  await app.ready();
  return { app, repository, reviewCredits, paidLedger, config };
}

function headers() {
  return {
    authorization: `Bearer ${signHs256(SECRET, { sub: OWNER })}`,
    'x-firebase-appcheck': APP_CHECK,
    'x-oracly-ai-consent': '1',
  };
}

describe('D-223 K8 / K10 409 before any write', () => {
  it('flag is on only through the explicit local env (production lock untouched)', async () => {
    expect(routeConfig(true).coffeeSpendOrchestratorEnabled).toBe(true);
    expect(routeConfig(false).coffeeSpendOrchestratorEnabled).toBe(false);
  });

  it('K8: flag on + non-V3 coffee on the standard create → 409 coffee_v3_required, no operation written', async () => {
    const { app, repository } = await routeApp(true);
    try {
      const res = await app.inject({
        method: 'POST', url: '/v1/reading-operations', headers: headers(),
        payload: { readingType: 'coffee', sourceRequestId: 'd223-k8-00001', language: 'tr' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(errorEnvelope(ErrorCode.coffeeV3Required));
      expect(repository.creates).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('K8 control: flag on + palm, and flag off + coffee, are not refused with 409', async () => {
    for (const [flag, readingType] of [[true, 'palm'], [false, 'coffee']] as const) {
      const { app, repository } = await routeApp(flag);
      try {
        const res = await app.inject({
          method: 'POST', url: '/v1/reading-operations', headers: headers(),
          payload: { readingType, sourceRequestId: `d223-k8c-${readingType}`, language: 'tr' },
        });
        expect(res.statusCode).not.toBe(409);
        expect(repository.creates).toHaveLength(1);
      } finally {
        await app.close();
      }
    }
  });

  it('K10: flag on + coffee on the paid route → 409 use_standard_create; no review credit, no reservation, no operation', async () => {
    const { app, repository, reviewCredits, paidLedger } = await routeApp(true);
    try {
      const res = await app.inject({
        method: 'POST', url: '/v1/reading-operations/paid', headers: headers(),
        payload: { readingType: 'coffee', sourceRequestId: 'd223-k10-0001', language: 'tr' },
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(errorEnvelope(ErrorCode.useStandardCreate));
      expect(reviewCredits.ensureCredit).not.toHaveBeenCalled();
      expect(paidLedger.reserveForCreate).not.toHaveBeenCalled();
      expect(repository.creates).toHaveLength(0);
    } finally {
      await app.close();
    }
  });

  it('K10 control: flag on + palm, and flag off + coffee, are not refused with 409', async () => {
    for (const [flag, readingType] of [[true, 'palm'], [false, 'coffee']] as const) {
      const { app } = await routeApp(flag);
      try {
        const res = await app.inject({
          method: 'POST', url: '/v1/reading-operations/paid', headers: headers(),
          payload: { readingType, sourceRequestId: `d223-k10c-${readingType}`, language: 'tr' },
        });
        expect(res.statusCode).not.toBe(409);
      } finally {
        await app.close();
      }
    }
  });
});
