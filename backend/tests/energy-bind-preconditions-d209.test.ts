/**
 * D-209 — energy binding preconditions A–D + reading kind (§6). LOCAL ONLY.
 *
 *  A  ledger target derived from the WP2 gate-registered Firestore target
 *     (fresh module graphs, real startup path, no SDK client built);
 *  B  runtime test boundary of the synthetic factory, the synthetic adapter,
 *     adapter minting and the production adapter allow-list;
 *  C  TTL: a vanished operation parks the decision held_unknown (no refund,
 *     no consumption); synthetic reconciliation evidence settles it;
 *  D  release refused while the provider call is in flight; MOCK races.
 *  §6 retired four-view contract: behaviour unchanged (open PO record).
 *
 * Every amount is SYNTHETIC (3 / 13). MemoryDocumentStore serializes
 * transactions; RacingStore is a MOCK of the Firestore optimistic model. The
 * "production context" is simulated by stubbing the process environment — it
 * is NOT evidence of a Cloud Run deployment, a real Firestore or production.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FirestoreLike, FirestoreTransactionLike } from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { COFFEE_V3_CAPTURE_CONTRACT, type ReadingOperationRecord } from '../src/reading/operation-model.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { balanceId, ENERGY_CONSUMPTION_PRIORITY, lotIdFor, reservationIdFor, sourceRefHashFor } from '../src/energy/energy-ledger-model.js';
import {
  createSpendOrchestrator,
  createSyntheticSpendOrchestrator,
  type HeldEvidenceSource,
} from '../src/energy/orchestrator/spend-orchestrator.js';
import {
  decisionIdFor,
  firstFreeIdFor,
  SpendError,
  spendEventIdFor,
  spendTestContextActive,
} from '../src/energy/orchestrator/spend-decision-model.js';
import {
  issueAdapterHold,
  issueAdapterSettle,
  SyntheticProtectedRightAdapter,
  type ProtectedRightAdapter,
} from '../src/energy/orchestrator/protected-right-adapter.js';
import { energyLedgerTarget } from '../src/energy/verifiers/energy-ledger-target.js';
import {
  APPROVED_EMULATOR_PROJECTS,
  LIVE_PROJECT_ID,
  PLAY_QA_DATABASE_ID,
  PLAY_QA_SERVICE,
  PRODUCTION_SERVICE,
} from '../src/firestore-target-policy.js';

const A = 'sub:d209-owner-a';
const WED = Date.parse('2026-12-09T09:00:00Z');

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

type Docs = Map<string, Record<string, unknown>>;
type AnyStore = FirestoreLike & { docs?: Docs; data?: Docs };
const docsOf = (s: AnyStore) => (s.docs ?? s.data)!;
const snapshot = (s: AnyStore) => JSON.stringify([...docsOf(s).entries()].sort());

const op = (label: string) => createHash('sha256').update(`d209-op\0${label}`).digest('hex').slice(0, 32);
const opPath = (label: string) => `readingOperations/${op(label)}`;
const body = (label: string) => ({ operationId: op(label) });
const at = (identityKey: string, label: string) => ({ identityKey, operationId: op(label) });
const decisionPath = (label: string) => `spendDecisions/${decisionIdFor(A, op(label))}`;

function seedOp(store: AnyStore, owner: string, label: string, opts: { status?: string; capture?: string | null } = {}) {
  const operationId = op(label);
  // D-210 §6: a coffee fixture is a Coffee V3 three-view operation unless stated otherwise.
  const capture = opts.capture === undefined ? COFFEE_V3_CAPTURE_CONTRACT : opts.capture;
  docsOf(store).set(`readingOperations/${operationId}`, {
    schemaVersion: 1, operationId, ownerUserId: owner, readingType: 'coffee', language: 'tr',
    status: opts.status ?? 'waiting', createdAtMs: 1_000, readyAtMs: 1_000, updatedAtMs: 1_000,
    sourceRequestId: `synthetic-src-${label}`, resultId: null, failureCode: null, acceleratedAtMs: null,
    gemDebitId: null, executionStartedAtMs: null, executionMode: 'durable', coffeeIntention: null,
    coffeeInputContract: null, ...(capture ? { coffeeCaptureContract: capture } : {}),
  });
}

/** D-210 §6: SYNTHETIC kind evidence (test runner context only): Coffee V3 three-view only. */
const coffeeV3Evidence = (r: Readonly<ReadingOperationRecord>) =>
  r.readingType === 'coffee' && r.coffeeCaptureContract === COFFEE_V3_CAPTURE_CONTRACT;

function setStatus(store: AnyStore, label: string, status: 'waiting' | 'processing' | 'ready' | 'failed') {
  const docs = docsOf(store);
  docs.set(opPath(label), {
    ...docs.get(opPath(label))!, status,
    resultId: status === 'ready' ? `synthetic-result-${label}` : null,
    failureCode: status === 'failed' ? 'unavailable' : null,
  });
}

function seedEnergy(store: AnyStore, identityKey: string, units: number) {
  const sourceRef = 'synthetic\0d209-lot';
  const lotId = lotIdFor('purchase', sourceRef);
  const docs = docsOf(store);
  docs.set(`energyLots/${lotId}`, {
    schemaVersion: 2, lotId, identityKey, ownerRemoved: false, source: 'purchase',
    sourceRefHash: sourceRefHashFor('purchase', sourceRef), amount: units, remaining: units, reserved: 0,
    committed: 0, revoked: 0, forfeited: 0, createdAtMs: 1_000, updatedAtMs: 1_000, expiresAtMs: null,
    pendingRevocation: false,
  });
  docs.set(`energyBalances/${balanceId(identityKey)}`, {
    schemaVersion: 1, identityKey, available: units, reserved: 0,
    openLots: [{ lotId, source: 'purchase', priority: ENERGY_CONSUMPTION_PRIORITY.purchase, createdAtMs: 1_000 }],
    version: 1, createdAtMs: 1_000, updatedAtMs: 1_000,
  });
}

const clock = () => ({ now: () => new Date(WED) });
const costTable = { version: 'synthetic-d209', energyCost: (k: string) => (k === 'coffee' ? 3 : null) };

/** SYNTHETIC evidence collection read inside the settlement transaction (test stand-in). */
const EVIDENCE = 'syntheticHeldEvidence';
let evidenceStore: AnyStore | null = null;
const evidenceSource: HeldEvidenceSource = async (tx, subject) => {
  const snap = await tx.get(evidenceStore!.collection(EVIDENCE).doc(subject.decisionId));
  return snap.exists ? (snap.data() as never) : null;
};

function setup(opts: { store?: AnyStore; pilot?: boolean; evidence?: boolean } = {}) {
  const store = opts.store ?? (new MemoryDocumentStore() as AnyStore);
  evidenceStore = store;
  const c = clock();
  const orchestrator = createSyntheticSpendOrchestrator(store, c, {
    energyLedger: new FirestoreEnergyLedger(store, c),
    costTable,
    weeklyFreeKinds: new Set(),
    adapters: [],
    protectedOrder: {},
    firstFreePolicy: opts.pilot ? 'oncePerAccountPilot' : undefined,
    ...(opts.evidence ? { heldEvidenceSource: evidenceSource } : {}),
    operationKindEvidence: coffeeV3Evidence,
  });
  return { store, orchestrator };
}

async function code(p: Promise<unknown> | (() => unknown)): Promise<string> {
  try {
    await (typeof p === 'function' ? p() : p);
    return 'ok';
  } catch (e) {
    if (e instanceof SpendError) return e.code;
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

function syncCode(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    const c = (e as { code?: unknown }).code;
    return typeof c === 'string' ? c : `other:${e instanceof Error ? e.message : String(e)}`;
  }
}

/** Simulated production / Play QA process contexts (env stubs only). */
const PRODUCTION_STUBS: Array<Array<[string, string | undefined]>> = [
  [['K_SERVICE', PRODUCTION_SERVICE]],
  [['K_SERVICE', PLAY_QA_SERVICE]],
  [['APP_ENV', 'production']],
  [['APP_ENV', 'prod']],
  [['APP_ENV', ' Staging ']],
  [['VITEST', 'false']],
  [['VITEST', '']],
  [['APP_ENV', undefined], ['NODE_ENV', 'production']],
];
function stub(pairs: Array<[string, string | undefined]>) {
  for (const [k, v] of pairs) vi.stubEnv(k, v as string);
}

// ============================================================ A — ledger target

const GATE_KEYS = [
  'APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN',
] as const;
type GateEnv = Partial<Record<(typeof GATE_KEYS)[number], string>>;
const PROD_ENV: GateEnv = { K_SERVICE: PRODUCTION_SERVICE, APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: LIVE_PROJECT_ID };
const QA_ENV: GateEnv = { ...PROD_ENV, K_SERVICE: PLAY_QA_SERVICE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID };
const EMU_PROJECT = APPROVED_EMULATOR_PROJECTS[0];
const EMU_ENV: GateEnv = {
  APP_ENV: 'development', NODE_ENV: 'test', FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080',
  FIREBASE_PROJECT_ID: EMU_PROJECT, FIRESTORE_DATABASE_ID: '(default)',
};
const PROD_CFG = () => Object.freeze({
  firebaseProjectId: LIVE_PROJECT_ID, firestoreDatabaseId: '(default)', playQaService: false, appEnv: 'production',
  entitlementDurableRequired: true,
});
const QA_CFG = () => Object.freeze({ ...PROD_CFG(), firestoreDatabaseId: PLAY_QA_DATABASE_ID, playQaService: true });
const EMU_CFG = () => Object.freeze({
  firebaseProjectId: EMU_PROJECT, firestoreDatabaseId: '(default)', playQaService: false, appEnv: 'development',
  entitlementDurableRequired: true,
});

/** Fresh module graph; the real startup path (process.env snapshots) unless `fakeSnapshots`. */
async function graph(env: GateEnv | null, config: object | null, opts: { fakeSnapshots?: boolean } = {}) {
  vi.resetModules();
  const gate = await import('../src/firestore-target-startup-gate.js');
  if (env && config) {
    for (const key of GATE_KEYS) vi.stubEnv(key, env[key] as string);
    const read = () => (opts.fakeSnapshots ? gate.readFirestoreEnvSnapshot({ ...process.env }) : gate.readFirestoreEnvSnapshot(process.env));
    gate.assertFirestoreStartupTarget({ snapshot: read(), config: config as never, recheck: read() });
    vi.unstubAllEnvs();
  }
  const target = await import('../src/energy/verifiers/energy-ledger-target.js');
  const factory = await import('../src/energy/verifiers/production-energy-verifiers.js');
  return { gate, target, factory };
}

describe('D-209 A — ledger target from the verified (gate-registered) Firestore target', () => {
  it('no registration: any config / hand-built object / null → unverified_target (incl. QA-looking claims)', async () => {
    for (const forged of [
      { playQaService: true, firestoreDatabaseId: PLAY_QA_DATABASE_ID },
      QA_CFG(),
      PROD_CFG(),
      Object.freeze({ context: 'qa', projectId: LIVE_PROJECT_ID, databaseId: PLAY_QA_DATABASE_ID, emulatorHost: null }),
      null,
      undefined,
    ]) {
      expect(syncCode(() => energyLedgerTarget(forged)), JSON.stringify(forged)).toBe('unverified_target');
    }
    const g = await graph(null, null);
    expect(syncCode(() => g.target.energyLedgerTarget(QA_CFG()))).toBe('unverified_target');
    expect(syncCode(() => g.factory.createProductionEnergyVerifiers(QA_CFG() as never))).toBe('unverified_target');
    const err = (() => { try { g.target.energyLedgerTarget(null); } catch (e) { return e as Error; } return null; })()!;
    expect(err.message).toBe('energy_ledger_target:unverified_target');
    expect((err as { cause?: unknown }).cause).toBeUndefined();
  });

  it('production registration → production; a copy / spread / Proxy / QA claim of the config → unverified_target', async () => {
    const cfg = PROD_CFG();
    const g = await graph(PROD_ENV, cfg);
    expect(g.gate.acceptedFirestoreConfig()).toBe(cfg);
    expect(g.target.energyLedgerTarget(cfg)).toBe('production');
    for (const forged of [{ ...cfg }, Object.freeze({ ...cfg }), new Proxy(cfg, {}), Object.create(cfg),
      Object.freeze({ ...cfg, playQaService: true, firestoreDatabaseId: PLAY_QA_DATABASE_ID })]) {
      expect(syncCode(() => g.target.energyLedgerTarget(forged))).toBe('unverified_target');
      expect(syncCode(() => g.factory.createProductionEnergyVerifiers(forged as never))).toBe('unverified_target');
    }
  });

  it('QA registration → qa; the same QA claim as a copy (or without the gate, above) → refused', async () => {
    const cfg = QA_CFG();
    const g = await graph(QA_ENV, cfg);
    expect(g.target.energyLedgerTarget(cfg)).toBe('qa');
    expect(syncCode(() => g.target.energyLedgerTarget({ ...cfg }))).toBe('unverified_target');
    expect(syncCode(() => g.factory.createProductionEnergyVerifiers({ ...cfg } as never))).toBe('unverified_target');
  });

  it('QA registration: the factory accepts only THE registered object (ledgerTarget qa)', async () => {
    const cfg = Object.freeze({
      ...QA_CFG(), playPackageName: null, googlePlayCredentials: null, googlePlayUseAdc: false, appleBundleId: null,
      appleAppAppleId: null, appleRootCertificates: [], applePreferEnvironment: 'Production',
    });
    const g = await graph(QA_ENV, cfg);
    expect(g.factory.createProductionEnergyVerifiers(cfg as never).ledgerTarget).toBe('qa');
    expect(syncCode(() => g.factory.createProductionEnergyVerifiers({ ...cfg } as never))).toBe('unverified_target');
  });

  it('local emulator registration → production rules (never the QA ledger)', async () => {
    const cfg = EMU_CFG();
    const g = await graph(EMU_ENV, cfg);
    expect(g.gate.acceptedFirestoreTarget()?.context).toBe('local_development');
    expect(g.target.energyLedgerTarget(cfg)).toBe('production');
  });

  it('caller-built snapshots or an unfrozen config never register → unverified_target', async () => {
    const fake = await graph(PROD_ENV, PROD_CFG(), { fakeSnapshots: true });
    expect(fake.gate.acceptedFirestoreTarget()).toBeNull();
    expect(syncCode(() => fake.target.energyLedgerTarget(fake.gate.acceptedFirestoreConfig()))).toBe('unverified_target');
    const unfrozen = { ...PROD_CFG() };
    const g = await graph(PROD_ENV, unfrozen);
    expect(g.gate.acceptedFirestoreTarget()).toBeNull();
    expect(syncCode(() => g.target.energyLedgerTarget(unfrozen))).toBe('unverified_target');
  });

  it('static: the ledger target reads no config field as its source and never builds a client; WP2 / WP3 untouched', () => {
    const src = readFileSync(new URL('../src/energy/verifiers/energy-ledger-target.ts', import.meta.url), 'utf8');
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    expect(code).toMatch(/config !== registeredConfig/);
    expect(code).toMatch(/isGateIssuedFirestoreTarget\(target\)/);
    expect(code).not.toMatch(/durableFirestoreFor|firestoreClientFor|new\s+Firestore|process\.env/);
    expect(code).not.toMatch(/config\.(playQaService|firestoreDatabaseId)/);
  });
});

// ============================================================ B — runtime test boundary

describe('D-209 B — synthetic factory / synthetic adapter / minting refused at RUN TIME outside the test context', () => {
  it('drift guard: spendTestContextActive is the same rule as energy-source energyTestContextActive', () => {
    const energy = readFileSync(new URL('../src/energy/energy-source.ts', import.meta.url), 'utf8');
    const model = readFileSync(new URL('../src/energy/orchestrator/spend-decision-model.ts', import.meta.url), 'utf8');
    const bodyOf = (text: string, name: string) => {
      const start = text.indexOf(`function ${name}(): boolean {`);
      expect(start, name).toBeGreaterThan(-1);
      return text.slice(start, text.indexOf('\n}', start)).split('\n').slice(1).map((l) => l.trim()).join('\n');
    };
    expect(bodyOf(model, 'spendTestContextActive')).toBe(bodyOf(energy, 'energyTestContextActive'));
    const names = (text: string) => /LOCKED_APP_ENV_NAMES[^=]*= new Set\((\[[^\]]*\])\)/.exec(text)?.[1];
    expect(names(model)).toBeDefined();
    expect(names(model)).toBe(names(energy));
  });

  it('each simulated production condition → test_factory_not_allowed (factory, synthetic adapter, issuer-less mint)', async () => {
    const store = new MemoryDocumentStore() as AnyStore;
    const c = clock();
    const deps = {
      energyLedger: new FirestoreEnergyLedger(store, c), costTable, weeklyFreeKinds: new Set<string>(), adapters: [],
      protectedOrder: {},
    };
    expect(spendTestContextActive()).toBe(true);
    for (const pairs of PRODUCTION_STUBS) {
      stub(pairs);
      const label = JSON.stringify(pairs);
      expect(spendTestContextActive(), label).toBe(false);
      expect(syncCode(() => createSyntheticSpendOrchestrator(store, c, deps)), label).toBe('test_factory_not_allowed');
      expect(syncCode(() => new SyntheticProtectedRightAdapter('fortune_pack', store, 'syntheticFortune', new Set(['coffee']))), label)
        .toBe('test_factory_not_allowed');
      expect(syncCode(() => issueAdapterHold('d209-hold', () => {})), label).toBe('test_factory_not_allowed');
      expect(syncCode(() => issueAdapterSettle(() => {})), label).toBe('test_factory_not_allowed');
      // a plain object / stand-in naming itself as issuer is not a registered adapter
      const standIn = { adapterId: 'reading_commerce' } as unknown as ProtectedRightAdapter;
      expect(syncCode(() => issueAdapterHold('d209-hold', () => {}, standIn)), label).toBe('test_factory_not_allowed');
      expect(syncCode(() => issueAdapterHold.call(standIn, 'd209-hold', () => {})), label).toBe('test_factory_not_allowed');
      vi.unstubAllEnvs();
    }
    // control: inside the test runner context all of them still work (backward compatible)
    expect(syncCode(() => createSyntheticSpendOrchestrator(store, c, deps))).toBe('ok');
    expect(syncCode(() => issueAdapterHold('d209-hold', () => {}))).toBe('ok');
    expect(store.docs.size).toBe(0);
  });

  it('production factory: stand-in / disguised adapters refused in a production context; registered real classes accepted', async () => {
    vi.resetModules();
    const pra = await import('../src/energy/orchestrator/protected-right-adapter.js');
    const orch = await import('../src/energy/orchestrator/spend-orchestrator.js');
    const ledgerModule = await import('../src/energy/energy-ledger.js');
    const model = await import('../src/energy/orchestrator/spend-decision-model.js');
    const store = new MemoryDocumentStore() as AnyStore;
    const c = clock();
    const writes: string[] = [];
    const makeClass = () => class RealStubAdapter implements ProtectedRightAdapter {
      constructor(readonly adapterId: 'fortune_pack' | 'reading_commerce' | 'deep_tarot_pass') {}
      supports(kind: string) { return kind === 'coffee' && this.adapterId === 'fortune_pack'; }
      async prepareReserve(_tx: FirestoreTransactionLike, input: { decisionId: string }) {
        return pra.issueAdapterHold(`d209-real-hold-${input.decisionId}`, () => { writes.push('hold'); }, this);
      }
      async prepareSettle() {
        return pra.issueAdapterSettle(() => { writes.push('settle'); }, this);
      }
      async getHolding() { return 1; }
    };
    const Fortune = makeClass();
    const Commerce = makeClass();
    const Deep = makeClass();
    const deps = (adapters: ProtectedRightAdapter[]) => ({
      energyLedger: new ledgerModule.FirestoreEnergyLedger(store, c), costTable, weeklyFreeKinds: new Set<string>(), adapters,
    });
    const standIns = (['fortune_pack', 'reading_commerce', 'deep_tarot_pass'] as const).map((id) => Object.freeze({
      adapterId: id, supports: () => false, prepareReserve: async () => null,
      prepareSettle: async () => { throw new Error('x'); }, getHolding: async () => 0,
    })) as ProtectedRightAdapter[];
    const errCode = (fn: () => unknown) => syncCode(fn);
    // test context: stand-ins tolerated (backward compatible); production context: refused
    expect(errCode(() => orch.createSpendOrchestrator(store, c, deps(standIns)))).toBe('ok');
    stub([['K_SERVICE', PRODUCTION_SERVICE]]);
    expect(model.spendTestContextActive()).toBe(false);
    expect(errCode(() => orch.createSpendOrchestrator(store, c, deps(standIns)))).toBe('adapters_not_configured');
    const unregistered = [new Fortune('fortune_pack'), new Commerce('reading_commerce'), new Deep('deep_tarot_pass')];
    expect(errCode(() => orch.createSpendOrchestrator(store, c, deps(unregistered)))).toBe('adapters_not_configured');
    // registration (module top level of each real adapter class in ./adapters/)
    pra.registerAdapterClass('fortune_pack', Fortune);
    pra.registerAdapterClass('reading_commerce', Commerce);
    pra.registerAdapterClass('deep_tarot_pass', Deep);
    pra.registerAdapterClass('fortune_pack', Fortune); // idempotent
    expect(errCode(() => pra.registerAdapterClass('fortune_pack', Commerce))).toBe('adapters_not_configured');
    expect(errCode(() => pra.registerAdapterClass('reading_commerce', Fortune))).toBe('adapters_not_configured');
    expect(errCode(() => pra.registerAdapterClass('fortune_pack', pra.SyntheticProtectedRightAdapter as never))).toBe('adapters_not_configured');
    expect(errCode(() => pra.registerAdapterClass('bogus' as never, Fortune))).toBe('adapters_not_configured');
    const fortune = new Fortune('fortune_pack');
    const real = [fortune, new Commerce('reading_commerce'), new Deep('deep_tarot_pass')];
    // disguised: subclass instance, Object.create(instance), wrong adapterId for the class
    class SubFortune extends Fortune {}
    for (const bad of [new SubFortune('fortune_pack'), Object.create(fortune), new Commerce('fortune_pack')]) {
      expect(errCode(() => orch.createSpendOrchestrator(store, c, deps([bad, real[1], real[2]])))).toBe('adapters_not_configured');
    }
    expect(errCode(() => orch.createSpendOrchestrator(store, c, { ...deps(real), heldEvidenceSource: evidenceSource } as never)))
      .toBe('not_configured');
    const port = orch.createSpendOrchestrator(store, c, deps(real));
    // D-210 §6 / D-211: a production context has only the LIS-owned production proof
    // (coffeeReadingKindProof) → retired four-view / legacy coffee stay unsupported_kind,
    // and a synthetic evidence is refused there. (The V3 acceptance in a production
    // context is covered by coffee-spend-integration-d211.)
    seedOp(store, A, 'real');
    seedOp(store, A, 'prod-retired', { capture: 'four_view_v3' });
    seedOp(store, A, 'prod-legacy', { capture: null });
    const beforeProd = snapshot(store);
    for (const label of ['prod-retired', 'prod-legacy']) {
      expect(await code(port.reserve({ identityKey: A }, body(label))), label).toBe('unsupported_kind');
    }
    expect(snapshot(store)).toBe(beforeProd);
    expect(errCode(() => orch.createSpendOrchestrator(store, c, { ...deps(real), operationKindEvidence: coffeeV3Evidence })))
      .toBe('not_configured');
    // registered issuer mints in a production context; the hold is bound to that instance
    const direct = await store.runTransaction((tx) => fortune.prepareReserve(tx, { decisionId: 'd210-direct' }));
    expect(pra.isIssuedProtectedHold(direct, fortune)).toBe(true);
    expect(pra.isIssuedProtectedHold(direct, real[1])).toBe(false);
    expect(writes).toEqual([]);
    // orchestrator flow with the synthetic evidence: test runner context only
    vi.unstubAllEnvs();
    const testPort = orch.createSpendOrchestrator(store, c, { ...deps(real), operationKindEvidence: coffeeV3Evidence });
    const r = await testPort.reserve({ identityKey: A }, body('real'));
    expect(r).toMatchObject({ kind: 'protected', state: 'reserved' });
    // D-210 F4: a fortune_pack decision is never committed by the user port; release goes to the adapter.
    setStatus(store, 'real', 'ready');
    expect(await code(testPort.commit(at(A, 'real')))).toBe('settled_by_reading_flow');
    setStatus(store, 'real', 'failed');
    expect(await testPort.release(at(A, 'real'))).toMatchObject({ state: 'released' });
    expect(writes).toEqual(['hold', 'settle']);
    // a hold minted by registered instance X but returned by registered instance Y → invalid_source
    const other = new Fortune('fortune_pack');
    const thief = Object.assign(new Fortune('fortune_pack'), {
      prepareReserve: async () => pra.issueAdapterHold('d209-stolen', () => {}, other),
    });
    const port2 = orch.createSpendOrchestrator(store, c, { ...deps([thief, real[1], real[2]]), operationKindEvidence: coffeeV3Evidence });
    seedOp(store, A, 'stolen');
    const before = snapshot(store);
    expect(await code(port2.reserve({ identityKey: A }, body('stolen')))).toBe('invalid_source');
    expect(snapshot(store)).toBe(before);
    stub([['K_SERVICE', PRODUCTION_SERVICE]]);
    // the issuer-less (legacy) mint is refused here; an Object.create(instance) issuer too
    expect(errCode(() => pra.issueAdapterHold('x', () => {}))).toBe('test_factory_not_allowed');
    expect(errCode(() => pra.issueAdapterHold('x', () => {}, Object.create(fortune)))).toBe('test_factory_not_allowed');
    expect(errCode(() => pra.issueAdapterHold.call(fortune, 'x', () => {}))).toBe('ok');
  });

  it('static: registerAdapterClass is called only from ./adapters/ (definition in protected-right-adapter.ts)', () => {
    const SRC = fileURLToPath(new URL('../src/', import.meta.url));
    const files: Array<{ rel: string; code: string }> = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts')) {
          const code = readFileSync(full, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
          files.push({ rel: relative(SRC, full).split(sep).join('/'), code });
        }
      }
    };
    walk(SRC);
    const users = files.filter((f) => /\bregisterAdapterClass\b/.test(f.code)).map((f) => f.rel);
    for (const rel of users) {
      expect(rel === 'energy/orchestrator/protected-right-adapter.ts' || rel.startsWith('energy/orchestrator/adapters/'), rel).toBe(true);
    }
    expect(users).toContain('energy/orchestrator/protected-right-adapter.ts');
    // spendTestContextActive is used only inside the orchestrator (no other module may widen the boundary)
    for (const rel of files.filter((f) => /\bspendTestContextActive\b/.test(f.code)).map((f) => f.rel)) {
      expect(rel.startsWith('energy/orchestrator/'), rel).toBe(true);
    }
  });
});

// ============================================================ C — TTL / reservation lifecycle

describe('D-209 C — vanished operation: held_unknown, no refund, reconciliation by evidence only', () => {
  it('TTL-deleted operation: commit / release → operation_gone, decision held_unknown, energy stays reserved', async () => {
    const { store, orchestrator } = setup();
    seedEnergy(store, A, 13);
    seedOp(store, A, 'gone');
    await orchestrator.reserve({ identityKey: A }, body('gone'));
    docsOf(store).delete(opPath('gone'));
    expect(await code(orchestrator.release(at(A, 'gone')))).toBe('operation_gone');
    const decision = docsOf(store).get(decisionPath('gone'))!;
    expect(decision).toMatchObject({ state: 'held_unknown', heldAtMs: WED, settledAtMs: null });
    expect(docsOf(store).has(`spendEvents/${spendEventIdFor(decision.decisionId as string, 'hold')}`)).toBe(true);
    // no refund, no consumption
    expect(docsOf(store).get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 10, reserved: 3 });
    expect(docsOf(store).get(`energyReservations/${reservationIdFor(A, op('gone'))}`)?.state).toBe('reserved');
    const held = snapshot(store);
    expect(await code(orchestrator.release(at(A, 'gone')))).toBe('reservation_held');
    expect(await code(orchestrator.commit(at(A, 'gone')))).toBe('reservation_held');
    expect(await orchestrator.reserve({ identityKey: A }, body('gone'))).toMatchObject({ state: 'held_unknown', replayed: true });
    expect(snapshot(store)).toBe(held);
    expect([...docsOf(store).keys()].filter((k) => k.startsWith('spendRecoveries/'))).toEqual([]);
  });

  it('not locked: synthetic evidence `not_delivered` refunds via release once; `delivered` consumes via commit once', async () => {
    const { store, orchestrator } = setup({ pilot: true, evidence: true });
    seedEnergy(store, A, 13);
    seedOp(store, A, 'free');
    seedOp(store, A, 'paid');
    expect((await orchestrator.reserve({ identityKey: A }, body('free'))).kind).toBe('first_free');
    expect((await orchestrator.reserve({ identityKey: A }, body('paid'))).kind).toBe('energy');
    docsOf(store).delete(opPath('free'));
    docsOf(store).delete(opPath('paid'));
    expect(await code(orchestrator.commit(at(A, 'free')))).toBe('operation_gone');
    expect(await code(orchestrator.release(at(A, 'paid')))).toBe('operation_gone');
    // no evidence → no change
    let before = snapshot(store);
    expect(await code(orchestrator.release(at(A, 'paid')))).toBe('reservation_held');
    expect(snapshot(store)).toBe(before);
    // evidence that does not support the requested step → no change
    const paidId = decisionIdFor(A, op('paid'));
    docsOf(store).set(`${EVIDENCE}/${paidId}`, { decisionId: paidId, outcome: 'not_delivered' });
    before = snapshot(store);
    expect(await code(orchestrator.commit(at(A, 'paid')))).toBe('reservation_held');
    expect(snapshot(store)).toBe(before);
    // malformed / foreign evidence → corrupt_state, nothing written
    for (const bad of [
      { decisionId: paidId, outcome: 'not_delivered', refund: true },
      { decisionId: decisionIdFor(A, op('free')), outcome: 'not_delivered' },
      { decisionId: paidId, outcome: 'maybe' },
    ]) {
      docsOf(store).set(`${EVIDENCE}/${paidId}`, bad);
      before = snapshot(store);
      expect(await code(orchestrator.release(at(A, 'paid'))), JSON.stringify(bad)).toBe('corrupt_state');
      expect(snapshot(store)).toBe(before);
    }
    docsOf(store).set(`${EVIDENCE}/${paidId}`, { decisionId: paidId, outcome: 'not_delivered' });
    expect(await orchestrator.release(at(A, 'paid'))).toMatchObject({ state: 'released', replayed: false });
    expect(docsOf(store).get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 13, reserved: 0 });
    expect(docsOf(store).get(`spendRecoveries/${paidId}`)).toMatchObject({ resolution: 'refund', previousState: 'held_unknown' });
    expect(await orchestrator.release(at(A, 'paid'))).toMatchObject({ state: 'released', replayed: true });
    expect(await code(orchestrator.commit(at(A, 'paid')))).toBe('reservation_released');
    // first free: delivered → consumed exactly once
    const freeId = decisionIdFor(A, op('free'));
    docsOf(store).set(`${EVIDENCE}/${freeId}`, { decisionId: freeId, outcome: 'delivered' });
    expect(await code(orchestrator.release(at(A, 'free')))).toBe('reservation_held');
    expect(await orchestrator.commit(at(A, 'free'))).toMatchObject({ state: 'committed' });
    expect(docsOf(store).get(`freeFirstReading/${firstFreeIdFor(A)}`)?.state).toBe('consumed');
    expect(docsOf(store).get(`spendRecoveries/${freeId}`)).toMatchObject({ resolution: 'consume' });
  });

  it('evidence must agree with a still-readable operation; production factory never takes an evidence source', async () => {
    const { store, orchestrator } = setup({ evidence: true });
    seedEnergy(store, A, 13);
    seedOp(store, A, 'h');
    await orchestrator.reserve({ identityKey: A }, body('h'));
    // held as data (a vanished-then-restored or otherwise parked decision)
    docsOf(store).set(decisionPath('h'), { ...docsOf(store).get(decisionPath('h'))!, state: 'held_unknown', heldAtMs: WED });
    const id = decisionIdFor(A, op('h'));
    docsOf(store).set(`${EVIDENCE}/${id}`, { decisionId: id, outcome: 'delivered' });
    setStatus(store, 'h', 'failed');
    const before = snapshot(store);
    expect(await code(orchestrator.commit(at(A, 'h')))).toBe('invalid_state');
    expect(snapshot(store)).toBe(before);
    setStatus(store, 'h', 'ready');
    expect(await orchestrator.commit(at(A, 'h'))).toMatchObject({ state: 'committed' });
  });

  it('static: reconcileHeldFromEvidence is module-private (no export, not on the user port)', async () => {
    const mod = await import('../src/energy/orchestrator/spend-orchestrator.js');
    // D-210: + F4 reading-flow read phase, + local held worker / operator factories (test context only).
    expect(Object.keys(mod).sort()).toEqual([
      'createHeldOperatorPort', 'createHeldReconcileWorker', 'createSpendOrchestrator',
      'createSpendReadingFlowSettle', 'createSyntheticSpendOrchestrator',
    ]);
    const { orchestrator } = setup({ evidence: true });
    expect(Object.keys(orchestrator).sort()).toEqual(['commit', 'release', 'reserve']);
    const src = readFileSync(new URL('../src/energy/orchestrator/spend-orchestrator.ts', import.meta.url), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const defs = [...src.matchAll(/^\s*(.*)\breconcileHeldFromEvidence\(/gm)].map((m) => m[1].trim());
    expect(defs.filter((d) => d !== 'const reconciled = await this.')).toEqual(['private async']);
  });
});

// ============================================================ D — in-flight provider call / races

describe('D-209 D — release during processing refused; commit only when ready', () => {
  it('state allow-list: processing → neither; waiting → release only; ready → commit only; failed → release only', async () => {
    const { store, orchestrator } = setup();
    seedEnergy(store, A, 13);
    seedOp(store, A, 'p');
    await orchestrator.reserve({ identityKey: A }, body('p'));
    for (const [status, commit, release] of [
      ['processing', 'invalid_state', 'invalid_state'],
      ['waiting', 'invalid_state', null],
      ['ready', null, 'invalid_state'],
      ['failed', 'invalid_state', null],
    ] as const) {
      setStatus(store, 'p', status);
      const before = snapshot(store);
      if (commit) expect(await code(orchestrator.commit(at(A, 'p'))), `commit@${status}`).toBe(commit);
      if (release) expect(await code(orchestrator.release(at(A, 'p'))), `release@${status}`).toBe(release);
      expect(snapshot(store), status).toBe(before);
    }
    expect(docsOf(store).get(decisionPath('p'))?.state).toBe('reserved');
    setStatus(store, 'p', 'ready');
    expect(await orchestrator.commit(at(A, 'p'))).toMatchObject({ state: 'committed' });
    setStatus(store, 'p', 'failed');
    expect(await code(orchestrator.release(at(A, 'p')))).toBe('reservation_committed');
  });

  it('MOCK race: parallel commit + release → exactly one terminal outcome (no refund AND delivery)', async () => {
    for (const status of ['ready', 'failed'] as const) {
      const store = new RacingStore();
      const { orchestrator } = setup({ store });
      seedEnergy(store, A, 13);
      seedOp(store, A, 'r');
      await orchestrator.reserve({ identityKey: A }, body('r'));
      setStatus(store, 'r', status);
      store.armRace(2);
      const results = await Promise.all([
        code(orchestrator.commit(at(A, 'r'))),
        code(orchestrator.release(at(A, 'r'))),
      ]);
      const expected = status === 'ready' ? ['ok', 'invalid_state'] : ['invalid_state', 'ok'];
      expect(results, status).toEqual(expected);
      const balance = store.data.get(`energyBalances/${balanceId(A)}`)!;
      expect(balance, status).toMatchObject(status === 'ready' ? { available: 10, reserved: 0 } : { available: 13, reserved: 0 });
      const events = [...store.data.entries()].filter(([k]) => k.startsWith('spendEvents/')).map(([, v]) => v.action).sort();
      expect(events, status).toEqual(status === 'ready' ? ['commit', 'reserve'] : ['release', 'reserve']);
    }
  });

  it('MOCK race: two parallel releases / two parallel commits → one transition, one replay', async () => {
    for (const action of ['release', 'commit'] as const) {
      const store = new RacingStore();
      const { orchestrator } = setup({ store });
      seedEnergy(store, A, 13);
      seedOp(store, A, 'd');
      await orchestrator.reserve({ identityKey: A }, body('d'));
      if (action === 'commit') setStatus(store, 'd', 'ready');
      store.armRace(2);
      const [x, y] = await Promise.all([orchestrator[action](at(A, 'd')), orchestrator[action](at(A, 'd'))]);
      expect([x.replayed, y.replayed].sort(), action).toEqual([false, true]);
      expect(store.data.get(`energyBalances/${balanceId(A)}`), action)
        .toMatchObject(action === 'commit' ? { available: 10, reserved: 0 } : { available: 13, reserved: 0 });
    }
  });

  it('MOCK race: the provider starts (waiting → processing) while a release is in flight → release re-runs and is refused', async () => {
    const store = new RacingStore();
    const { orchestrator } = setup({ store });
    seedEnergy(store, A, 13);
    seedOp(store, A, 'f');
    await orchestrator.reserve({ identityKey: A }, body('f'));
    store.onceAfterReads = () => store.write(opPath('f'), { ...store.data.get(opPath('f'))!, status: 'processing' });
    expect(await code(orchestrator.release(at(A, 'f')))).toBe('invalid_state');
    expect(store.reruns).toBe(1);
    expect(store.data.get(decisionPath('f'))?.state).toBe('reserved');
    expect(store.data.get(`energyBalances/${balanceId(A)}`)).toMatchObject({ available: 10, reserved: 3 });
    // the provider delivers → commit; a late release stays refused
    setStatus(store, 'f', 'ready');
    expect(await orchestrator.commit(at(A, 'f'))).toMatchObject({ state: 'committed' });
    expect(await code(orchestrator.release(at(A, 'f')))).toBe('reservation_committed');
  });
});

// ============================================================ §6 — reading kind

describe('D-210 §6 — coffee without safe kind evidence is refused (was D-209: retired four-view mapped to coffee)', () => {
  it('retired four-view / legacy coffee → unsupported_kind before any write; the three-view V3 operation is reserved', async () => {
    const { store, orchestrator } = setup({ pilot: true });
    seedEnergy(store, A, 13);
    seedOp(store, A, 'retired', { capture: 'four_view_v3' });
    seedOp(store, A, 'legacy', { capture: null });
    const before = snapshot(store);
    for (const label of ['retired', 'legacy']) {
      expect(await code(orchestrator.reserve({ identityKey: A }, body(label))), label).toBe('unsupported_kind');
    }
    expect(snapshot(store)).toBe(before);
    expect(docsOf(store).has(`freeFirstReading/${firstFreeIdFor(A)}`)).toBe(false);
    seedOp(store, A, 'v3');
    expect(await orchestrator.reserve({ identityKey: A }, body('v3'))).toMatchObject({ kind: 'first_free' });
  });

  it('LIS boundary untouched: no orchestrator / verifier source names the photo-set contract', () => {
    const dir = fileURLToPath(new URL('../src/energy/', import.meta.url));
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const full = join(d, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (name.endsWith('.ts') && /four_view_v3|three_view_v3|coffeeCaptureContract/.test(readFileSync(full, 'utf8'))) hits.push(name);
      }
    };
    walk(dir);
    expect(hits).toEqual([]);
  });
});

// ---------------------------------------------------------------- MOCK optimistic store

/** Reads finish before any commit; a read document changed by another commit → the attempt re-runs. */
class RacingStore implements FirestoreLike {
  readonly data = new Map<string, Record<string, unknown>>();
  private readonly versions = new Map<string, number>();
  private gate: { expected: number; arrived: number; open: Promise<void>; release: () => void } | null = null;
  onceAfterReads: (() => void) | null = null;
  reruns = 0;

  armRace(expected: number) {
    let release = () => {};
    const open = new Promise<void>((r) => { release = r; });
    this.gate = { expected, arrived: 0, open, release };
  }

  /** A concurrent writer outside the transaction (e.g. the reading processor). */
  write(path: string, value: Record<string, unknown>) {
    this.data.set(path, value);
    this.versions.set(path, (this.versions.get(path) ?? 0) + 1);
  }

  collection(name: string) {
    return {
      doc: (id: string) => {
        const path = `${name}/${id}`;
        return { path, get: async () => this.snap(path) };
      },
    };
  }

  private snap(path: string) {
    const value = this.data.get(path);
    return { exists: value !== undefined, data: () => (value ? structuredClone(value) : undefined) };
  }

  async runTransaction<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    for (;;) {
      const read = new Map<string, number>();
      const writes: Array<[string, Record<string, unknown> | null]> = [];
      const pathOf = (ref: unknown) => (ref as { path: string }).path;
      const tx: FirestoreTransactionLike = {
        get: async (ref) => {
          read.set(pathOf(ref), this.versions.get(pathOf(ref)) ?? 0);
          return this.snap(pathOf(ref));
        },
        set: (ref, value) => { writes.push([pathOf(ref), structuredClone(value)]); },
        update: () => { throw new Error('update_not_used'); },
        delete: (ref) => { writes.push([pathOf(ref), null]); },
      };
      const gate = this.gate;
      let result: T;
      try {
        result = await fn(tx);
      } finally {
        if (gate) {
          gate.arrived += 1;
          if (gate.arrived === gate.expected) { this.gate = null; gate.release(); }
          await gate.open;
        }
      }
      const hook = this.onceAfterReads;
      if (hook) { this.onceAfterReads = null; hook(); }
      const conflict = [...read].some(([p, v]) => (this.versions.get(p) ?? 0) !== v);
      if (conflict) { this.reruns += 1; continue; }
      for (const [p, v] of writes) {
        if (v === null) this.data.delete(p);
        else this.data.set(p, v);
        this.versions.set(p, (this.versions.get(p) ?? 0) + 1);
      }
      return result;
    }
  }
}
