/**
 * D-207 — energy verifier output branding (PO D-207 §2) — LOCAL ONLY.
 *
 * Every store / SSV response here is SYNTHETIC and comes from an injected
 * FAKE (Play lookup, Apple JWS decoder, AdMob signature verifier, claim
 * verifier, attempt store). No Play / Apple / AdMob call, no Firestore, no
 * route. This proves the run-time brand + import boundary and the combined
 * decision tables; it is NOT evidence that a real verifier is wired.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { androidAccountTag } from '../src/billing/fortune-account-tag.js';
import { RitualRewardClaims } from '../src/ads/ritual-reward-claim.js';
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
  type BrandedPlayVerification,
  type PlayProductPurchaseLookupResult,
} from '../src/energy/verifiers/play-energy-verifier.js';
import {
  appleEnergyAllowedEnvironment,
  isBrandedAppleVerification,
  type AppleDecodedTransaction,
  type AppleEnergyEnvironmentPolicy,
  type BrandedAppleVerification,
} from '../src/energy/verifiers/apple-energy-verifier.js';
import {
  isBrandedSsvVerification,
  type BrandedSsvVerification,
  type EnergyRewardClaimVerifier,
} from '../src/energy/verifiers/ssv-energy-verifier.js';
// D-208: the injectable (TEST-branded) constructors come from the test-only entry point.
import {
  createAppleEnergyVerifier,
  createPlayEnergyVerifier,
  createSsvEnergyVerifier,
} from '../src/energy/verifiers/testing/energy-test-verifiers.js';

const SUBJECT_A = 'd207-subject-a';
const SUBJECT_B = 'd207-subject-b';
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
  return 'unavailable';
}
function ok(d: EnergySourceDecision): VerifiedEnergySource {
  if (!('ok' in d)) throw new Error(`expected ok, got ${outcome(d)}`);
  return d.ok;
}

// ---------------------------------------------------------------- FAKE boundaries

type Body = Record<string, unknown>;
const playBody = (over: Body = {}): Body => ({
  packageName: PKG,
  productId: PRODUCT,
  purchaseState: 0,
  consumptionState: 0,
  quantity: 1,
  orderId: 'GPA.d207-order-1',
  obfuscatedExternalAccountId: tagA,
  ...over,
});
type PlayOpts = { identityKey?: string; subject?: string; token?: string; result?: unknown; lookupThrows?: boolean };
async function play(body: unknown, o: PlayOpts = {}) {
  const lookups: unknown[] = [];
  const verifier = createPlayEnergyVerifier({
    lookup: {
      getProductPurchase: async (input) => {
        lookups.push(input);
        if (o.lookupThrows) throw new Error('synthetic_lookup_failure');
        return (o.result ?? { status: 'ok', body }) as PlayProductPurchaseLookupResult;
      },
    },
    packageName: PKG,
    catalog,
  });
  const r = await verifier.verify({
    identityKey: o.identityKey ?? A,
    authSubject: o.subject ?? SUBJECT_A,
    productId: PRODUCT,
    purchaseToken: o.token ?? 'd207-play-token-1',
  });
  return { ...r, lookups };
}
const playAs = (who: 'A' | 'B', body: Body, o: PlayOpts = {}) =>
  play(body, { identityKey: who === 'A' ? A : B, subject: who === 'A' ? SUBJECT_A : SUBJECT_B, ...o });

const appleTx = (over: Body = {}): Body => ({
  bundleId: BUNDLE,
  productId: PRODUCT,
  transactionId: 'd207-apple-tx-1',
  originalTransactionId: 'd207-apple-tx-1',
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
  environment?: unknown;
  policy?: AppleEnergyEnvironmentPolicy;
  tokenFor?: (identityKey: string) => Promise<string>;
};
async function apple(payload: unknown, o: AppleOpts = {}) {
  const tokenCalls: string[] = [];
  const verifier = createAppleEnergyVerifier({
    decoder: {
      decode: async () =>
        (o.decoded ?? { ok: true, payload, environment: o.environment ?? 'Production' }) as AppleDecodedTransaction,
    },
    bundleId: BUNDLE,
    environmentPolicy: o.policy ?? { appEnv: 'production', applePreferEnvironment: 'Production' },
    appleAccountTokenFor: async (id: string) => {
      tokenCalls.push(id);
      return o.tokenFor ? o.tokenFor(id) : id === A ? APPLE_TOKEN_A : APPLE_TOKEN_B;
    },
    catalog,
  });
  const r = await verifier.verify({ identityKey: o.identityKey ?? A, productId: PRODUCT, signedTransaction: 'd207.signed.jws' });
  return { ...r, tokenCalls };
}

type SsvOpts = {
  tx?: string;
  claim?: unknown;
  attempt?: unknown;
  signature?: boolean;
  claimVerifier?: EnergyRewardClaimVerifier;
  customData?: string;
};
const energyClaim = (owner = A) => ({ purpose: 'energy', owner, attempt: 'd207-attempt-1' });
const energyAttempt = (identityKey = A) => ({ id: 'd207-attempt-1', identityKey, consumed: false });
async function ssv(o: SsvOpts = {}) {
  const verifier = createSsvEnergyVerifier({
    signatureVerifier: { verify: async () => o.signature ?? true },
    claimVerifier: o.claimVerifier ?? { verify: () => ('claim' in o ? o.claim : energyClaim()) },
    attempts: { load: async () => ('attempt' in o ? o.attempt : energyAttempt()) },
    nowMs: () => NOW,
    catalog,
  });
  const rawUrl = `/v1/ads/energy-ssv?ad_network=synthetic&ad_unit=synthetic-unit-3&custom_data=${o.customData ?? 'd207-claim'}`
    + `&reward_amount=999&reward_item=energy&timestamp=1&transaction_id=${o.tx ?? 'd207-ssv-tx-1'}&signature=synthetic&key_id=1`;
  return verifier.verify({ rawUrl });
}

// ---------------------------------------------------------------- tests

describe('D-207 run-time brand — copies of verifier output are refused', () => {
  it('Play / Apple / SSV: plain, spread, structuredClone, Object.create, Proxy, JSON round-trip → unverified_input, 0 writes', async () => {
    const { store, ledger } = setup();
    const p = await play(playBody());
    const a = await apple(appleTx());
    const s = await ssv();
    const realPlay = p.verification!;
    const realApple = a.verification!;
    const realSsv = s.verification!;
    expect(isBrandedPlayVerification(realPlay)).toBe(true);
    expect(isBrandedAppleVerification(realApple)).toBe(true);
    expect(isBrandedSsvVerification(realSsv)).toBe(true);
    for (const real of [realPlay, realApple, realSsv]) {
      expect(Object.isFrozen(real)).toBe(true);
      expect(() => { (real as unknown as { identityKey: string }).identityKey = B; }).toThrow();
    }
    expect(Object.isFrozen(realSsv.claim)).toBe(true);
    expect(Object.isFrozen(realSsv.attempt)).toBe(true);
    // A brand is per boundary: a Play brand is not an Apple / SSV brand.
    expect(isBrandedAppleVerification(realPlay)).toBe(false);
    expect(isBrandedSsvVerification(realApple)).toBe(false);

    const copies = (real: object): unknown[] => [
      { ...real },
      Object.assign({}, real),
      structuredClone(real),
      Object.create(real),
      new Proxy(real, {}),
      JSON.parse(JSON.stringify(real)),
      null,
      undefined,
    ];
    const plainPlay = {
      identityKey: A, lookupPackageName: PKG, lookupProductId: PRODUCT, purchaseToken: 'd207-play-token-1',
      packageName: PKG, productId: PRODUCT, purchaseState: 0, consumptionState: 0, quantity: 1,
      orderId: 'GPA.d207-order-1', obfuscatedExternalAccountId: tagA,
    };
    const plainApple = {
      identityKey: A, lookupBundleId: BUNDLE, lookupProductId: PRODUCT, environment: 'Production',
      allowedEnvironment: 'Production', serverAppAccountToken: APPLE_TOKEN_A, ...appleTx(),
    };
    const plainSsv = {
      signatureVerified: true, claimVerified: true, transactionId: 'd207-ssv-tx-1', adUnit: 'synthetic-unit-3',
      claim: energyClaim(), attempt: energyAttempt(),
    };
    const playCtx = { identityKey: A, authSubject: SUBJECT_A, catalog };
    for (const fake of [plainPlay, ...copies(realPlay), realApple, realSsv]) {
      const d = fromPlayVerification(fake as BrandedPlayVerification, playCtx);
      expect(outcome(d)).toBe('rejected:unverified_input');
    }
    for (const fake of [plainApple, ...copies(realApple), realPlay, realSsv]) {
      expect(outcome(fromAppleVerification(fake as BrandedAppleVerification, { identityKey: A, catalog }))).toBe('rejected:unverified_input');
    }
    for (const fake of [plainSsv, ...copies(realSsv), realPlay, realApple]) {
      expect(outcome(fromAdSsv(fake as BrandedSsvVerification, { catalog }))).toBe('rejected:unverified_input');
    }
    expect(store.docs.size).toBe(0);
    // The genuine outputs still mint (and only for the identity they were verified for).
    expect(outcome(fromPlayVerification(realPlay, playCtx))).toBe('ok');
    expect(outcome(fromPlayVerification(realPlay, { identityKey: B, authSubject: SUBJECT_B, catalog }))).toBe('rejected:invalid_identity');
    expect(outcome(fromAppleVerification(realApple, { identityKey: B, catalog }))).toBe('rejected:invalid_identity');
    // A caller-supplied tag / token in the context is not an input: it is ignored.
    const withTag = { identityKey: B, authSubject: SUBJECT_B, catalog, expectedAccountTag: tagA } as never;
    expect(outcome(fromPlayVerification(realPlay, withTag))).toBe('rejected:invalid_identity');
    expect(store.docs.size).toBe(0);
  });

  it('fake verifier failure → refused, no branded output, nothing credited', async () => {
    const { store } = setup();
    const lookupDown = await play(playBody(), { lookupThrows: true });
    expect(outcome(lookupDown.decision)).toBe('unavailable');
    expect(lookupDown.verification).toBeNull();
    const notFound = await play(null, { result: { status: 'not_found' } });
    expect(outcome(notFound.decision)).toBe('unavailable');
    expect(notFound.verification).toBeNull();
    const gone = await play(null, { result: { status: 'not_found', httpStatus: 410 } });
    expect(outcome(gone.decision)).toBe('rejected:purchase_inactive');
    expect(gone.verification).toBeNull();
    const badJws = await apple(null, { decoded: { ok: false, reason: 'jws_invalid' } });
    expect(outcome(badJws.decision)).toBe('rejected:signature_unverified');
    expect(badJws.verification).toBeNull();
    expect(badJws.tokenCalls).toEqual([]);
    const envMismatch = await apple(null, { decoded: { ok: false, reason: 'environment_mismatch' } });
    expect(outcome(envMismatch.decision)).toBe('rejected:signature_unverified');
    const badSignature = await ssv({ signature: false });
    expect(outcome(badSignature.decision)).toBe('rejected:signature_unverified');
    expect(badSignature.verification).toBeNull();
    const claimThrows = await ssv({ claimVerifier: { verify: () => { throw new Error('synthetic'); } } });
    expect(outcome(claimThrows.decision)).toBe('rejected:claim_unverified');
    expect(claimThrows.verification).toBeNull();
    expect(store.docs.size).toBe(0);
  });

  it('boundary with fake service response → branded output → adapter → mint → credit', async () => {
    const { ledger } = setup();
    const p = await play(playBody());
    expect(p.lookups).toEqual([{ packageName: PKG, productId: PRODUCT, purchaseToken: 'd207-play-token-1' }]);
    const a = await apple(appleTx());
    expect(a.tokenCalls).toEqual([A]);
    const s = await ssv();
    for (const r of [p, a, s]) {
      const source = ok(r.decision);
      expect(isIssuedEnergySource(source)).toBe(true);
      expect(await ledger.credit(source)).toMatchObject({ created: true });
    }
    expect(await ledger.getBalance(A)).toMatchObject({ available: 7 + 7 + 3 });
  });
});

describe('D-207 combined evaluation — Play', () => {
  it('canonical package / product = the boundary lookup request; a present response field must match it', async () => {
    const cases: Array<[string, Body]> = [
      // absent in the response (ProductPurchase has no packageName) → bound by the lookup request
      ['ok', playBody({ packageName: undefined })],
      ['ok', playBody({ productId: undefined })],
      ['ok', playBody({ packageName: undefined, productId: undefined })],
      // present → must equal the request value
      ['rejected:package_mismatch', playBody({ packageName: 'app.other' })],
      ['rejected:package_mismatch', playBody({ packageName: null })],
      ['rejected:package_mismatch', playBody({ packageName: '' })],
      ['rejected:package_mismatch', playBody({ packageName: { value: PKG } })],
      ['rejected:product_mismatch', playBody({ productId: 'synthetic.energy.11' })],
      ['rejected:product_mismatch', playBody({ productId: null })],
      ['rejected:product_mismatch', playBody({ productId: ` ${PRODUCT}` })],
      ['rejected:product_mismatch', playBody({ productId: [PRODUCT] })],
    ];
    for (const [expected, body] of cases) {
      const { packageName, productId, ...rest } = body;
      const shaped = { ...rest, ...(packageName === undefined ? {} : { packageName }), ...(productId === undefined ? {} : { productId }) };
      const r = await play(shaped);
      expect(outcome(r.decision), JSON.stringify(shaped)).toBe(expected);
      if (expected === 'ok') {
        // the minted reference / catalog key come from the request, never from the response
        expect(ok(r.decision)).toMatchObject({ catalogKey: PRODUCT, sourceRef: `play\0${PKG}\0d207-play-token-1` });
        expect(r.verification).toMatchObject({ lookupPackageName: PKG, lookupProductId: PRODUCT });
        expect(r.lookups).toEqual([{ packageName: PKG, productId: PRODUCT, purchaseToken: 'd207-play-token-1' }]);
      }
    }
  });

  it('account tag is computed from the auth subject of the credited identity', async () => {
    expect(outcome((await play(playBody({ obfuscatedExternalAccountId: tagB }))).decision)).toBe('rejected:account_mismatch');
    expect(outcome((await play(playBody({ obfuscatedExternalAccountId: androidAccountTag(A)! }))).decision)).toBe('rejected:account_mismatch');
    // identity / subject pair that does not belong together
    expect(outcome((await play(playBody(), { identityKey: A, subject: SUBJECT_B })).decision)).toBe('rejected:invalid_identity');
    expect(outcome((await play(playBody({ obfuscatedExternalAccountId: tagB }), { identityKey: A, subject: SUBJECT_B })).decision))
      .toBe('rejected:invalid_identity');
    expect(outcome((await play(playBody(), { subject: ` ${SUBJECT_A}` })).decision)).toBe('rejected:invalid_identity');
    expect(outcome((await playAs('B', playBody({ obfuscatedExternalAccountId: tagB }))).decision)).toBe('ok');
  });

  it('purchaseType: no registered policy → any present value refused (fail closed)', async () => {
    for (const purchaseType of [0, 1, 2, 3, null, '0', 'test', { t: 0 }]) {
      expect(outcome((await play(playBody({ purchaseType }))).decision), String(purchaseType)).toBe('rejected:purchase_type_not_allowed');
    }
    // a pending test purchase is refused, not left pending
    expect(outcome((await play(playBody({ purchaseType: 0, purchaseState: 2 }))).decision)).toBe('rejected:purchase_type_not_allowed');
    expect(outcome((await play(playBody())).decision)).toBe('ok');
  });

  it('non-primitive response fields fail closed', async () => {
    expect(outcome((await play(playBody({ purchaseState: { v: 0 } }))).decision)).toBe('rejected:unknown_purchase_state');
    expect(outcome((await play(playBody({ quantity: [1] }))).decision)).toBe('rejected:multi_quantity_unsupported');
    expect(outcome((await play(playBody({ orderId: { id: 'x' } }))).decision)).toBe('rejected:invalid_verification');
    expect(outcome((await play(playBody({ obfuscatedExternalAccountId: [tagA] }))).decision)).toBe('rejected:account_unbound');
    expect(outcome((await play([playBody()])).decision)).toBe('rejected:invalid_verification');
  });
});

describe('D-207 combined evaluation — Apple environment + server token', () => {
  it('environment policy table (APPLE_IAP_ENVIRONMENT → applePreferEnvironment; fail closed)', () => {
    expect(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Production' })).toBe('Production');
    expect(appleEnergyAllowedEnvironment({ appEnv: 'staging', applePreferEnvironment: 'Production' })).toBe('Production');
    // D-208 (tightened): Sandbox / TestFlight only on the QA ledger, never on the production ledger.
    expect(appleEnergyAllowedEnvironment({ appEnv: 'staging', applePreferEnvironment: 'Sandbox' })).toBeNull();
    expect(appleEnergyAllowedEnvironment({ appEnv: 'development', applePreferEnvironment: 'Sandbox' })).toBeNull();
    expect(appleEnergyAllowedEnvironment({ appEnv: 'staging', applePreferEnvironment: 'Sandbox', ledgerTarget: 'production' })).toBeNull();
    expect(appleEnergyAllowedEnvironment({ appEnv: 'staging', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' })).toBe('Sandbox');
    expect(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' })).toBe('Sandbox');
    expect(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Sandbox', ledgerTarget: 'x' as never })).toBeNull();
    expect(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Sandbox' })).toBeNull();
    expect(appleEnergyAllowedEnvironment({ appEnv: 'production', applePreferEnvironment: 'Xcode' as never })).toBeNull();
    expect(appleEnergyAllowedEnvironment(null)).toBeNull();
  });

  it('Sandbox / fallback / unknown environment → environment_not_allowed', async () => {
    const prod: AppleEnergyEnvironmentPolicy = { appEnv: 'production', applePreferEnvironment: 'Production' };
    const qa: AppleEnergyEnvironmentPolicy = { appEnv: 'staging', applePreferEnvironment: 'Sandbox', ledgerTarget: 'qa' };
    const stagingSandbox: AppleEnergyEnvironmentPolicy = { appEnv: 'staging', applePreferEnvironment: 'Sandbox' };
    const prodSandbox: AppleEnergyEnvironmentPolicy = { appEnv: 'production', applePreferEnvironment: 'Sandbox' };
    const sandboxTx = appleTx({ environment: 'Sandbox' });
    const cases: Array<[string, Body, AppleOpts]> = [
      ['rejected:environment_not_allowed', sandboxTx, { policy: prod, environment: 'Sandbox' }],
      ['rejected:environment_not_allowed', appleTx(), { policy: qa, environment: 'Production' }],
      ['ok', sandboxTx, { policy: qa, environment: 'Sandbox' }],
      // D-208 (tightened): Sandbox on the production ledger is refused even on staging.
      ['rejected:environment_not_allowed', sandboxTx, { policy: stagingSandbox, environment: 'Sandbox' }],
      ['rejected:environment_not_allowed', sandboxTx, { policy: prodSandbox, environment: 'Sandbox' }],
      ['rejected:environment_not_allowed', appleTx(), { policy: prodSandbox, environment: 'Production' }],
      ['rejected:environment_not_allowed', appleTx({ environment: 'Xcode' }), { policy: prod, environment: 'Xcode' }],
      ['rejected:environment_not_allowed', appleTx(), { policy: prod, environment: undefined as never }],
      // verified environment and signed payload field disagree
      ['rejected:environment_not_allowed', sandboxTx, { policy: prod, environment: 'Production' }],
      ['ok', appleTx(), { policy: prod, environment: 'Production' }],
    ];
    for (const [expected, payload, o] of cases) {
      const decoded = { ok: true, payload, environment: 'environment' in o ? o.environment : 'Production' };
      expect(outcome((await apple(payload, { ...o, decoded })).decision), JSON.stringify([payload.environment, o])).toBe(expected);
    }
  });

  it('appAccountToken must equal the server UUID of the same identity; token source failure → unavailable', async () => {
    expect(outcome((await apple(appleTx({ appAccountToken: APPLE_TOKEN_B }))).decision)).toBe('rejected:account_mismatch');
    const forB = await apple(appleTx({ appAccountToken: APPLE_TOKEN_A }), { identityKey: B });
    expect(forB.tokenCalls).toEqual([B]);
    expect(outcome(forB.decision)).toBe('rejected:account_mismatch');
    expect(outcome((await apple(appleTx(), { tokenFor: async () => 'not-a-uuid' })).decision)).toBe('rejected:account_unbound');
    const down = await apple(appleTx(), { tokenFor: async () => { throw new Error('synthetic'); } });
    expect(outcome(down.decision)).toBe('unavailable');
    expect(down.verification).toBeNull();
    expect(outcome((await apple(null, { decoded: { ok: false, reason: 'provider_unavailable' } })).decision)).toBe('unavailable');
  });
});

describe('D-207 combined evaluation — SSV', () => {
  it('purpose ritual (real RitualRewardClaims HMAC) → claim_purpose_mismatch; owner / attempt mismatch → owner_mismatch', async () => {
    const claims = new RitualRewardClaims('d207-synthetic-claim-secret-not-a-real-secret');
    const issued = claims.issue({ owner: A, kind: 'coffee', attempt: 'a'.repeat(24) }, NOW);
    const ritual = await ssv({
      customData: issued.customData,
      claimVerifier: { verify: (customData, nowMs) => claims.verify(customData, nowMs) },
      attempt: { id: 'a'.repeat(24), identityKey: A, consumed: false },
    });
    expect(outcome(ritual.decision)).toBe('rejected:claim_purpose_mismatch');
    // tampered claim token → HMAC fails → no branded output
    const tampered = await ssv({
      customData: `${issued.customData}x`,
      claimVerifier: { verify: (customData, nowMs) => claims.verify(customData, nowMs) },
    });
    expect(outcome(tampered.decision)).toBe('rejected:claim_unverified');
    expect(tampered.verification).toBeNull();
    expect(outcome((await ssv({ claim: energyClaim(B) })).decision)).toBe('rejected:owner_mismatch');
    expect(outcome((await ssv({ attempt: energyAttempt(B) })).decision)).toBe('rejected:owner_mismatch');
    expect(outcome((await ssv({ claim: { ...energyClaim(), owner: { id: A } } })).decision)).toBe('rejected:owner_mismatch');
    expect(outcome((await ssv({ attempt: null })).decision)).toBe('rejected:owner_mismatch');
    expect(outcome((await ssv({ claim: { ...energyClaim(), attempt: 7 } })).decision)).toBe('rejected:owner_mismatch');
    expect(outcome((await ssv({ attempt: { ...energyAttempt(), consumed: 'false' } })).decision)).toBe('rejected:attempt_consumed');
    expect(outcome((await ssv()).decision)).toBe('ok');
  });
});

describe('D-207 alias / double-gain regression through the boundaries', () => {
  it('Play order alias, SSV attempt alias, Apple foreign owner, idempotent replay', async () => {
    const { store, ledger } = setup();
    const first = await ledger.credit(ok((await play(playBody())).decision));
    expect(first.created).toBe(true);
    expect(await ledger.credit(ok((await play(playBody())).decision))).toEqual({ lotId: first.lotId, created: false });
    const before = snapshot(store);
    expect(await code(ledger.credit(ok((await play(playBody(), { token: 'd207-play-token-2' })).decision)))).toBe('source_alias_conflict');
    expect(await code(ledger.credit(ok((await playAs('B', playBody({ obfuscatedExternalAccountId: tagB }), { token: 'd207-play-token-3' })).decision))))
      .toBe('source_alias_conflict');
    expect(snapshot(store)).toBe(before);
    await ledger.credit(ok((await ssv()).decision));
    const afterSsv = snapshot(store);
    expect(await code(ledger.credit(ok((await ssv({ tx: 'd207-ssv-tx-2' })).decision)))).toBe('source_alias_conflict');
    expect(snapshot(store)).toBe(afterSsv);
    await ledger.credit(ok((await apple(appleTx())).decision));
    const appleB = ok((await apple(appleTx({ appAccountToken: APPLE_TOKEN_B }), { identityKey: B })).decision);
    expect(await code(ledger.credit(appleB))).toBe('source_owned_by_other');
    expect(await ledger.getBalance(A)).toMatchObject({ available: 7 + 3 + 7 });
    expect(await ledger.getBalance(B)).toMatchObject({ available: 0 });
  });

  it('production catalog stays empty', async () => {
    expect(productionEnergyCatalog()).toBe(EMPTY_ENERGY_CATALOG);
    for (const kind of ['play_purchase', 'apple_purchase', 'ad_ssv'] as const) {
      for (const key of [PRODUCT, 'synthetic-unit-3', 'app.oracly.premium.monthly']) {
        expect(productionEnergyCatalog().resolve(kind, key)).toBeNull();
      }
    }
  });
});

describe('D-207 static import boundary', () => {
  const energyDir = new URL('../src/energy/', import.meta.url);
  const verifierDir = new URL('../src/energy/verifiers/', import.meta.url);
  const read = (url: URL) => readFileSync(url, 'utf8');
  // D-208 (tightened): two module-private registries per boundary (production / test),
  // one shared add site in the module-private core, production + test constructors.
  const VERIFIERS = {
    'apple-energy-verifier.ts': {
      adapter: 'fromAppleVerification',
      functions: [
        'appleEnergyAllowedEnvironment', 'appleVerificationProvenance', 'createAppleEnergyVerifier',
        'createProductionAppleEnergyVerifier', 'isBrandedAppleVerification',
      ],
    },
    'play-energy-verifier.ts': {
      adapter: 'fromPlayVerification',
      functions: ['createPlayEnergyVerifier', 'createProductionPlayEnergyVerifier', 'isBrandedPlayVerification', 'playVerificationProvenance'],
    },
    'ssv-energy-verifier.ts': {
      adapter: 'fromAdSsv',
      functions: ['createProductionSsvEnergyVerifier', 'createSsvEnergyVerifier', 'isBrandedSsvVerification', 'ssvVerificationProvenance'],
    },
  } as const;
  const ADAPTERS = /\b(fromPlayVerification|fromAppleVerification|fromAdSsv)\b/;

  it('(a) brand registries and brand creation are module-private; one add site per boundary', () => {
    expect(readdirSync(verifierDir).sort()).toEqual(
      [...Object.keys(VERIFIERS), 'energy-ledger-target.ts', 'production-energy-verifiers.ts', 'testing'].sort(),
    );
    for (const file of Object.keys(VERIFIERS)) {
      const source = read(new URL(file, verifierDir));
      expect(source, file).toMatch(/^const productionBranded = new WeakSet<object>\(\);$/m);
      expect(source, file).toMatch(/^const testBranded = new WeakSet<object>\(\);$/m);
      expect(source.match(/new WeakSet/g), file).toHaveLength(2);
      expect(source.match(/\.add\(/g), file).toHaveLength(1);
      expect(source.match(/^ {6}brand\.add\(verification\);$/gm), file).toHaveLength(1);
      expect(source, file).not.toMatch(/(productionBranded|testBranded)\.add\(/);
      // the production registry is passed to the core exactly once (production constructor)
      expect(source.match(/^ {4}productionBranded,$/gm), file).toHaveLength(1);
      expect(source.match(/^ {4}testBranded,$/gm), file).toHaveLength(1);
      expect(source, file).not.toMatch(/export\s+(const|let|var)\s+(branded|productionBranded|testBranded)\b/);
      expect(source, file).not.toMatch(/export\s*\{/);
      expect(source, file).not.toMatch(/export\s+default/);
      expect(source, file).not.toMatch(/export\s*\*/);
      expect(source, file).not.toMatch(/mintVerifiedEnergySource|issued\.add/);
      expect(source.includes('\r\n'), `${file} must use LF`).toBe(false);
    }
    const self = read(new URL('energy-source.ts', energyDir));
    expect(self.match(/new WeakSet/g)).toHaveLength(1);
    expect(self).not.toMatch(/branded\.add|export\s+(const|let|var)\s+issued\b/);
  });

  it('(b) adapters are imported only by their boundary module', () => {
    for (const [file, spec] of Object.entries(VERIFIERS)) {
      const source = read(new URL(file, verifierDir));
      const imported = [...source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\.\/energy-source\.js'/g)].map((m) => m[1]).join(',');
      const names = imported.split(',').map((s) => s.trim()).filter((s) => ADAPTERS.test(s));
      expect(names, file).toEqual([spec.adapter]);
      for (const other of ['fromPlayVerification', 'fromAppleVerification', 'fromAdSsv'].filter((n) => n !== spec.adapter)) {
        expect(source, `${file} must not reference ${other}`).not.toContain(other);
      }
    }
    const energyFiles = readdirSync(energyDir).filter((f) => f.endsWith('.ts') && f !== 'energy-source.ts');
    expect(energyFiles.length).toBeGreaterThanOrEqual(6);
    for (const file of energyFiles) {
      expect(read(new URL(file, energyDir)), file).not.toMatch(ADAPTERS);
    }
    const consumers = [
      '../src/server.ts',
      '../src/index.ts',
      '../src/routes/billing.ts',
      '../src/routes/ritual-reward-ssv.ts',
      '../src/billing/fortune-pack-service.ts',
      '../src/account/account-deletion.ts',
    ];
    for (const file of consumers) {
      const source = read(new URL(file, import.meta.url));
      expect(source, file).not.toMatch(ADAPTERS);
      expect(source, file).not.toMatch(/energy\/verifiers\//);
    }
  });

  it('(c) no general-purpose brand helper is exported', () => {
    for (const [file, spec] of Object.entries(VERIFIERS)) {
      const source = read(new URL(file, verifierDir));
      const fns = [...source.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]).sort();
      expect(fns, file).toEqual([...spec.functions].sort());
      expect([...source.matchAll(/export\s+(?:const|let|var|class)\s+(\w+)/g)].map((m) => m[1]), file).toEqual([]);
      expect(source, file).not.toMatch(/export[^\n]*\b(brandForTest|forTest|unsafe|mint)\w*/i);
    }
    const self = read(new URL('energy-source.ts', energyDir));
    const selfFns = [...self.matchAll(/export\s+(?:async\s+)?function\s+(\w+)/g)].map((m) => m[1]).sort();
    expect(selfFns).toEqual(['fromAdSsv', 'fromAppleVerification', 'fromPlayVerification', 'isIssuedEnergySource']);
    // the adapters' input types no longer carry plain verification booleans
    const selfCode = self.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    expect(selfCode).not.toMatch(/signatureVerified|claimVerified|expectedAccountTag|expectedAppAccountToken/);
  });
});
