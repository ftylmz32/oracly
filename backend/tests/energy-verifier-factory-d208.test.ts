/**
 * D-208 — energy verifier factory safety (PO D-208 §2,
 * ENERGY-VERIFIER-FACTORY-INJECTION) — LOCAL ONLY.
 *
 * No Play / Apple / AdMob call, no Firestore, no route: `fetch` is spied and
 * must stay at zero calls; production verifiers are only constructed and
 * driven into their fail-closed (unconfigured) branches. Every store / SSV
 * response is SYNTHETIC from an injected FAKE through the TEST-branded
 * constructors. The "production context" is simulated by stubbing the
 * process environment (K_SERVICE / APP_ENV / runner flag) — it is NOT
 * evidence of a Cloud Run deployment.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { PLAY_QA_DATABASE_ID, PLAY_QA_SERVICE } from '../src/reading/reading-billing-qa.js';
import { LIVE_PROJECT_ID, PRODUCTION_SERVICE } from '../src/firestore-target-policy.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { EnergyLedgerError } from '../src/energy/energy-ledger-errors.js';
import { EMPTY_ENERGY_CATALOG, productionEnergyCatalog, type EnergyCatalog } from '../src/energy/energy-catalog.js';
import {
  fromAdSsv,
  fromAppleVerification,
  fromPlayVerification,
  isIssuedEnergySource,
  type EnergySourceDecision,
  type VerifiedEnergySource,
} from '../src/energy/energy-source.js';
import {
  isBrandedPlayVerification,
  playVerificationProvenance,
  type BrandedPlayVerification,
  type PlayProductPurchaseLookupResult,
} from '../src/energy/verifiers/play-energy-verifier.js';
import {
  appleVerificationProvenance,
  type AppleDecodedTransaction,
  type AppleEnergyEnvironmentPolicy,
  type BrandedAppleVerification,
} from '../src/energy/verifiers/apple-energy-verifier.js';
import { ssvVerificationProvenance, type BrandedSsvVerification } from '../src/energy/verifiers/ssv-energy-verifier.js';
import { energyLedgerTarget, type EnergyLedgerTarget } from '../src/energy/verifiers/energy-ledger-target.js';
import {
  createProductionEnergyVerifiers,
  type ProductionEnergyVerifierConfig,
} from '../src/energy/verifiers/production-energy-verifiers.js';
import {
  createAppleEnergyVerifier,
  createPlayEnergyVerifier,
  createSsvEnergyVerifier,
} from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const SUBJECT_A = 'd208-subject-a';
const SUBJECT_B = 'd208-subject-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const PKG = 'app.synthetic.energy';
const BUNDLE = 'app.synthetic.energy.ios';
const PRODUCT = 'synthetic.energy.7';
const APPLE_TOKEN_A = '11111111-2222-4333-8444-555555555555';
const APPLE_TOKEN_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const tagA = androidAccountTag(SUBJECT_A)!;
const tagB = androidAccountTag(SUBJECT_B)!;
const NOW = 1_700_000_000_000;

/** SYNTHETIC catalog: `synthetic.energy.<n>` / `synthetic-unit-<n>` → n units. */
const catalog: EnergyCatalog = {
  resolve: (_kind, key) => {
    const m = /^synthetic[.-](?:energy|unit)[.-](\d+)$/.exec(key);
    return m ? Number(m[1]) : null;
  },
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

/** Simulated production process context (Cloud Run marker + locked env). */
function stubProductionContext(): void {
  vi.stubEnv('K_SERVICE', 'oracly-api');
  vi.stubEnv('APP_ENV', 'production');
}

function setup() {
  const store = new MemoryDocumentStore();
  let t = NOW;
  return { store, ledger: new FirestoreEnergyLedger(store, { now: () => new Date((t += 1000)) }) };
}
const snapshot = (store: MemoryDocumentStore) => JSON.stringify([...store.docs.entries()].sort());
async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    return e instanceof EnergyLedgerError ? e.code : `other:${String(e)}`;
  }
}
function outcome(d: EnergySourceDecision): string {
  if ('ok' in d) return 'ok';
  if ('rejected' in d) return `rejected:${d.reason}`;
  if ('pending' in d) return 'pending';
  return `unavailable:${d.reason}`;
}
function ok(d: EnergySourceDecision): VerifiedEnergySource {
  if (!('ok' in d)) throw new Error(`expected ok, got ${outcome(d)}`);
  return d.ok;
}

// ---------------------------------------------------------------- FAKE (TEST-branded) boundaries

type Body = Record<string, unknown>;
const playBody = (over: Body = {}): Body => ({
  packageName: PKG,
  productId: PRODUCT,
  purchaseState: 0,
  consumptionState: 0,
  quantity: 1,
  orderId: 'GPA.d208-order-1',
  obfuscatedExternalAccountId: tagA,
  ...over,
});
type PlayOpts = { who?: 'A' | 'B'; token?: string; ledgerTarget?: EnergyLedgerTarget };
async function play(body: Body, o: PlayOpts = {}) {
  const verifier = createPlayEnergyVerifier({
    lookup: { getProductPurchase: async () => ({ status: 'ok', body }) as PlayProductPurchaseLookupResult },
    packageName: PKG,
    catalog,
    ...(o.ledgerTarget ? { ledgerTarget: o.ledgerTarget } : {}),
  });
  const b = o.who === 'B';
  return verifier.verify({
    identityKey: b ? B : A,
    authSubject: b ? SUBJECT_B : SUBJECT_A,
    productId: PRODUCT,
    purchaseToken: o.token ?? 'd208-play-token-1',
  });
}

const appleTx = (over: Body = {}): Body => ({
  bundleId: BUNDLE,
  productId: PRODUCT,
  transactionId: 'd208-apple-tx-1',
  originalTransactionId: 'd208-apple-tx-1',
  type: 'Consumable',
  revocationDate: null,
  appAccountToken: APPLE_TOKEN_A,
  inAppOwnershipType: 'PURCHASED',
  environment: 'Production',
  ...over,
});
const PROD_POLICY: AppleEnergyEnvironmentPolicy = { appEnv: 'production', applePreferEnvironment: 'Production' };
async function apple(payload: Body, o: { identityKey?: string; environment?: string; policy?: AppleEnergyEnvironmentPolicy } = {}) {
  const verifier = createAppleEnergyVerifier({
    decoder: {
      decode: async () => ({ ok: true, payload, environment: o.environment ?? 'Production' }) as AppleDecodedTransaction,
    },
    bundleId: BUNDLE,
    environmentPolicy: o.policy ?? PROD_POLICY,
    appleAccountTokenFor: async (id: string) => (id === A ? APPLE_TOKEN_A : APPLE_TOKEN_B),
    catalog,
  });
  return verifier.verify({ identityKey: o.identityKey ?? A, productId: PRODUCT, signedTransaction: 'd208.signed.jws' });
}

async function ssv(tx = 'd208-ssv-tx-1') {
  const verifier = createSsvEnergyVerifier({
    signatureVerifier: { verify: async () => true },
    claimVerifier: { verify: () => ({ purpose: 'energy', owner: A, attempt: 'd208-attempt-1' }) },
    attempts: { load: async () => ({ id: 'd208-attempt-1', identityKey: A, consumed: false }) },
    nowMs: () => NOW,
    catalog,
  });
  const rawUrl = `/v1/ads/energy-ssv?ad_network=synthetic&ad_unit=synthetic-unit-3&custom_data=d208-claim`
    + `&reward_amount=999&reward_item=energy&timestamp=1&transaction_id=${tx}&signature=synthetic&key_id=1`;
  return verifier.verify({ rawUrl });
}

// ---------------------------------------------------------------- D-209 A: gate-registered process
//
// D-209 A tightening: the production factory accepts ONLY the frozen config
// object the WP2 startup gate registered. Each registration happens on the
// real startup path in a FRESH module graph (vi.resetModules; one-shot gate,
// no reset): the eight keys are stubbed on process.env, read with the gate's
// reader, checked against the frozen config, then unstubbed. No SDK client is
// built (the ledger target never calls the client factory). Not production
// evidence.

const GATE_KEYS = [
  'APP_ENV', 'NODE_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID',
  'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN',
] as const;
type GateEnv = Partial<Record<(typeof GATE_KEYS)[number], string>>;
const PROD_ENV: GateEnv = {
  K_SERVICE: PRODUCTION_SERVICE, APP_ENV: 'production', NODE_ENV: 'production', FIREBASE_PROJECT_ID: LIVE_PROJECT_ID,
};
const QA_ENV: GateEnv = { ...PROD_ENV, K_SERVICE: PLAY_QA_SERVICE, FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID };

/** Gate fields added to a verifier config (the shape loadConfig freezes). */
const gateFields = (qa = false) => ({
  firebaseProjectId: LIVE_PROJECT_ID,
  entitlementDurableRequired: true,
  playQaService: qa,
  firestoreDatabaseId: qa ? PLAY_QA_DATABASE_ID : '(default)',
});

async function registeredProcess<C extends object>(env: GateEnv, config: C) {
  vi.resetModules();
  const gate = await import('../src/firestore-target-startup-gate.js');
  for (const key of GATE_KEYS) vi.stubEnv(key, env[key] as string);
  gate.assertFirestoreStartupTarget({
    snapshot: gate.readFirestoreEnvSnapshot(process.env),
    config: config as never,
    recheck: gate.readFirestoreEnvSnapshot(process.env),
  });
  vi.unstubAllEnvs();
  expect(gate.acceptedFirestoreConfig()).toBe(config);
  const factory = await import('../src/energy/verifiers/production-energy-verifiers.js');
  const catalogModule = await import('../src/energy/energy-catalog.js');
  const target = await import('../src/energy/verifiers/energy-ledger-target.js');
  return {
    config,
    create: factory.createProductionEnergyVerifiers,
    EMPTY: catalogModule.EMPTY_ENERGY_CATALOG,
    energyLedgerTarget: target.energyLedgerTarget,
  };
}

function targetCode(fn: () => unknown): string {
  try {
    fn();
    return 'ok';
  } catch (e) {
    return typeof (e as { code?: unknown }).code === 'string' ? (e as { code: string }).code : `other:${String(e)}`;
  }
}

/** Production server configuration (plain data, unconfigured stores → fail closed). */
const prodConfig = (over: Partial<ProductionEnergyVerifierConfig> = {}): ProductionEnergyVerifierConfig => ({
  appEnv: 'production',
  playPackageName: PKG,
  googlePlayCredentials: null,
  googlePlayUseAdc: false,
  appleBundleId: null,
  appleAppAppleId: null,
  appleRootCertificates: [],
  applePreferEnvironment: 'Production',
  playQaService: false,
  firestoreDatabaseId: '(default)',
  ...over,
});

// ---------------------------------------------------------------- tests

describe('D-208 fake production verifier — TEST-branded output is refused in a production context', () => {
  it('fake Play lookup / Apple decoder / SSV verifiers in a production context → test_verifier_not_allowed, 0 writes', async () => {
    const { store, ledger } = setup();
    stubProductionContext();
    for (const r of [await play(playBody()), await apple(appleTx()), await ssv()]) {
      expect(outcome(r.decision)).toBe('rejected:test_verifier_not_allowed');
    }
    expect(store.docs.size).toBe(0);
    // control: the same fakes inside the local test runner context still work
    vi.unstubAllEnvs();
    for (const r of [await play(playBody()), await apple(appleTx()), await ssv()]) {
      const source = ok(r.decision);
      expect(isIssuedEnergySource(source)).toBe(true);
      expect(await ledger.credit(source)).toMatchObject({ created: true });
    }
  });

  it('each test-context condition is required on its own (Cloud Run marker, locked env, runner flag)', async () => {
    const stubs: Array<[string, string]> = [
      ['K_SERVICE', 'oracly-api'],
      ['K_SERVICE', PLAY_QA_SERVICE],
      ['APP_ENV', 'production'],
      ['APP_ENV', 'prod'],
      ['APP_ENV', ' Staging '],
      ['VITEST', 'false'],
      ['VITEST', ''],
    ];
    for (const [name, value] of stubs) {
      vi.stubEnv(name, value);
      expect(outcome((await play(playBody())).decision), `${name}=${value}`).toBe('rejected:test_verifier_not_allowed');
      vi.unstubAllEnvs();
    }
    // APP_ENV unset → NODE_ENV decides, exactly as loadConfig reads it
    vi.stubEnv('APP_ENV', undefined as unknown as string);
    vi.stubEnv('NODE_ENV', 'production');
    expect(outcome((await play(playBody())).decision)).toBe('rejected:test_verifier_not_allowed');
    vi.unstubAllEnvs();
    expect(outcome((await play(playBody())).decision)).toBe('ok');
  });

  it('a genuine TEST-branded verification produced in tests is refused when evaluated in a production context', async () => {
    const p = await play(playBody());
    const a = await apple(appleTx());
    const s = await ssv();
    expect(playVerificationProvenance(p.verification)).toBe('test');
    expect(appleVerificationProvenance(a.verification)).toBe('test');
    expect(ssvVerificationProvenance(s.verification)).toBe('test');
    stubProductionContext();
    expect(outcome(fromPlayVerification(p.verification!, { identityKey: A, authSubject: SUBJECT_A, catalog }))).toBe('rejected:test_verifier_not_allowed');
    expect(outcome(fromAppleVerification(a.verification!, { identityKey: A, catalog }))).toBe('rejected:test_verifier_not_allowed');
    expect(outcome(fromAdSsv(s.verification!, { catalog }))).toBe('rejected:test_verifier_not_allowed');
  });
});

describe('D-208 production factory — no lookup / decoder / verifier / catalog injection', () => {
  it('only the server configuration is a parameter; the production result never carries a branded object', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    expect(createProductionEnergyVerifiers.length).toBe(1);
    // D-209 A tightening: a plain (never gate-registered) config is refused before anything is built.
    expect(targetCode(() => createProductionEnergyVerifiers(prodConfig()))).toBe('unverified_target');
    const reg = await registeredProcess(PROD_ENV, Object.freeze({ ...prodConfig(), ...gateFields() }));
    expect(reg.create.length).toBe(1);
    const v = reg.create(reg.config);
    expect(Object.isFrozen(v)).toBe(true);
    expect(Object.keys(v).sort()).toEqual(['apple', 'catalog', 'ledgerTarget', 'play', 'ssv']);
    expect(v.catalog).toBe(reg.EMPTY);
    expect(v.ledgerTarget).toBe('production');
    const p = await v.play.verify({ identityKey: A, authSubject: SUBJECT_A, productId: PRODUCT, purchaseToken: 'd208-play-token-1' });
    const a = await v.apple.verify({ identityKey: A, productId: PRODUCT, signedTransaction: 'd208.signed.jws' });
    const s = await v.ssv.verify({ rawUrl: '/v1/ads/energy-ssv?transaction_id=x&signature=y&key_id=1' });
    for (const r of [p, a, s]) expect(Object.keys(r)).toEqual(['decision']);
    expect(outcome(p.decision)).toBe('unavailable:provider_not_configured');
    expect(outcome(a.decision)).toBe('unavailable:store_app_unconfigured');
    expect(outcome(s.decision)).toBe('unavailable:ssv_claim_issuer_unavailable');
    // configured Play credentials / ADC: still fail closed (no billing-owned lookup wired yet)
    for (const over of [{ googlePlayUseAdc: true }, { googlePlayCredentials: { client_email: 'd208@synthetic.invalid' } }]) {
      const r2 = await registeredProcess(PROD_ENV, Object.freeze({
        ...prodConfig(over as Partial<ProductionEnergyVerifierConfig>), ...gateFields(),
      }));
      const pv = r2.create(r2.config).play;
      const r = await pv.verify({ identityKey: A, authSubject: SUBJECT_A, productId: PRODUCT, purchaseToken: 'd208-play-token-1' });
      expect(outcome(r.decision)).toBe('unavailable:play_lookup_unwired');
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('extra lookup / decoder / verifyJws / catalog / fetch / token / claim fields in the config are ignored', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const calls: string[] = [];
    const forged = {
      ...prodConfig({ appleBundleId: BUNDLE, appleRootCertificates: [Buffer.from('d208-not-a-certificate')] }),
      lookup: { getProductPurchase: async () => { calls.push('lookup'); return { status: 'ok', body: playBody() }; } },
      decoder: { decode: async () => { calls.push('decoder'); return { ok: true, payload: appleTx(), environment: 'Production' }; } },
      verifyJws: async () => { calls.push('verifyJws'); return appleTx(); },
      getTransactionInfo: async () => { calls.push('getTransactionInfo'); return appleTx(); },
      fetchImpl: async () => { calls.push('fetchImpl'); return new Response('{}'); },
      getAccessToken: async () => { calls.push('getAccessToken'); return 'forged-token'; },
      signatureVerifier: { verify: async () => { calls.push('signature'); return true; } },
      claimVerifier: { verify: () => { calls.push('claim'); return { purpose: 'energy', owner: A, attempt: 'x' }; } },
      attempts: { load: async () => { calls.push('attempts'); return null; } },
      appleAccountTokenFor: async () => { calls.push('token'); return APPLE_TOKEN_A; },
      catalog,
      ledgerTarget: 'qa',
    } as unknown as ProductionEnergyVerifierConfig;
    // D-209 A tightening: the forged (never registered) object is refused outright.
    expect(targetCode(() => createProductionEnergyVerifiers(forged))).toBe('unverified_target');
    // Even THE registered config carrying the same extra fields: they are ignored.
    const reg = await registeredProcess(PROD_ENV, Object.freeze({ ...forged, ...gateFields() }));
    expect(targetCode(() => reg.create({ ...reg.config }))).toBe('unverified_target');
    const v = reg.create(reg.config);
    expect(v.catalog).toBe(reg.EMPTY);
    expect(v.ledgerTarget).toBe('production');
    const p = await v.play.verify({ identityKey: A, authSubject: SUBJECT_A, productId: PRODUCT, purchaseToken: 'd208-play-token-1' });
    // Apple: seam-free AppleStoreConfig → the real JWS path; Production without an app Apple id stops
    // before any verifier / network work (transient), the forged hooks are never consulted.
    const a = await v.apple.verify({ identityKey: A, productId: PRODUCT, signedTransaction: 'd208.signed.jws' });
    const s = await v.ssv.verify({ rawUrl: '/v1/ads/energy-ssv?ad_unit=synthetic-unit-3&custom_data=c&transaction_id=x&signature=y&key_id=1' });
    expect(outcome(p.decision)).toBe('unavailable:provider_not_configured');
    expect(outcome(a.decision)).not.toBe('ok');
    expect('ok' in a.decision).toBe(false);
    expect(outcome(s.decision)).toBe('unavailable:ssv_claim_issuer_unavailable');
    expect(calls).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('D-208 forged branded results', () => {
  it('Object.assign / spread / Proxy / Object.create / other-module brand → unverified_input (any context)', async () => {
    const p = (await play(playBody())).verification!;
    const a = (await apple(appleTx())).verification!;
    const s = (await ssv()).verification!;
    const forgeries = (real: object): unknown[] => [
      Object.assign({}, real),
      { ...real },
      new Proxy(real, {}),
      Object.create(real),
      Object.freeze({ ...real }),
    ];
    for (const ctx of ['test', 'production'] as const) {
      if (ctx === 'production') stubProductionContext();
      for (const fake of [...forgeries(p), a, s]) {
        expect(playVerificationProvenance(fake)).toBeNull();
        expect(outcome(fromPlayVerification(fake as BrandedPlayVerification, { identityKey: A, authSubject: SUBJECT_A, catalog }))).toBe('rejected:unverified_input');
      }
      for (const fake of [...forgeries(a), p, s]) {
        expect(appleVerificationProvenance(fake)).toBeNull();
        expect(outcome(fromAppleVerification(fake as BrandedAppleVerification, { identityKey: A, catalog }))).toBe('rejected:unverified_input');
      }
      for (const fake of [...forgeries(s), p, a]) {
        expect(ssvVerificationProvenance(fake)).toBeNull();
        expect(outcome(fromAdSsv(fake as BrandedSsvVerification, { catalog }))).toBe('rejected:unverified_input');
      }
    }
    expect(isBrandedPlayVerification(p)).toBe(true);
  });
});

describe('D-208 environment separation — production ledger vs QA ledger', () => {
  it('ledger target rule: QA only on the gate-registered Play QA service bound to the QA database', async () => {
    // D-209 A tightening: config fields / hand-built objects never decide the ledger (any shape refused).
    for (const forged of [
      { playQaService: true, firestoreDatabaseId: PLAY_QA_DATABASE_ID },
      { playQaService: true, firestoreDatabaseId: '(default)' },
      { playQaService: false, firestoreDatabaseId: PLAY_QA_DATABASE_ID },
      { playQaService: 'true' as never, firestoreDatabaseId: PLAY_QA_DATABASE_ID },
      null,
    ]) {
      expect(targetCode(() => energyLedgerTarget(forged)), JSON.stringify(forged)).toBe('unverified_target');
    }
    // accepted configurations (loadConfig) that never went through the startup gate → refused
    const prod = loadConfig({ OPENAI_API_KEY: 'sk-test', K_SERVICE: 'oracly-api', APP_ENV: 'production' });
    expect(targetCode(() => createProductionEnergyVerifiers(prod))).toBe('unverified_target');
    const staging = loadConfig({ OPENAI_API_KEY: 'sk-test', APP_ENV: 'staging', APPLE_IAP_ENVIRONMENT: 'sandbox' });
    expect(targetCode(() => createProductionEnergyVerifiers(staging))).toBe('unverified_target');
    const qaUnregistered = loadConfig({
      OPENAI_API_KEY: 'sk-test', K_SERVICE: PLAY_QA_SERVICE, APP_ENV: 'production', FIRESTORE_DATABASE_ID: PLAY_QA_DATABASE_ID,
    });
    expect(targetCode(() => createProductionEnergyVerifiers(qaUnregistered))).toBe('unverified_target');
    // through the real startup path (gate registration) — no client is created
    const p = await registeredProcess(PROD_ENV, Object.freeze({ ...prodConfig(), ...gateFields() }));
    expect(p.create(p.config).ledgerTarget).toBe('production');
    const q = await registeredProcess(QA_ENV, Object.freeze({ ...prodConfig(), ...gateFields(true) }));
    expect(q.create(q.config).ledgerTarget).toBe('qa');
    expect(q.energyLedgerTarget(q.config)).toBe('qa');
    expect(targetCode(() => q.energyLedgerTarget({ ...q.config }))).toBe('unverified_target');
  });

  it('Apple Sandbox / TestFlight: refused on the production ledger, accepted on the QA ledger', async () => {
    const sandboxTx = appleTx({ environment: 'Sandbox' });
    const cases: Array<[string, AppleEnergyEnvironmentPolicy]> = [
      ['rejected:environment_not_allowed', { appEnv: 'production', applePreferEnvironment: 'Sandbox' }],
      ['rejected:environment_not_allowed', { appEnv: 'staging', applePreferEnvironment: 'Sandbox' }],
      ['rejected:environment_not_allowed', { appEnv: 'development', applePreferEnvironment: 'Sandbox', ledgerTarget: 'production' }],
      ['rejected:environment_not_allowed', { appEnv: 'production', applePreferEnvironment: 'Production', ledgerTarget: 'qa' }],
      ['ok', { appEnv: 'production', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' }],
      ['ok', { appEnv: 'staging', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' }],
    ];
    for (const [expected, policy] of cases) {
      expect(outcome((await apple(sandboxTx, { environment: 'Sandbox', policy })).decision), JSON.stringify(policy)).toBe(expected);
    }
  });

  it('Play test / promo / rewarded purchases: no value on the production ledger; QA ledger accepts only license tests', async () => {
    for (const purchaseType of [0, 1, 2]) {
      expect(outcome((await play(playBody({ purchaseType }))).decision)).toBe('rejected:purchase_type_not_allowed');
    }
    expect(outcome((await play(playBody())).decision)).toBe('ok');
    // QA ledger: license test only; a regular (paid) purchase never lands in QA
    expect(outcome((await play(playBody({ purchaseType: 0 }), { ledgerTarget: 'qa' })).decision)).toBe('ok');
    for (const purchaseType of [1, 2, '0', null]) {
      expect(outcome((await play(playBody({ purchaseType }), { ledgerTarget: 'qa' })).decision), String(purchaseType))
        .toBe('rejected:purchase_type_not_allowed');
    }
    expect(outcome((await play(playBody(), { ledgerTarget: 'qa' })).decision)).toBe('rejected:purchase_type_not_allowed');
    // unknown target value → production rules
    expect(outcome((await play(playBody({ purchaseType: 0 }), { ledgerTarget: 'staging' as never })).decision))
      .toBe('rejected:purchase_type_not_allowed');
  });
});

describe('D-208 double-gain protection (alias / different uid) is preserved', () => {
  it('same store transaction for a different uid → source_owned_by_other; same order new token → alias conflict', async () => {
    const { store, ledger } = setup();
    const first = await ledger.credit(ok((await play(playBody())).decision));
    expect(first.created).toBe(true);
    const before = snapshot(store);
    const forB = ok((await play(playBody({ obfuscatedExternalAccountId: tagB, orderId: undefined }), { who: 'B' })).decision);
    expect(await code(ledger.credit(forB))).toBe('source_owned_by_other');
    expect(await code(ledger.credit(ok((await play(playBody(), { token: 'd208-play-token-2' })).decision)))).toBe('source_alias_conflict');
    expect(await code(ledger.credit(ok((await play(playBody({ obfuscatedExternalAccountId: tagB }), { who: 'B', token: 'd208-play-token-3' })).decision))))
      .toBe('source_alias_conflict');
    expect(snapshot(store)).toBe(before);
    await ledger.credit(ok((await apple(appleTx())).decision));
    const appleB = ok((await apple(appleTx({ appAccountToken: APPLE_TOKEN_B }), { identityKey: B })).decision);
    expect(await code(ledger.credit(appleB))).toBe('source_owned_by_other');
    await ledger.credit(ok((await ssv()).decision));
    expect(await code(ledger.credit(ok((await ssv('d208-ssv-tx-2')).decision)))).toBe('source_alias_conflict');
    expect(await ledger.getBalance(A)).toMatchObject({ available: 7 + 7 + 3 });
    expect(await ledger.getBalance(B)).toMatchObject({ available: 0 });
  });
});

describe('D-208 production catalog', () => {
  it('stays empty and is the only catalog a production verifier uses', async () => {
    expect(productionEnergyCatalog()).toBe(EMPTY_ENERGY_CATALOG);
    for (const kind of ['play_purchase', 'apple_purchase', 'ad_ssv'] as const) {
      for (const key of [PRODUCT, 'synthetic-unit-3', 'app.oracly.premium.monthly']) {
        expect(productionEnergyCatalog().resolve(kind, key)).toBeNull();
      }
    }
    const reg = await registeredProcess(PROD_ENV, Object.freeze({ ...prodConfig(), ...gateFields() }));
    expect(reg.create(reg.config).catalog).toBe(reg.EMPTY);
    const self = readFileSync(new URL('../src/energy/energy-source.ts', import.meta.url), 'utf8');
    expect(self).toMatch(/if \(provenance === 'production'\) return \{ catalog: productionEnergyCatalog\(\) \};/);
    expect(self.match(/catalogFor\((play|apple|ssv)VerificationProvenance\(v\), ctx\?\.catalog\)/g)).toHaveLength(3);
    expect(self).not.toMatch(/resolveAmount\(ctx/);
  });
});

describe('D-208 repository-wide static boundary (backend/src, recursive)', () => {
  const SRC = fileURLToPath(new URL('../src/', import.meta.url));
  const files: Array<{ rel: string; source: string; code: string }> = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.ts')) {
        const source = readFileSync(full, 'utf8');
        const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
        files.push({ rel: relative(SRC, full).split(sep).join('/'), source, code });
      }
    }
  };
  walk(SRC);
  const V = 'energy/verifiers/';
  const where = (re: RegExp) => files.filter((f) => re.test(f.code)).map((f) => f.rel).sort();

  it('scans the whole tree', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files.map((f) => f.rel)).toContain(`${V}testing/energy-test-verifiers.ts`);
  });

  it('mint / registries / brand add sites live only in their owning modules', () => {
    expect(where(/mintVerifiedEnergySource/)).toEqual(['energy/energy-source.ts']);
    // `issued` registry of energy sources: one add site in energy-source.ts; no verifier and
    // no file outside src/energy has an `issued.add` (orchestrator holds keep their own registry).
    const self = files.find((f) => f.rel === 'energy/energy-source.ts')!.code;
    expect(self.match(/issued\.add\(/g)).toHaveLength(1);
    expect(where(/issued\.add\(/).filter((rel) => rel.startsWith(V) || !rel.startsWith('energy/'))).toEqual([]);
    expect(where(/\b(productionBranded|testBranded)\b/)).toEqual(
      [`${V}apple-energy-verifier.ts`, `${V}play-energy-verifier.ts`, `${V}ssv-energy-verifier.ts`],
    );
    expect(where(/\bbrand\.add\(/)).toEqual(
      [`${V}apple-energy-verifier.ts`, `${V}play-energy-verifier.ts`, `${V}ssv-energy-verifier.ts`],
    );
    expect(where(/fromPlayVerification/)).toEqual(['energy/energy-source.ts', `${V}play-energy-verifier.ts`]);
    expect(where(/fromAppleVerification/)).toEqual([`${V}apple-energy-verifier.ts`, 'energy/energy-source.ts'].sort());
    expect(where(/fromAdSsv/)).toEqual(['energy/energy-source.ts', `${V}ssv-energy-verifier.ts`]);
  });

  it('injectable (TEST) constructors: only their module and the test-only entry point', () => {
    for (const [name, home] of [
      ['createPlayEnergyVerifier', 'play-energy-verifier.ts'],
      ['createAppleEnergyVerifier', 'apple-energy-verifier.ts'],
      ['createSsvEnergyVerifier', 'ssv-energy-verifier.ts'],
    ] as const) {
      expect(where(new RegExp(`\\b${name}\\b`)), name).toEqual([`${V}${home}`, `${V}testing/energy-test-verifiers.ts`].sort());
    }
    // no src file imports the test-only module
    expect(where(/energy-test-verifiers|verifiers\/testing\//)).toEqual([]);
    const testing = files.find((f) => f.rel === `${V}testing/energy-test-verifiers.ts`)!;
    const statements = testing.code.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
    expect(statements).toEqual([
      "export { createAppleEnergyVerifier } from '../apple-energy-verifier.js';",
      "export { createPlayEnergyVerifier } from '../play-energy-verifier.js';",
      "export { createSsvEnergyVerifier } from '../ssv-energy-verifier.js';",
    ]);
  });

  it('production constructors: only their module and the single production factory; one wiring site (PO FIX 21)', () => {
    for (const [name, home] of [
      ['createProductionPlayEnergyVerifier', 'play-energy-verifier.ts'],
      ['createProductionAppleEnergyVerifier', 'apple-energy-verifier.ts'],
      ['createProductionSsvEnergyVerifier', 'ssv-energy-verifier.ts'],
    ] as const) {
      expect(where(new RegExp(`\\b${name}\\b`)), name).toEqual([`${V}${home}`, `${V}production-energy-verifiers.ts`].sort());
    }
    // Allowed wiring sites of the factory (a wiring round adds them here explicitly).
    // PO FIX 21: the Play QA energy wallet composition.
    const ALLOWED_FACTORY_CALLERS: string[] = ['routes/energy-wallet-wiring.ts'];
    expect(where(/\bcreateProductionEnergyVerifiers\b/)).toEqual([`${V}production-energy-verifiers.ts`, ...ALLOWED_FACTORY_CALLERS].sort());
  });

  it('no test seam reaches the energy module (verifyJws / fetch / token / store seams)', () => {
    const energy = files.filter((f) => f.rel.startsWith('energy/'));
    for (const f of energy) {
      expect(f.code, f.rel).not.toMatch(/verifyJws|getTransactionInfo|lookUpOrderId|getSubscriptionStatuses|fetchImpl|getAccessToken\s*[?:]/);
      expect(f.code, f.rel).not.toMatch(/appleDecoderFromStoreConfig/);
    }
    // the production Apple config is built field by field (no spread of a caller object)
    const appleSrc = files.find((f) => f.rel === `${V}apple-energy-verifier.ts`)!.code;
    const storeConfig = /const storeConfig: AppleStoreConfig = Object\.freeze\(\{([\s\S]*?)\}\);/.exec(appleSrc);
    expect(storeConfig).not.toBeNull();
    expect(storeConfig![1]).not.toContain('...');
    expect(storeConfig![1].match(/^\s+(\w+):/gm)!.map((s) => s.trim().replace(':', '')).sort()).toEqual(
      ['appAppleId', 'bundleId', 'issuerId', 'keyId', 'preferEnvironment', 'privateKey', 'rootCertificates'],
    );
  });

  it('energy verifiers / adapters: no startup or review-access path; one route composition (PO FIX 21)', () => {
    // PO FIX 21: the Play QA energy wallet is the only route-side user of the energy modules.
    const wallet = new Set(['routes/energy-wallet.ts', 'routes/energy-wallet-wiring.ts']);
    const outside = files.filter((f) => !f.rel.startsWith('energy/'));
    for (const f of outside) {
      if (f.rel === 'routes/energy-wallet-wiring.ts') continue;
      expect(f.code, f.rel).not.toMatch(/energy\/verifiers\/|energy\/energy-source(\.js)?'/);
    }
    expect(files.find((f) => f.rel === 'routes/energy-wallet-wiring.ts')!.code.match(/energy\/verifiers\/[\w-]+\.js/g)?.sort())
      .toEqual(['energy/verifiers/energy-ledger-target.js', 'energy/verifiers/production-energy-verifiers.js']);
    for (const rel of ['server.ts', 'index.ts']) {
      expect(files.find((f) => f.rel === rel)!.code, rel).not.toMatch(/energy\/verifiers|energy-source|createProductionEnergyVerifiers/);
    }
    for (const f of files.filter((x) => x.rel.startsWith('routes/') || x.rel.startsWith('review/'))) {
      if (!wallet.has(f.rel)) expect(f.code, f.rel).not.toMatch(/energy\//);
    }
  });
});
