/**
 * D-206 — verified energy sources (security contract, PO §3).
 *
 * `FirestoreEnergyLedger.credit` accepts ONLY a `VerifiedEnergySource` that
 * was minted in THIS module. Minting is module-private: the issued objects
 * are frozen and recorded in a module-private `WeakSet`, and the ledger checks
 * membership at run time (`isIssuedEnergySource`). A hand-built object, a
 * spread / `Object.assign` copy, a Proxy or an `as` cast is not in the set
 * and is refused with `invalid_source` — the type brand alone is not trusted.
 *
 * The three adapters are pure (no I/O). Each one evaluates a store / SSV
 * verification RESULT produced by server-side verification together with
 * server-side context (auth identity, configured package / bundle, the
 * server-derived account tag, the energy catalog):
 *  - purchase state, verified store transaction, user ownership and catalog
 *    match are evaluated together;
 *  - `obfuscatedExternalAccountId` / `appAccountToken` are an ownership check
 *    only, never proof of payment;
 *  - the amount comes only from the energy catalog (never from the client,
 *    never from the SSV `reward_amount` / `reward_item`);
 *  - the canonical reference is name-spaced per store and app; raw tokens
 *    only live in memory and the ledger stores their hash only.
 *
 * D-207 — branded verifier outputs. The adapters accept ONLY a verification
 * object produced by the matching boundary module in `./verifiers/`
 * (`isBrandedPlayVerification` / `isBrandedAppleVerification` /
 * `isBrandedSsvVerification` — a module-private `WeakSet` per boundary,
 * checked at run time). A plain object, spread / clone / `Object.create` /
 * Proxy / JSON round-trip copy is refused with `unverified_input`. There are
 * no plain `signatureVerified` / `claimVerified` booleans any more: a branded
 * object exists only after the boundary's signature / claim verification.
 * The adapters are imported only by the boundary modules (static test).
 *
 * D-208 — provenance. A branded verification is either PRODUCTION-branded
 * (only the config-built production boundary constructors; real Play API /
 * JWS verifier / AdMob verifier, nothing injectable) or TEST-branded (the
 * injectable constructors used by tests). The brand alone is not proof of a
 * real provider check:
 *  - a TEST-branded verification is refused with `test_verifier_not_allowed`
 *    unless the process is the local test runner (`energyTestContextActive`:
 *    not on Cloud Run, unlocked app environment, vitest runner flag);
 *  - a PRODUCTION-branded verification is always evaluated against the
 *    production energy catalog — a caller-supplied `ctx.catalog` is ignored.
 *
 * Still PARTIAL: no route is wired, no live store / SSV call happens here and
 * the production catalog stays empty.
 */
import { identityKeyFromSubject } from '../auth/identity.js';
import { androidAccountTag, matchStoreAccount } from '../billing/fortune-account-tag.js';
import { productionEnergyCatalog, type EnergyCatalog, type EnergySourceKind } from './energy-catalog.js';
import { MAX_IDENTITY_KEY_LENGTH, MAX_SOURCE_REF_LENGTH, type EnergySource } from './energy-ledger-model.js';
import {
  appleVerificationProvenance,
  isBrandedAppleVerification,
  type BrandedAppleVerification,
} from './verifiers/apple-energy-verifier.js';
import {
  isBrandedPlayVerification,
  playVerificationProvenance,
  type BrandedPlayVerification,
} from './verifiers/play-energy-verifier.js';
import {
  isBrandedSsvVerification,
  ssvVerificationProvenance,
  type BrandedSsvVerification,
} from './verifiers/ssv-energy-verifier.js';

declare const verifiedEnergySourceBrand: unique symbol;

export type VerifiedEnergySource = {
  readonly kind: EnergySourceKind;
  /** Server auth identity the source was verified for. */
  readonly identityKey: string;
  readonly ledgerSource: EnergySource;
  /** Canonical, name-spaced store / SSV reference (hashed before storage). */
  readonly sourceRef: string;
  /** Other identifiers of the same store event (Play orderId, SSV attempt). */
  readonly aliasRefs: readonly string[];
  /** Catalog output. */
  readonly amount: number;
  readonly catalogKey: string;
  /**
   * The store already reports the purchase consumed: only a replay of an
   * existing lot of the same owner is accepted (`already_consumed` otherwise).
   */
  readonly replayOnly: boolean;
  readonly [verifiedEnergySourceBrand]: true;
};

export type EnergySourceRejectReason =
  | 'unverified_input'
  | 'invalid_identity'
  | 'invalid_verification'
  | 'invalid_token'
  | 'package_mismatch'
  | 'bundle_mismatch'
  | 'product_mismatch'
  | 'purchase_inactive'
  | 'unknown_purchase_state'
  | 'multi_quantity_unsupported'
  | 'purchase_type_not_allowed'
  | 'environment_not_allowed'
  | 'revoked'
  | 'not_consumable'
  | 'ownership_mismatch'
  | 'transaction_identity_mismatch'
  | 'account_unbound'
  | 'account_mismatch'
  | 'unknown_product'
  | 'invalid_amount'
  | 'signature_unverified'
  | 'unit_not_allowed'
  | 'claim_unverified'
  | 'claim_purpose_mismatch'
  | 'owner_mismatch'
  | 'attempt_consumed'
  | 'test_verifier_not_allowed';

export type EnergySourceDecision =
  | { ok: VerifiedEnergySource }
  | { rejected: true; reason: EnergySourceRejectReason }
  | { pending: true; reason: string }
  | { unavailable: true; reason: string };

const issued = new WeakSet<object>();

export function isIssuedEnergySource(value: unknown): value is VerifiedEnergySource {
  return typeof value === 'object' && value !== null && issued.has(value);
}

type MintFields = {
  kind: EnergySourceKind;
  identityKey: string;
  sourceRef: string;
  aliasRefs: string[];
  amount: number;
  catalogKey: string;
  replayOnly: boolean;
};

const LEDGER_SOURCE: Readonly<Record<EnergySourceKind, EnergySource>> = Object.freeze({
  play_purchase: 'purchase',
  apple_purchase: 'purchase',
  ad_ssv: 'ad_reward',
});

/** Module-private: never exported, never re-exported. */
function mintVerifiedEnergySource(fields: MintFields): VerifiedEnergySource {
  const source = Object.freeze({
    kind: fields.kind,
    identityKey: fields.identityKey,
    ledgerSource: LEDGER_SOURCE[fields.kind],
    sourceRef: fields.sourceRef,
    aliasRefs: Object.freeze([...fields.aliasRefs]),
    amount: fields.amount,
    catalogKey: fields.catalogKey,
    replayOnly: fields.replayOnly,
  });
  issued.add(source);
  return source as unknown as VerifiedEnergySource;
}

// ---------------------------------------------------------------- shared checks

const reject = (reason: EnergySourceRejectReason): EnergySourceDecision => ({ rejected: true, reason });

/** Same names `config.ts` treats as locked (production / staging). */
const LOCKED_APP_ENV_NAMES = new Set(['production', 'prod', 'staging', 'stage']);

/**
 * D-208 — the local test runner context, read from the PROCESS environment
 * (never from a caller-supplied config object). All three must hold:
 *  - not on Cloud Run (`K_SERVICE` empty — Cloud Run always sets it);
 *  - the app environment (`APP_ENV ?? NODE_ENV`, as `loadConfig` reads it)
 *    is not a locked name;
 *  - the vitest runner flag (`VITEST === 'true'`, set by the test runner).
 * Production (and the Play QA service, which is locked) never satisfies it.
 */
function energyTestContextActive(): boolean {
  const env = process.env;
  if ((env.K_SERVICE ?? '').trim() !== '') return false;
  const appEnv = (env.APP_ENV ?? env.NODE_ENV ?? '').trim().toLowerCase();
  if (LOCKED_APP_ENV_NAMES.has(appEnv)) return false;
  return env.VITEST === 'true';
}

type Provenance = 'production' | 'test' | null;

/**
 * Production provenance → the production catalog (caller catalog ignored);
 * test provenance → only inside the test runner context, with its catalog.
 */
function catalogFor(provenance: Provenance, callerCatalog: EnergyCatalog | undefined): { catalog: EnergyCatalog | undefined } | EnergySourceDecision {
  if (provenance === 'production') return { catalog: productionEnergyCatalog() };
  if (provenance === 'test' && energyTestContextActive()) return { catalog: callerCatalog };
  return reject(provenance === 'test' ? 'test_verifier_not_allowed' : 'unverified_input');
}

function cleanIdentity(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IDENTITY_KEY_LENGTH) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

/** Store token / transaction id: trimmed, 1..512, no NUL. */
function cleanToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SOURCE_REF_LENGTH || trimmed.includes('\0')) return null;
  return trimmed;
}

/** Server-configured app id / product id / ad unit: exact, 1..512, no NUL. */
function cleanKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SOURCE_REF_LENGTH) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

function resolveAmount(
  catalog: EnergyCatalog | undefined,
  kind: EnergySourceKind,
  key: string,
  missing: EnergySourceRejectReason,
): { amount: number } | EnergySourceDecision {
  if (!catalog) return { unavailable: true, reason: 'catalog_unavailable' };
  let amount: unknown;
  try {
    amount = catalog.resolve(kind, key);
  } catch {
    return { unavailable: true, reason: 'catalog_unavailable' };
  }
  if (amount === null || amount === undefined) return reject(missing);
  if (typeof amount !== 'number' || !Number.isSafeInteger(amount) || amount < 1) return reject('invalid_amount');
  return { amount };
}

// ---------------------------------------------------------------- Google Play

export type PlayEnergyContext = {
  /** Server auth identity of the request. */
  identityKey: string;
  /**
   * Server auth subject (Firebase uid) of the same request. The identity must
   * derive from it (`identityKeyFromSubject`) and the expected account tag is
   * computed HERE from it (`androidAccountTag`, the value `/v1/billing/
   * account-tag` hands the client) — no caller-supplied tag is accepted.
   */
  authSubject: string;
  /** Used for TEST-branded input only; production input uses the production catalog. */
  catalog?: EnergyCatalog;
};

/**
 * Play ProductPurchase read by `verifiers/play-energy-verifier.ts`.
 * Package, product, purchase state, consumption, quantity, purchase type and
 * the account tag are evaluated together. Play `purchaseType` (0 test,
 * 1 promo, 2 rewarded):
 *  - production ledger: any present value is refused (fail closed); only a
 *    regular purchase (field absent) is accepted;
 *  - QA ledger (D-208, `energy-ledger-target.ts`): ONLY a license-test
 *    purchase (`purchaseType === 0`) is accepted; a regular / promo /
 *    rewarded purchase is refused so real money never lands in the QA ledger.
 */
export function fromPlayVerification(v: BrandedPlayVerification, ctx: PlayEnergyContext): EnergySourceDecision {
  if (!isBrandedPlayVerification(v)) return reject('unverified_input');
  const scope = catalogFor(playVerificationProvenance(v), ctx?.catalog);
  if (!('catalog' in scope)) return scope;
  const identityKey = cleanIdentity(ctx?.identityKey);
  if (!identityKey || v.identityKey !== identityKey) return reject('invalid_identity');
  const subject = cleanIdentity(ctx.authSubject);
  if (!subject || identityKeyFromSubject(subject) !== identityKey) return reject('invalid_identity');
  const packageName = cleanKey(v.lookupPackageName);
  const productId = cleanKey(v.lookupProductId);
  if (!packageName || !productId) return { unavailable: true, reason: 'store_app_unconfigured' };
  const token = cleanToken(v.purchaseToken);
  if (!token) return reject('invalid_token');
  // D-207: the canonical package / product are the boundary's OWN lookup
  // request values (server-side; ProductPurchase has no packageName and
  // productId "may not be present"). A response field that IS present (any
  // value, null included) must equal the request value.
  if (v.packageName !== undefined && v.packageName !== packageName) return reject('package_mismatch');
  if (v.productId !== undefined && v.productId !== productId) return reject('product_mismatch');
  if (v.ledgerTarget === 'qa') {
    if (v.purchaseType !== 0) return reject('purchase_type_not_allowed');
  } else if (v.ledgerTarget !== 'production' || v.purchaseType !== undefined) {
    return reject('purchase_type_not_allowed');
  }
  if (v.purchaseState === 2) return { pending: true, reason: 'product_pending' };
  if (v.purchaseState === 1) return reject('purchase_inactive');
  if (v.purchaseState !== 0) return reject('unknown_purchase_state');
  if (v.quantity !== undefined && v.quantity !== 1) return reject('multi_quantity_unsupported');
  if (v.consumptionState !== 0 && v.consumptionState !== 1) return reject('invalid_verification');
  const external = typeof v.obfuscatedExternalAccountId === 'string' ? v.obfuscatedExternalAccountId : null;
  const binding = matchStoreAccount('android', external, androidAccountTag(subject));
  if (binding !== 'match') return reject(binding === 'unbound' ? 'account_unbound' : 'account_mismatch');
  const aliasRefs: string[] = [];
  if (v.orderId !== undefined && v.orderId !== null) {
    const orderId = cleanToken(v.orderId);
    if (!orderId) return reject('invalid_verification');
    aliasRefs.push(`${packageName}\0${orderId}`);
  }
  const resolved = resolveAmount(scope.catalog, 'play_purchase', productId, 'unknown_product');
  if (!('amount' in resolved)) return resolved;
  return {
    ok: mintVerifiedEnergySource({
      kind: 'play_purchase',
      identityKey,
      sourceRef: `play\0${packageName}\0${token}`,
      aliasRefs,
      amount: resolved.amount,
      catalogKey: productId,
      replayOnly: v.consumptionState === 1,
    }),
  };
}

// ---------------------------------------------------------------- Apple

export type AppleEnergyContext = {
  identityKey: string;
  /** Used for TEST-branded input only; production input uses the production catalog. */
  catalog?: EnergyCatalog;
};

/**
 * Signature-verified App Store transaction decoded by
 * `verifiers/apple-energy-verifier.ts`. The verified environment must equal
 * the environment allowed by the boundary's policy (null → refused), the
 * signed `environment` field (when present) must agree, and the
 * `appAccountToken` must equal the server UUID the boundary loaded for this
 * identity.
 */
export function fromAppleVerification(v: BrandedAppleVerification, ctx: AppleEnergyContext): EnergySourceDecision {
  if (!isBrandedAppleVerification(v)) return reject('unverified_input');
  const scope = catalogFor(appleVerificationProvenance(v), ctx?.catalog);
  if (!('catalog' in scope)) return scope;
  const identityKey = cleanIdentity(ctx?.identityKey);
  if (!identityKey || v.identityKey !== identityKey) return reject('invalid_identity');
  const bundleId = cleanKey(v.lookupBundleId);
  const productId = cleanKey(v.lookupProductId);
  if (!bundleId || !productId) return { unavailable: true, reason: 'store_app_unconfigured' };
  if (v.allowedEnvironment !== 'Production' && v.allowedEnvironment !== 'Sandbox') return reject('environment_not_allowed');
  if (v.environment !== v.allowedEnvironment) return reject('environment_not_allowed');
  if (v.signedEnvironment !== undefined && v.signedEnvironment !== v.environment) return reject('environment_not_allowed');
  if (v.bundleId !== bundleId) return reject('bundle_mismatch');
  if (v.productId !== productId) return reject('product_mismatch');
  const transactionId = cleanToken(v.transactionId);
  if (!transactionId) return reject('invalid_token');
  if (v.revocationDate != null) return reject('revoked');
  if (v.type !== 'Consumable') return reject('not_consumable');
  if (v.inAppOwnershipType !== 'PURCHASED') return reject('ownership_mismatch');
  if (cleanToken(v.originalTransactionId) !== transactionId) return reject('transaction_identity_mismatch');
  const presented = typeof v.appAccountToken === 'string' ? v.appAccountToken : null;
  const binding = matchStoreAccount('ios', presented, v.serverAppAccountToken);
  if (binding !== 'match') return reject(binding === 'unbound' ? 'account_unbound' : 'account_mismatch');
  const resolved = resolveAmount(scope.catalog, 'apple_purchase', productId, 'unknown_product');
  if (!('amount' in resolved)) return resolved;
  return {
    ok: mintVerifiedEnergySource({
      kind: 'apple_purchase',
      identityKey,
      sourceRef: `apple\0${bundleId}\0${transactionId}`,
      aliasRefs: [],
      amount: resolved.amount,
      catalogKey: productId,
      replayOnly: false,
    }),
  };
}

// ---------------------------------------------------------------- AdMob SSV

export type AdSsvEnergyContext = {
  /** Used for TEST-branded input only; production input uses the production catalog. */
  catalog?: EnergyCatalog;
};

/**
 * A rewarded-ad callback after the boundary's AdMob signature check and the
 * HMAC check of the server-issued claim (`custom_data`). The credited
 * identity is the claim owner (signed by the server), which must equal the
 * owner of the server-side attempt record. `reward_amount` / `reward_item`
 * are never read.
 */
export function fromAdSsv(v: BrandedSsvVerification, ctx: AdSsvEnergyContext): EnergySourceDecision {
  if (!isBrandedSsvVerification(v)) return reject('unverified_input');
  const scope = catalogFor(ssvVerificationProvenance(v), ctx?.catalog);
  if (!('catalog' in scope)) return scope;
  const claim = v.claim;
  const identityKey = cleanIdentity(claim.owner);
  if (!identityKey) return reject('owner_mismatch');
  const transactionId = cleanToken(v.transactionId);
  if (!transactionId) return reject('invalid_token');
  const adUnit = cleanKey(v.adUnit);
  if (!adUnit) return reject('unit_not_allowed');
  if (claim.purpose !== 'energy') return reject('claim_purpose_mismatch');
  const attempt = v.attempt;
  if (!attempt) return reject('owner_mismatch');
  const attemptId = cleanToken(attempt.id);
  if (!attemptId || attemptId !== attempt.id) return reject('invalid_verification');
  if (attempt.identityKey !== identityKey || claim.attempt !== attemptId) return reject('owner_mismatch');
  if (attempt.consumed !== false) return reject('attempt_consumed');
  const resolved = resolveAmount(scope.catalog, 'ad_ssv', adUnit, 'unit_not_allowed');
  if (!('amount' in resolved)) return resolved;
  return {
    ok: mintVerifiedEnergySource({
      kind: 'ad_ssv',
      identityKey,
      sourceRef: `admob\0${transactionId}`,
      aliasRefs: [attemptId],
      amount: resolved.amount,
      catalogKey: adUnit,
      replayOnly: false,
    }),
  };
}
