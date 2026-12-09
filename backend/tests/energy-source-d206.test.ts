/**
 * D-206 — verified energy sources (PO §3) — LOCAL ONLY.
 *
 * Every verification result and every catalog here is SYNTHETIC. No Play,
 * Apple or AdMob call, no Firestore, no route. These tests prove that the
 * ledger only accepts objects minted by energy-source.ts and that the
 * adapters apply the decision table; they do NOT prove that a real verifier
 * output is wired correctly (that belongs to the route wiring round).
 *
 * D-207 adaptation — the adapters only accept branded boundary output, so
 * every decision-table case below goes through the boundary modules in
 * `src/energy/verifiers/` with an injected FAKE Play lookup / Apple decoder /
 * AdMob signature + claim verifier. Removed inputs: `signatureVerified` /
 * `claimVerified` booleans (now: fake verifier returns failure) and the
 * caller-supplied `expectedAccountTag` / `expectedAppAccountToken` (now: tag
 * from the auth subject, Apple UUID from the server token source).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import type { AdMobSsvVerifier } from '../src/ads/admob-ssv.js';
import { FirestoreEnergyLedger } from '../src/energy/energy-ledger.js';
import { EnergyLedgerError } from '../src/energy/energy-ledger-errors.js';
import { aliasIdFor, lotIdFor } from '../src/energy/energy-ledger-model.js';
import {
  createEnergyCatalog,
  EMPTY_ENERGY_CATALOG,
  EnergyCatalogConfigError,
  productionEnergyCatalog,
  type EnergyCatalog,
} from '../src/energy/energy-catalog.js';
import {
  isIssuedEnergySource,
  type EnergySourceDecision,
  type VerifiedEnergySource,
} from '../src/energy/energy-source.js';
import type { PlayProductPurchaseLookupResult } from '../src/energy/verifiers/play-energy-verifier.js';
import type {
  AppleDecodedTransaction,
  AppleEnergyEnvironmentPolicy,
} from '../src/energy/verifiers/apple-energy-verifier.js';
// D-208 fixture: injectable (TEST-branded) constructors from the test-only entry point.
import {
  createAppleEnergyVerifier,
  createPlayEnergyVerifier,
  createSsvEnergyVerifier,
} from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const SUBJECT_A = 'energy-test-subject-a';
const SUBJECT_B = 'energy-test-subject-b';
const A = identityKeyFromSubject(SUBJECT_A);
const B = identityKeyFromSubject(SUBJECT_B);
const PKG = 'app.synthetic.energy';
const BUNDLE = 'app.synthetic.energy.ios';
const PRODUCT = 'synthetic.energy.7';
const APPLE_TOKEN_A = '11111111-2222-4333-8444-555555555555';
const APPLE_TOKEN_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const tagA = androidAccountTag(SUBJECT_A)!;
const tagB = androidAccountTag(SUBJECT_B)!;

/** SYNTHETIC catalog: `synthetic.energy.<n>` / `synthetic-unit-<n>` → n units. */
const catalog: EnergyCatalog = {
  resolve: (_kind, key) => {
    const m = /^synthetic[.-](?:energy|unit)[.-](\d+)$/.exec(key);
    return m ? Number(m[1]) : null;
  },
};

function setup() {
  const store = new MemoryDocumentStore();
  let t = 1_700_000_000_000;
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
  return 'unavailable';
}

function ok(d: EnergySourceDecision): VerifiedEnergySource {
  if (!('ok' in d)) throw new Error(`expected ok, got ${outcome(d)}`);
  return d.ok;
}

// ---------------------------------------------------------------- fixtures (FAKE verifiers)

type Body = Record<string, unknown>;
const playBody = (over: Body = {}): Body => ({
  packageName: PKG,
  productId: PRODUCT,
  purchaseState: 0,
  consumptionState: 0,
  quantity: 1,
  orderId: 'GPA.synthetic-order-1',
  obfuscatedExternalAccountId: tagA,
  ...over,
});
type PlayOpts = {
  identityKey?: string;
  subject?: string;
  productId?: string;
  token?: string;
  packageName?: string | null;
  catalog?: EnergyCatalog;
  result?: unknown;
};
/** FAKE Play lookup: returns `body` (or `result`) — no Play call. */
async function play(body: unknown, o: PlayOpts = {}): Promise<EnergySourceDecision> {
  const verifier = createPlayEnergyVerifier({
    lookup: {
      getProductPurchase: async () =>
        (o.result ?? { status: 'ok', body }) as PlayProductPurchaseLookupResult,
    },
    packageName: o.packageName === undefined ? PKG : o.packageName,
    catalog: o.catalog ?? catalog,
  });
  const r = await verifier.verify({
    identityKey: o.identityKey ?? A,
    authSubject: o.subject ?? SUBJECT_A,
    productId: o.productId ?? PRODUCT,
    purchaseToken: o.token ?? 'synthetic-play-token-1',
  });
  return r.decision;
}
const playAs = (who: 'A' | 'B', body: Body, o: PlayOpts = {}) =>
  play(body, { identityKey: who === 'A' ? A : B, subject: who === 'A' ? SUBJECT_A : SUBJECT_B, ...o });

const appleTx = (over: Body = {}): Body => ({
  bundleId: BUNDLE,
  productId: PRODUCT,
  transactionId: 'synthetic-apple-tx-1',
  originalTransactionId: 'synthetic-apple-tx-1',
  type: 'Consumable',
  revocationDate: null,
  appAccountToken: APPLE_TOKEN_A,
  inAppOwnershipType: 'PURCHASED',
  environment: 'Production',
  ...over,
});
type AppleOpts = {
  identityKey?: string;
  decoded?: unknown;
  environment?: string;
  policy?: AppleEnergyEnvironmentPolicy;
  productId?: string;
  tokenFor?: ((identityKey: string) => Promise<string>) | null;
  catalog?: EnergyCatalog;
};
const PROD_POLICY: AppleEnergyEnvironmentPolicy = { appEnv: 'production', applePreferEnvironment: 'Production' };
/** FAKE Apple decoder (stands in for the JWS verifier) — no Apple call. */
async function apple(payload: unknown, o: AppleOpts = {}): Promise<EnergySourceDecision> {
  const verifier = createAppleEnergyVerifier({
    decoder: {
      decode: async () =>
        (o.decoded ?? { ok: true, payload, environment: o.environment ?? 'Production' }) as AppleDecodedTransaction,
    },
    bundleId: BUNDLE,
    environmentPolicy: o.policy ?? PROD_POLICY,
    ...(o.tokenFor === null
      ? {}
      : { appleAccountTokenFor: o.tokenFor ?? (async (id: string) => (id === A ? APPLE_TOKEN_A : APPLE_TOKEN_B)) }),
    catalog: o.catalog ?? catalog,
  });
  const r = await verifier.verify({
    identityKey: o.identityKey ?? A,
    productId: o.productId ?? PRODUCT,
    signedTransaction: 'synthetic.signed.transaction',
  });
  return r.decision;
}

type SsvOpts = {
  tx?: string;
  adUnit?: string | null;
  claim?: unknown;
  attempt?: unknown;
  signature?: boolean;
  catalog?: EnergyCatalog;
};
const ssvClaim = (identityKey = A) => ({ purpose: 'energy', owner: identityKey, attempt: 'synthetic-attempt-1' });
const ssvAttempt = (identityKey = A) => ({ id: 'synthetic-attempt-1', identityKey, consumed: false });
/** SYNTHETIC callback URL; reward_amount / reward_item are present and must be ignored. */
function callbackUrl(tx: string, adUnit: string | null): string {
  const unit = adUnit === null ? '' : `ad_unit=${adUnit}&`;
  return `/v1/ads/energy-ssv?ad_network=synthetic&${unit}custom_data=synthetic-claim-token&reward_amount=999`
    + `&reward_item=energy&timestamp=1&transaction_id=${tx}&signature=synthetic-signature&key_id=1`;
}
/** FAKE AdMob signature verifier + FAKE claim HMAC verifier + fake attempt store. */
async function ssv(o: SsvOpts = {}): Promise<EnergySourceDecision> {
  const signature: AdMobSsvVerifier = { verify: async () => o.signature ?? true };
  const verifier = createSsvEnergyVerifier({
    signatureVerifier: signature,
    claimVerifier: { verify: () => ('claim' in o ? o.claim : ssvClaim()) },
    attempts: { load: async () => ('attempt' in o ? o.attempt : ssvAttempt()) },
    nowMs: () => 1_700_000_000_000,
    catalog: o.catalog ?? catalog,
  });
  const r = await verifier.verify({
    rawUrl: callbackUrl(o.tx ?? 'synthetic-ssv-tx-1', o.adUnit === undefined ? 'synthetic-unit-3' : o.adUnit),
  });
  return r.decision;
}

describe('D-206 verified energy source — mint boundary', () => {
  it('forged / copied / cast sources → invalid_source and nothing is written', async () => {
    const { store, ledger } = setup();
    const real = ok(await play(playBody()));
    expect(isIssuedEnergySource(real)).toBe(true);
    expect(Object.isFrozen(real)).toBe(true);
    expect(Object.isFrozen(real.aliasRefs)).toBe(true);
    const fakes: unknown[] = [
      { kind: 'play_purchase', identityKey: A, ledgerSource: 'purchase', sourceRef: real.sourceRef, aliasRefs: [], amount: 7, catalogKey: PRODUCT, replayOnly: false },
      { ...real },
      Object.assign({}, real),
      structuredClone(real),
      Object.create(real),
      new Proxy(real, {}),
      { identityKey: A, source: 'purchase', sourceRef: 'store-tx-1', amount: 7 },
      null,
      undefined,
      'purchase',
    ];
    for (const fake of fakes) {
      expect(isIssuedEnergySource(fake)).toBe(false);
      expect(await code(ledger.credit(fake as VerifiedEnergySource))).toBe('invalid_source');
    }
    expect(store.docs.size).toBe(0);
    // A minted object cannot be altered (frozen) and still credits normally.
    expect(() => { (real as { amount: number }).amount = 999; }).toThrow();
    expect(await ledger.credit(real)).toMatchObject({ created: true });
    expect(await ledger.getBalance(A)).toMatchObject({ available: 7 });
  });

  it('static import boundary: only energy-source.ts can mint; mint and registry are not exported', () => {
    const dir = new URL('../src/energy/', import.meta.url);
    const energyFiles = [
      'energy-catalog.ts',
      'energy-ledger-audit.ts',
      'energy-ledger-errors.ts',
      'energy-ledger-model.ts',
      'energy-ledger.ts',
      'energy-owner-sweep.ts',
      // D-210: energy pack purchase / refund (consumers of minted sources only)
      'energy-pack-refund.ts',
      'energy-pack-service.ts',
      'energy-source.ts',
    ];
    expect(readdirSync(dir).filter((f) => f.endsWith('.ts')).sort()).toEqual(energyFiles);
    // D-210: the new modules are covered by the same rule and may only CHECK a
    // source (`isIssuedEnergySource`) or use its types — never mint one.
    for (const file of ['energy-pack-service.ts', 'energy-pack-refund.ts']) {
      const source = readFileSync(new URL(file, dir), 'utf8');
      expect(source, file).not.toMatch(/mintVerifiedEnergySource|issued\.add|\bissued\b/);
      const fromSource = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/energy-source\.js'/g)]
        .flatMap((m) => m[1].split(',').map((s) => s.trim()).filter(Boolean));
      expect(fromSource.every((n) => n === 'isIssuedEnergySource' || n.startsWith('type ')), file).toBe(true);
    }
    const verifierFiles = ['apple-energy-verifier.ts', 'play-energy-verifier.ts', 'ssv-energy-verifier.ts'];
    const consumers = [
      '../src/account/account-deletion.ts',
      '../src/account/owner-commerce-sweep.ts',
      '../src/routes/ritual-reward-ssv.ts',
      '../src/ads/ritual-reward-claim.ts',
      '../src/billing/fortune-pack-service.ts',
      '../src/server.ts',
      '../src/index.ts',
    ];
    const read = (url: URL) => readFileSync(url, 'utf8');
    for (const file of energyFiles.filter((f) => f !== 'energy-source.ts')) {
      const source = read(new URL(file, dir));
      expect(source, file).not.toMatch(/mintVerifiedEnergySource/);
      expect(source, file).not.toMatch(/issued\.add/);
    }
    for (const file of verifierFiles) {
      const source = read(new URL(`verifiers/${file}`, dir));
      expect(source, file).not.toMatch(/mintVerifiedEnergySource/);
      expect(source, file).not.toMatch(/issued\.add/);
    }
    for (const file of consumers) {
      const source = read(new URL(file, import.meta.url));
      expect(source, file).not.toMatch(/mintVerifiedEnergySource/);
      expect(source, file).not.toMatch(/issued\.add/);
    }
    const self = read(new URL('energy-source.ts', dir));
    expect(self).toMatch(/^function mintVerifiedEnergySource\(/m);
    expect(self).not.toMatch(/export\s+(async\s+)?function\s+mintVerifiedEnergySource/);
    expect(self).not.toMatch(/export\s*\{[^}]*\b(mintVerifiedEnergySource|issued)\b/);
    expect(self).toMatch(/^const issued = new WeakSet<object>\(\);$/m);
    expect(self).not.toMatch(/export\s+(const|let|var)\s+issued\b/);
    expect(self.match(/issued\.add\(/g)).toHaveLength(1);
    const ledger = read(new URL('energy-ledger.ts', dir));
    expect(ledger).toMatch(/if \(!isIssuedEnergySource\(verified\)\) throw new EnergyLedgerError\('invalid_source'\);/);
  });
});

describe('D-206 adapters — decision tables (synthetic verification results through FAKE boundaries)', () => {
  it('Play: purchased + package/product + account tag + catalog together', async () => {
    const src = ok(await play(playBody()));
    expect(src).toMatchObject({
      kind: 'play_purchase', identityKey: A, ledgerSource: 'purchase', amount: 7, catalogKey: PRODUCT, replayOnly: false,
      sourceRef: `play\0${PKG}\0synthetic-play-token-1`, aliasRefs: [`${PKG}\0GPA.synthetic-order-1`],
    });
    const cases: Array<[string, unknown, PlayOpts?]> = [
      ['pending', playBody({ purchaseState: 2 })],
      ['rejected:purchase_inactive', playBody({ purchaseState: 1 })],
      ['rejected:unknown_purchase_state', playBody({ purchaseState: 7 })],
      ['rejected:unknown_purchase_state', playBody({ purchaseState: '0' })],
      ['rejected:unknown_purchase_state', playBody({ purchaseState: undefined })],
      ['rejected:multi_quantity_unsupported', playBody({ quantity: 2 })],
      ['rejected:multi_quantity_unsupported', playBody({ quantity: null })],
      ['rejected:product_mismatch', playBody({ productId: 'synthetic.energy.11' })],
      ['rejected:package_mismatch', playBody({ packageName: 'app.other' })],
      ['rejected:account_unbound', playBody({ obfuscatedExternalAccountId: undefined })],
      // was `expectedAccountTag: null`: the tag now derives from the auth subject,
      // so a missing / foreign subject refuses the identity outright.
      ['rejected:invalid_identity', playBody(), { subject: '' }],
      ['rejected:invalid_identity', playBody(), { subject: SUBJECT_B }],
      ['rejected:account_mismatch', playBody({ obfuscatedExternalAccountId: tagB })],
      ['rejected:unknown_product', playBody({ productId: 'synthetic.unknown' }), { productId: 'synthetic.unknown' }],
      ['rejected:invalid_token', playBody(), { token: '' }],
      ['rejected:invalid_token', playBody(), { token: '   ' }],
      ['rejected:invalid_token', playBody(), { token: 'x'.repeat(513) }],
      ['rejected:invalid_verification', playBody({ consumptionState: 7 })],
      ['rejected:invalid_verification', null, { result: { status: 'forged' } }],
      ['rejected:invalid_verification', 'forged'],
      ['unavailable', null, { result: { status: 'unavailable', reason: 'provider_unavailable' } }],
      ['unavailable', playBody(), { packageName: '' }],
      ['rejected:invalid_identity', playBody(), { identityKey: '' }],
    ];
    for (const [expected, body, o] of cases) {
      expect(outcome(await play(body, o)), `${expected} ${JSON.stringify(body)} ${JSON.stringify(o)}`).toBe(expected);
    }
    // Consumed at the store: minted only as a replay-only source.
    expect(ok(await play(playBody({ consumptionState: 1 }))).replayOnly).toBe(true);
  });

  it('Apple: signed transaction + bundle/product + consumable + PURCHASED + appAccountToken', async () => {
    const src = ok(await apple(appleTx()));
    expect(src).toMatchObject({
      kind: 'apple_purchase', ledgerSource: 'purchase', amount: 7, aliasRefs: [],
      sourceRef: `apple\0${BUNDLE}\0synthetic-apple-tx-1`,
    });
    const cases: Array<[string, unknown, AppleOpts?]> = [
      ['rejected:revoked', appleTx({ revocationDate: 1_700_000_000_000 })],
      ['rejected:not_consumable', appleTx({ type: 'Non-Consumable' })],
      ['rejected:not_consumable', appleTx({ type: null })],
      ['rejected:ownership_mismatch', appleTx({ inAppOwnershipType: 'FAMILY_SHARED' })],
      ['rejected:ownership_mismatch', appleTx({ inAppOwnershipType: null })],
      ['rejected:bundle_mismatch', appleTx({ bundleId: 'app.other' })],
      ['rejected:bundle_mismatch', appleTx({ bundleId: null })],
      ['rejected:product_mismatch', appleTx({ productId: 'synthetic.energy.11' })],
      ['rejected:account_mismatch', appleTx({ appAccountToken: APPLE_TOKEN_B })],
      ['rejected:account_unbound', appleTx({ appAccountToken: null })],
      // was `expectedAppAccountToken: null`: the server UUID source is now the boundary's.
      ['rejected:account_unbound', appleTx(), { tokenFor: async () => '' }],
      ['rejected:account_unbound', appleTx(), { tokenFor: null }],
      ['rejected:transaction_identity_mismatch', appleTx({ originalTransactionId: 'synthetic-apple-tx-0' })],
      ['rejected:transaction_identity_mismatch', appleTx({ originalTransactionId: null })],
      // was `signatureVerified: false / 'true'`: the decoder itself reports failure.
      ['rejected:signature_unverified', null, { decoded: { ok: false, reason: 'jws_invalid' } }],
      ['rejected:signature_unverified', null, { decoded: { ok: 'true', payload: appleTx(), environment: 'Production' } }],
      ['rejected:invalid_token', appleTx({ transactionId: '' })],
      ['rejected:unknown_product', appleTx({ productId: 'synthetic.unknown' }), { productId: 'synthetic.unknown' }],
      ['unavailable', null, { decoded: { ok: false, reason: 'provider_unavailable' } }],
    ];
    for (const [expected, payload, o] of cases) {
      expect(outcome(await apple(payload, o)), `${expected} ${JSON.stringify(payload)}`).toBe(expected);
    }
  });

  it('SSV: signature + energy unit + HMAC claim purpose energy + owner = attempt = identity + unconsumed', async () => {
    const src = ok(await ssv());
    expect(src).toMatchObject({
      kind: 'ad_ssv', identityKey: A, ledgerSource: 'ad_reward', amount: 3, catalogKey: 'synthetic-unit-3',
      sourceRef: 'admob\0synthetic-ssv-tx-1', aliasRefs: ['synthetic-attempt-1'],
    });
    // reward_amount=999 / reward_item=energy are in every synthetic callback: the catalog decides.
    expect(src.amount).toBe(3);
    const claim = ssvClaim();
    const attempt = ssvAttempt();
    const cases: Array<[string, SsvOpts]> = [
      ['rejected:signature_unverified', { signature: false }],
      ['rejected:unit_not_allowed', { adUnit: 'ca-app-pub-3940256099942544/5224354917' }],
      ['rejected:unit_not_allowed', { adUnit: null }],
      ['rejected:claim_unverified', { claim: null }],
      ['rejected:claim_unverified', { claim: 'not-an-object' }],
      ['rejected:claim_purpose_mismatch', { claim: { ...claim, purpose: 'ritual' } }],
      ['rejected:owner_mismatch', { claim: { ...claim, owner: B } }],
      ['rejected:owner_mismatch', { attempt: { ...attempt, identityKey: B } }],
      ['rejected:owner_mismatch', { claim: { ...claim, attempt: 'synthetic-attempt-2' } }],
      ['rejected:owner_mismatch', { attempt: null }],
      ['rejected:attempt_consumed', { attempt: { ...attempt, consumed: true } }],
      ['rejected:invalid_token', { tx: ' ' }],
      ['rejected:invalid_verification', { tx: '' }],
    ];
    for (const [expected, o] of cases) {
      expect(outcome(await ssv(o)), `${expected} ${JSON.stringify(o)}`).toBe(expected);
    }
  });

  it('invalid amount from the catalog: null / 0 / negative / fraction / non-number / throwing', async () => {
    const withAmount = (amount: unknown): EnergyCatalog => ({ resolve: () => amount as number });
    const cases: Array<[unknown, string]> = [
      [null, 'rejected:unknown_product'],
      [0, 'rejected:invalid_amount'],
      [-3, 'rejected:invalid_amount'],
      [1.5, 'rejected:invalid_amount'],
      [Number.NaN, 'rejected:invalid_amount'],
      [Number.MAX_SAFE_INTEGER + 1, 'rejected:invalid_amount'],
      ['7', 'rejected:invalid_amount'],
    ];
    for (const [amount, expected] of cases) {
      expect(outcome(await play(playBody(), { catalog: withAmount(amount) }))).toBe(expected);
      expect(outcome(await apple(appleTx(), { catalog: withAmount(amount) }))).toBe(expected);
      const ssvExpected = expected === 'rejected:unknown_product' ? 'rejected:unit_not_allowed' : expected;
      expect(outcome(await ssv({ catalog: withAmount(amount) }))).toBe(ssvExpected);
    }
    const throwing: EnergyCatalog = { resolve: () => { throw new Error('boom'); } };
    expect(outcome(await play(playBody(), { catalog: throwing }))).toBe('unavailable');
  });

  it('catalog: production is empty (fail closed); energy ids must be disjoint from Premium / fortune / ritual / gem', async () => {
    expect(productionEnergyCatalog()).toBe(EMPTY_ENERGY_CATALOG);
    expect(outcome(await play(playBody(), { catalog: productionEnergyCatalog() }))).toBe('rejected:unknown_product');
    expect(outcome(await apple(appleTx(), { catalog: productionEnergyCatalog() }))).toBe('rejected:unknown_product');
    expect(outcome(await ssv({ catalog: productionEnergyCatalog() }))).toBe('rejected:unit_not_allowed');

    const other = { fortuneProductIds: ['synthetic.fortune.single'], ritualExtraUnitIds: ['synthetic-ritual-extra'], otherAdUnitIds: ['synthetic-gem-unit'] };
    const good = createEnergyCatalog({ play_purchase: { [PRODUCT]: 7 }, apple_purchase: { [PRODUCT]: 7 }, ad_ssv: { 'synthetic-unit-3': 3 } }, other);
    expect(good.resolve('play_purchase', PRODUCT)).toBe(7);
    expect(good.resolve('ad_ssv', PRODUCT)).toBeNull();
    const overlap = (entries: Parameters<typeof createEnergyCatalog>[0]) => {
      try {
        createEnergyCatalog(entries, other);
        return 'created';
      } catch (e) {
        return e instanceof EnergyCatalogConfigError ? e.reason : `other:${String(e)}`;
      }
    };
    expect(overlap({ play_purchase: { 'app.oracly.premium.monthly': 7 } })).toBe('catalog_overlap');
    expect(overlap({ apple_purchase: { 'app.oracly.premium.yearly': 7 } })).toBe('catalog_overlap');
    expect(overlap({ play_purchase: { 'synthetic.fortune.single': 7 } })).toBe('catalog_overlap');
    expect(overlap({ ad_ssv: { 'ca-app-pub-3940256099942544/5224354917': 3 } })).toBe('catalog_overlap');
    expect(overlap({ ad_ssv: { 'synthetic-ritual-extra': 3 } })).toBe('catalog_overlap');
    expect(overlap({ ad_ssv: { 'synthetic-gem-unit': 3 } })).toBe('catalog_overlap');
    expect(overlap({ play_purchase: { [PRODUCT]: 0 } })).toBe('invalid_amount');
    expect(overlap({ play_purchase: { [PRODUCT]: 1.5 } })).toBe('invalid_amount');
    expect(overlap({ play_purchase: { ' padded ': 7 } })).toBe('invalid_key');
  });
});

describe('D-206 ledger — double production guards', () => {
  it('same Play purchase under a different uid → source_owned_by_other (adapter already refuses the foreign tag)', async () => {
    const { store, ledger } = setup();
    await ledger.credit(ok(await playAs('A', playBody())));
    // The real tag check refuses B outright …
    expect(outcome(await playAs('B', playBody()))).toBe('rejected:account_mismatch');
    // … and even a purchase tagged for B with the same token cannot fund a second lot.
    const before = snapshot(store);
    const forB = ok(await playAs('B', playBody({ obfuscatedExternalAccountId: tagB, orderId: undefined })));
    expect(await code(ledger.credit(forB))).toBe('source_owned_by_other');
    expect(snapshot(store)).toBe(before);
    // Apple: same transaction for another account token.
    await ledger.credit(ok(await apple(appleTx())));
    const appleB = ok(await apple(appleTx({ appAccountToken: APPLE_TOKEN_B }), { identityKey: B }));
    expect(await code(ledger.credit(appleB))).toBe('source_owned_by_other');
  });

  it('same store order under a different token → source_alias_conflict (same or other uid)', async () => {
    const { store, ledger } = setup();
    const first = await ledger.credit(ok(await playAs('A', playBody())));
    expect(store.docs.get(`energySourceAliases/${aliasIdFor('play_purchase', `${PKG}\0GPA.synthetic-order-1`)}`))
      .toEqual({ schemaVersion: 1, lotId: first.lotId, kind: 'play_purchase', createdAtMs: expect.any(Number) });
    const before = snapshot(store);
    const otherToken = ok(await playAs('A', playBody(), { token: 'synthetic-play-token-2' }));
    expect(await code(ledger.credit(otherToken))).toBe('source_alias_conflict');
    const otherUid = ok(await playAs('B', playBody({ obfuscatedExternalAccountId: tagB }), { token: 'synthetic-play-token-3' }));
    expect(await code(ledger.credit(otherUid))).toBe('source_alias_conflict');
    expect(snapshot(store)).toBe(before);
    expect(await ledger.getBalance(A)).toMatchObject({ available: 7 });
  });

  it('repeated ad event: same transaction_id → created:false; same attempt, new transaction_id → alias conflict', async () => {
    const { store, ledger } = setup();
    const first = await ledger.credit(ok(await ssv()));
    expect(first.created).toBe(true);
    const before = snapshot(store);
    expect(await ledger.credit(ok(await ssv()))).toEqual({ lotId: first.lotId, created: false });
    expect(snapshot(store)).toBe(before);
    const replayedAttempt = ok(await ssv({ tx: 'synthetic-ssv-tx-2' }));
    expect(await code(ledger.credit(replayedAttempt))).toBe('source_alias_conflict');
    expect(snapshot(store)).toBe(before);
    expect(await ledger.getBalance(A)).toMatchObject({ available: 3, version: 1 });
  });

  it('store-consumed purchase: no lot → already_consumed; own lot → replay; foreign lot → source_owned_by_other', async () => {
    const { store, ledger } = setup();
    const consumed = ok(await playAs('A', playBody({ consumptionState: 1 })));
    expect(await code(ledger.credit(consumed))).toBe('already_consumed');
    expect(store.docs.size).toBe(0);
    const lot = await ledger.credit(ok(await playAs('A', playBody())));
    expect(await ledger.credit(consumed)).toEqual({ lotId: lot.lotId, created: false });
    const consumedB = ok(await playAs('B', playBody({ consumptionState: 1, obfuscatedExternalAccountId: tagB, orderId: undefined })));
    expect(await code(ledger.credit(consumedB))).toBe('source_owned_by_other');
  });

  it('raw store tokens / transaction ids / order ids / attempt ids are never written', async () => {
    const { store, ledger } = setup();
    await ledger.credit(ok(await play(playBody())));
    await ledger.credit(ok(await apple(appleTx())));
    await ledger.credit(ok(await ssv()));
    const r = await ledger.reserve({ identityKey: A, operationId: 'op-1', amount: 9 });
    await ledger.commit({ identityKey: A, reservationId: r.reservationId });
    const all = snapshot(store);
    for (const raw of ['synthetic-play-token-1', 'GPA.synthetic-order-1', 'synthetic-apple-tx-1', 'synthetic-ssv-tx-1', 'synthetic-attempt-1', APPLE_TOKEN_A, tagA, SUBJECT_A]) {
      expect(all).not.toContain(raw);
    }
    expect(store.docs.has(`energyLots/${lotIdFor('purchase', `play\0${PKG}\0synthetic-play-token-1`)}`)).toBe(true);
    for (const [path, doc] of store.docs) {
      if (path.startsWith('energySourceAliases/')) expect(Object.keys(doc).sort()).toEqual(['createdAtMs', 'kind', 'lotId', 'schemaVersion']);
    }
  });
});
