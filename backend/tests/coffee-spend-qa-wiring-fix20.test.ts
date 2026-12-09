/**
 * PO FIX 20 — coffee spend wired for the Play QA service (LOCAL ONLY).
 *
 *  - config: the flag opens on the Play QA service bound to its QA database; production,
 *    other Cloud Run services and locked environments stay closed (COFFEE_SPEND_PRODUCTION_ENABLED);
 *  - production wiring: flag on without a reserve-capable port → not_wired; with one but no
 *    durable store → no_durable_store (fail-closed, never the legacy flow);
 *  - the REAL assembly with the production inputs of src/index.ts (approved pilot cost table,
 *    `oncePerAccountPilot`, weekly {coffee}, the production adapter factory): source order
 *    first free → weekly free → fortune credit → reading commerce → 20 energy → refused;
 *    a definitive failure returns the energy; a repeated create never spends twice.
 *
 * In-memory MemoryDocumentStore, no provider, no network. Not emulator, device or production evidence.
 */
import { describe, expect, it } from 'vitest';
import { COFFEE_SPEND_PRODUCTION_ENABLED, coffeeSpendOrchestratorEnabled, loadConfig } from '../src/config.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import { createCoffeeSpendProtectedAdapters } from '../src/energy/orchestrator/adapters/index.js';
import { decisionIdFor } from '../src/energy/orchestrator/spend-decision-model.js';
import type { ServerClock } from '../src/reading/clock.js';
import {
  APPROVED_PILOT_ENERGY_COST_TABLE,
  coffeeSpendPrerequisitesFor,
  resolveCoffeeSpendSettlementPort,
  type CoffeeSpendAssemblyInputs,
} from '../src/reading/coffee-spend-port-resolver.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT } from '../src/reading/operation-model.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationError, ReadingOperationService } from '../src/reading/operation-service.js';
import { createProductionReadingWiring } from '../src/reading/production-wiring.js';
import { PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE } from '../src/reading/reading-billing-qa.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { readingDocId } from '../src/reading/reading-entitlement-ids.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';

class FixedClock implements ServerClock {
  ms = Date.parse('2026-12-09T10:00:00.000Z');
  now(): Date {
    return new Date(this.ms);
  }
}

const OWNER = 'sub:fix20-qa-owner';
const QA_INPUTS: CoffeeSpendAssemblyInputs = Object.freeze({
  costTable: APPROVED_PILOT_ENERGY_COST_TABLE,
  firstFreePolicy: 'oncePerAccountPilot',
  weeklyFreeKinds: new Set(['coffee']),
  spendCapMicros: 1_000_000,
  killSwitch: false,
  admissionCeilingMicros: 100_000,
  protectedAdapters: createCoffeeSpendProtectedAdapters,
});
const REVIEW = {
  createReviewAccess: (): never => { throw new Error('test_review_port:not_expected'); },
  createPremiumGuard: (): never => { throw new Error('test_review_port:not_expected'); },
};

function qaEnv(service: string, databaseId: string): NodeJS.ProcessEnv {
  return {
    OPENAI_API_KEY: '', OPENAI_VISION: 'false', APP_ENV: 'production', K_SERVICE: service,
    FIRESTORE_DATABASE_ID: databaseId, ORACLY_COFFEE_SPEND_ORCHESTRATOR: 'true',
  } as NodeJS.ProcessEnv;
}

function seedEnergy(store: MemoryDocumentStore, units: number): void {
  const sourceRef = 'synthetic\0fix20-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  store.docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey: OWNER, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null, pendingRevocation: false,
  });
  store.docs.set(`energyBalances/${balanceId(OWNER)}`, {
    schemaVersion: 1, identityKey: OWNER, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

function seedCommerce(store: MemoryDocumentStore, units: number): void {
  const rid = readingDocId(OWNER);
  store.docs.set(`readingEntitlementBalances/${rid}`, { coffee: units, palm: 0, coffeePurchases: 1, palmPurchases: 0 });
  store.docs.set(`readingEntitlementLots/${rid}`, {
    items: [{ purchaseId: 'synthetic-fix20-purchase', feature: 'coffee', remaining: units, units, refunded: false }],
  });
}

async function qaWorld(seed: { energy?: number; commerce?: number; credits?: 1 | 3 } = {}) {
  const store = new MemoryDocumentStore();
  const clock = new FixedClock();
  if (seed.energy) seedEnergy(store, seed.energy);
  if (seed.commerce) seedCommerce(store, seed.commerce);
  if (seed.credits) {
    await new FirestoreReadingCreditLedger(store, clock).grant({ ownerUserId: OWNER, units: seed.credits, grantKey: 'fix20-g1' });
  }
  const port = resolveCoffeeSpendSettlementPort(coffeeSpendPrerequisitesFor(QA_INPUTS), () => {
    throw new Error('no log expected');
  });
  const built = port!.createReserve!(store, clock)!;
  const repository = new FirestoreReadingOperationRepository(store);
  const policy = provisionalWaitPolicy({ coffee: 60_000, palm: 60_000, soulmate: 60_000 });
  const operations = new ReadingOperationService(repository, clock, policy, undefined, undefined, built.reserve);
  const flow = new ReadingFlow(store, clock, operations, null, null, null);
  flow.setCoffeeSpendBinding(built.binding);
  const create = (sourceRequestId: string) => operations.create({
    ownerUserId: OWNER, readingType: 'coffee', sourceRequestId,
    coffeeInputContract: 'trusted_intention_v1', coffeeIntention: 'genel bir bakış',
    coffeeCaptureContract: COFFEE_V3_CAPTURE_CONTRACT,
  });
  const decision = (operationId: string) => store.docs.get(`spendDecisions/${decisionIdFor(OWNER, operationId)}`);
  const energy = () => store.docs.get(`energyBalances/${balanceId(OWNER)}`) as { available: number; reserved: number };
  return { store, clock, flow, create, decision, energy };
}

describe('PO FIX 20 config: Play QA only', () => {
  it('the Play QA service on its QA database opens the flag; production and other services stay locked', () => {
    expect(COFFEE_SPEND_PRODUCTION_ENABLED).toBe(false);
    expect(loadConfig(qaEnv(PLAY_QA_SERVICE, PLAY_QA_DATABASE_ID)).coffeeSpendOrchestratorEnabled).toBe(true);
    expect(loadConfig(qaEnv('oracly-api', '(default)')).coffeeSpendOrchestratorEnabled).toBe(false);
    expect(loadConfig(qaEnv('oracly-api', PLAY_QA_DATABASE_ID)).coffeeSpendOrchestratorEnabled).toBe(false);
    expect(() => loadConfig(qaEnv(PLAY_QA_SERVICE, '(default)'))).toThrow('firestore_database:qa_mismatch');
    expect(loadConfig({ ...qaEnv(PLAY_QA_SERVICE, PLAY_QA_DATABASE_ID), ORACLY_COFFEE_SPEND_ORCHESTRATOR: '1' })
      .coffeeSpendOrchestratorEnabled).toBe(false);
    expect(coffeeSpendOrchestratorEnabled({ raw: 'true', locked: true, cloudRun: true, playQa: false })).toBe(false);
    expect(coffeeSpendOrchestratorEnabled({ raw: 'true', locked: true, cloudRun: true, playQa: true })).toBe(true);
  });
});

describe('PO FIX 20 production wiring with the flag on (fail-closed)', () => {
  it('no reserve-capable port → not_wired; a reserve-capable port without a durable store → no_durable_store', () => {
    const config = { ...loadConfig({}), coffeeSpendOrchestratorEnabled: true };
    const port = resolveCoffeeSpendSettlementPort(coffeeSpendPrerequisitesFor(QA_INPUTS), () => undefined)!;
    expect(typeof port.createReserve).toBe('function');
    expect(() => createProductionReadingWiring(config, REVIEW)).toThrow('coffee_spend_orchestrator:not_wired');
    expect(() => createProductionReadingWiring(config, REVIEW, { createBinding: port.createBinding }))
      .toThrow('coffee_spend_orchestrator:not_wired');
    expect(() => createProductionReadingWiring(config, REVIEW, port)).toThrow('coffee_spend_binding:no_durable_store');
  });

  it('the production state (no adapter source) still yields no port at all', () => {
    const events: unknown[] = [];
    expect(resolveCoffeeSpendSettlementPort(coffeeSpendPrerequisitesFor({ ...QA_INPUTS, protectedAdapters: null }), (e) => events.push(e)))
      .toBeUndefined();
    expect(events).toHaveLength(1);
  });
});

describe('PO FIX 20 real assembly (production inputs, in-memory store)', () => {
  it('order: first free → weekly free → fortune credit → reading commerce → 20 energy → credit_required', async () => {
    const w = await qaWorld({ credits: 1, commerce: 1, energy: 20 });
    const sources: Array<string | null> = [];
    for (let i = 1; i <= 5; i += 1) {
      const record = await w.create(`fix20-order-000${i}`);
      const d = w.decision(record.operationId) as { kind: string; adapterId: string | null };
      sources.push(d.adapterId ?? d.kind);
    }
    expect(sources).toEqual(['first_free', 'weekly_free', 'fortune_pack', 'reading_commerce', 'energy']);
    expect(w.energy()).toMatchObject({ available: 0, reserved: 20 });
    const refused = await w.create('fix20-order-0006').catch((e) => e);
    expect(refused).toBeInstanceOf(ReadingOperationError);
    expect((refused as ReadingOperationError).code).toBe('credit_required');
  });

  it('a repeated create (same request) reserves once; a definitive failure returns the 20 energy', async () => {
    const w = await qaWorld({ energy: 20 });
    await w.create('fix20-free-00001');
    await w.create('fix20-free-00002');
    const first = await w.create('fix20-energy-001');
    const again = await w.create('fix20-energy-001');
    expect(again.operationId).toBe(first.operationId);
    expect(w.energy()).toMatchObject({ available: 0, reserved: 20 });
    const failed = await w.flow.failFinal({ ownerUserId: OWNER, operationId: first.operationId });
    expect(failed.status).toBe('failed');
    expect(w.energy()).toMatchObject({ available: 20, reserved: 0 });
    expect((w.decision(first.operationId) as { state: string }).state).toBe('released');
  });
});
