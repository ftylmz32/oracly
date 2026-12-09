/**
 * D-207 — Google Play energy verification boundary (PO D-207 §2).
 * D-208 — production / test provenance (PO D-208 §2).
 *
 * The ONLY place a `BrandedPlayVerification` is produced. The boundary:
 *  1. takes the server request (auth identity + subject, product, token) and
 *     the server-configured package name;
 *  2. calls the Play lookup (`purchases.products.get` for that package /
 *     product / token with server credentials);
 *  3. copies the primitive response fields into a frozen object, records it
 *     in a module-private `WeakSet` (never exported, no exported "brand"
 *     helper) and hands it to `fromPlayVerification`, which evaluates
 *     package, product, purchase type, purchase state, quantity, consumption,
 *     account tag and catalog together and mints the energy source.
 *
 * D-208 — two brand registries, one per construction path:
 *  - `productionBranded`: ONLY `createProductionPlayEnergyVerifier(config)`.
 *    It accepts the server configuration and nothing else: the Play lookup
 *    (billing-owned and seam-free; live on the QA ledger only — see
 *    `productionPlayLookup`), the package name and the ledger target are
 *    built HERE from the config; no
 *    lookup, catalog or brand can be injected. Its result carries the
 *    decision only — the branded verification never leaves this module. The
 *    only importer is `production-energy-verifiers.ts` (static test).
 *  - `testBranded`: `createPlayEnergyVerifier(deps)` (injectable fake
 *    lookup). Its output is accepted by the adapter only inside the local
 *    test runner context (`energy-source.ts`); in a production context it is
 *    refused with `test_verifier_not_allowed`. Reached by tests through
 *    `verifiers/testing/energy-test-verifiers.ts`; no src file imports it.
 *
 * A Play response field that is not a primitive (object / array) is replaced
 * by a sentinel that fails every adapter check.
 */
import {
  classifyPlayNotFound,
  PLAY_APPLICATION_NOT_FOUND_REASON,
  PLAY_NOT_FOUND_UNCONFIRMED_REASON,
} from '../../billing/google-play.js';
import { createPlayConsumableClient } from '../../billing/fortune-pack-store.js';
import type { AppConfig } from '../../config.js';
import type { EnergyCatalog } from '../energy-catalog.js';
import { MAX_IDENTITY_KEY_LENGTH, MAX_SOURCE_REF_LENGTH } from '../energy-ledger-model.js';
import { fromPlayVerification, type EnergySourceDecision } from '../energy-source.js';
import { energyLedgerTarget, type EnergyLedgerTarget } from './energy-ledger-target.js';

declare const brandedPlayVerificationBrand: unique symbol;

export type BrandedPlayVerification = {
  /** Server auth identity the lookup was made for. */
  readonly identityKey: string;
  /** Server-configured package and requested product the lookup used. */
  readonly lookupPackageName: string;
  readonly lookupProductId: string;
  /** Token the server looked up (in memory only; the ledger hashes refs). */
  readonly purchaseToken: string;
  /** D-208: ledger the boundary was configured for (production unless QA). */
  readonly ledgerTarget: EnergyLedgerTarget;
  /** Response fields, primitives only. */
  readonly packageName: unknown;
  readonly productId: unknown;
  readonly purchaseState: unknown;
  readonly consumptionState: unknown;
  readonly quantity: unknown;
  readonly orderId: unknown;
  readonly obfuscatedExternalAccountId: unknown;
  readonly purchaseType: unknown;
  readonly [brandedPlayVerificationBrand]: true;
};

/**
 * D-210 (ACK R1) — a `not_found` answer may carry the Play HTTP status and the
 * error-body reasons; they are classified with the shared
 * `classifyPlayNotFound` (only `410` is definitive, `applicationNotFound` is
 * our configuration, every other `404` is unconfirmed → unavailable / retry).
 * Without `httpStatus` the answer is treated as an unconfirmed 404 (retry,
 * no credit; D-207 refused it as `purchase_inactive`).
 */
export type PlayProductPurchaseLookupResult =
  | { status: 'ok'; body: unknown }
  | { status: 'not_found'; httpStatus?: number; reasons?: readonly string[] }
  | { status: 'unavailable'; reason: string };

/** Server-side Play Developer API read. */
export interface PlayProductPurchaseLookup {
  getProductPurchase(input: {
    packageName: string;
    productId: string;
    purchaseToken: string;
  }): Promise<PlayProductPurchaseLookupResult>;
}

/** TEST construction only (`createPlayEnergyVerifier`). */
export type PlayEnergyVerifierDeps = {
  lookup: PlayProductPurchaseLookup;
  /** Server-configured Play package (config.playPackageName). */
  packageName: string | null;
  catalog: EnergyCatalog;
  /** Defaults to the production ledger rules. */
  ledgerTarget?: EnergyLedgerTarget;
};

export type PlayEnergyRequest = {
  identityKey: string;
  authSubject: string;
  productId: string;
  purchaseToken: string;
};

/** Production result: the decision only (no branded object leaves the boundary). */
export type PlayEnergyVerifierResult = {
  decision: EnergySourceDecision;
};

/** Test result: also exposes the TEST-branded verification for brand tests. */
export type PlayEnergyTestVerifierResult = PlayEnergyVerifierResult & {
  verification: BrandedPlayVerification | null;
};

export interface PlayEnergyVerifier {
  verify(request: PlayEnergyRequest): Promise<PlayEnergyVerifierResult>;
}

export interface PlayEnergyTestVerifier {
  verify(request: PlayEnergyRequest): Promise<PlayEnergyTestVerifierResult>;
}

/** Production server configuration the boundary reads (nothing else is accepted). */
export type PlayEnergyProductionConfig = Pick<
  AppConfig,
  'playPackageName' | 'googlePlayCredentials' | 'googlePlayUseAdc' | 'playQaService' | 'firestoreDatabaseId'
>;

const productionBranded = new WeakSet<object>();
const testBranded = new WeakSet<object>();

export function isBrandedPlayVerification(value: unknown): value is BrandedPlayVerification {
  return typeof value === 'object' && value !== null && (productionBranded.has(value) || testBranded.has(value));
}

/** Which construction path produced the verification (null: not branded). */
export function playVerificationProvenance(value: unknown): 'production' | 'test' | null {
  if (typeof value !== 'object' || value === null) return null;
  if (productionBranded.has(value)) return 'production';
  return testBranded.has(value) ? 'test' : null;
}

const MALFORMED_FIELD = Symbol('malformed_play_field');

const PLAY_FIELDS = [
  'packageName',
  'productId',
  'purchaseState',
  'consumptionState',
  'quantity',
  'orderId',
  'obfuscatedExternalAccountId',
  'purchaseType',
] as const;

/** TEST construction (fake lookup allowed). Output is TEST-branded. */
export function createPlayEnergyVerifier(deps: PlayEnergyVerifierDeps): PlayEnergyTestVerifier {
  return buildPlayEnergyVerifier(
    {
      lookup: deps.lookup,
      packageName: deps.packageName,
      catalog: deps.catalog,
      ledgerTarget: deps.ledgerTarget === 'qa' ? 'qa' : 'production',
    },
    testBranded,
  );
}

/**
 * PRODUCTION construction. Only the server configuration is read; the lookup
 * is the real Play Developer API client built here. No live call happens at
 * construction; an unconfigured credential fails closed at verify time
 * before any network call.
 */
export function createProductionPlayEnergyVerifier(config: PlayEnergyProductionConfig): PlayEnergyVerifier {
  const ledgerTarget = energyLedgerTarget(config);
  const inner = buildPlayEnergyVerifier(
    {
      lookup: productionPlayLookup(config, ledgerTarget),
      packageName: typeof config?.playPackageName === 'string' ? config.playPackageName : null,
      catalog: null,
      ledgerTarget,
    },
    productionBranded,
  );
  return Object.freeze({
    async verify(request: PlayEnergyRequest): Promise<PlayEnergyVerifierResult> {
      const { decision } = await inner.verify(request);
      return { decision };
    },
  });
}

type PlayCoreDeps = {
  lookup: PlayProductPurchaseLookup;
  packageName: string | null;
  /** null → production catalog (resolved by the adapter). */
  catalog: EnergyCatalog | null;
  ledgerTarget: EnergyLedgerTarget;
};

function buildPlayEnergyVerifier(deps: PlayCoreDeps, brand: WeakSet<object>): PlayEnergyTestVerifier {
  const lookup = deps.lookup;
  const configuredPackage = deps.packageName;
  const catalog = deps.catalog;
  const ledgerTarget = deps.ledgerTarget;
  return Object.freeze({
    async verify(request: PlayEnergyRequest): Promise<PlayEnergyTestVerifierResult> {
      const identityKey = exactString(request?.identityKey, MAX_IDENTITY_KEY_LENGTH);
      if (!identityKey) return none({ rejected: true, reason: 'invalid_identity' });
      const authSubject = typeof request.authSubject === 'string' ? request.authSubject : '';
      const packageName = exactString(configuredPackage, MAX_SOURCE_REF_LENGTH);
      if (!packageName) return none({ unavailable: true, reason: 'store_app_unconfigured' });
      const productId = exactString(request.productId, MAX_SOURCE_REF_LENGTH);
      if (!productId) return none({ rejected: true, reason: 'product_mismatch' });
      const token = typeof request.purchaseToken === 'string' ? request.purchaseToken.trim() : '';
      if (!token || token.length > MAX_SOURCE_REF_LENGTH || token.includes('\0')) {
        return none({ rejected: true, reason: 'invalid_token' });
      }
      let result: PlayProductPurchaseLookupResult;
      try {
        result = await lookup.getProductPurchase({ packageName, productId, purchaseToken: token });
      } catch {
        return none({ unavailable: true, reason: 'provider_unavailable' });
      }
      if (!result || typeof result !== 'object') return none({ rejected: true, reason: 'invalid_verification' });
      if (result.status === 'unavailable') {
        return none({ unavailable: true, reason: typeof result.reason === 'string' ? result.reason : 'provider_unavailable' });
      }
      if (result.status === 'not_found') {
        // R1: only a 410 is definitive; no status → unconfirmed (retry).
        const status = typeof result.httpStatus === 'number' ? result.httpStatus : 404;
        const reasons = Array.isArray(result.reasons) ? result.reasons.filter((r): r is string => typeof r === 'string') : [];
        const kind = classifyPlayNotFound(status, reasons);
        if (kind === 'config') return none({ unavailable: true, reason: PLAY_APPLICATION_NOT_FOUND_REASON });
        if (kind === 'unconfirmed') return none({ unavailable: true, reason: PLAY_NOT_FOUND_UNCONFIRMED_REASON });
        return none({ rejected: true, reason: 'purchase_inactive' });
      }
      if (result.status !== 'ok') return none({ rejected: true, reason: 'invalid_verification' });
      const body = result.body;
      if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return none({ rejected: true, reason: 'invalid_verification' });
      }
      const fields: Record<string, unknown> = {};
      for (const key of PLAY_FIELDS) fields[key] = primitiveField(body as Record<string, unknown>, key);
      const verification = Object.freeze({
        identityKey,
        lookupPackageName: packageName,
        lookupProductId: productId,
        purchaseToken: token,
        ledgerTarget,
        ...fields,
      });
      brand.add(verification);
      const output = verification as unknown as BrandedPlayVerification;
      return {
        decision: fromPlayVerification(output, { identityKey, authSubject, catalog: catalog ?? undefined }),
        verification: output,
      };
    },
  });
}

// ---------------------------------------------------------------- production Play lookup

/**
 * D-208 — a NEW GoogleAuth construction site is outside the approved
 * inventory (`firestore-client-factory-wp3` F23), so the live read is the
 * billing-owned, seam-free `createPlayConsumableClient` (same token site as
 * fortune packs). PO FIX 22: it is used ONLY on the QA ledger target; the
 * production ledger keeps failing closed (unconfigured credentials →
 * `provider_not_configured`, configured → `play_lookup_unwired`, no network).
 */
function productionPlayLookup(config: PlayEnergyProductionConfig, ledgerTarget: EnergyLedgerTarget): PlayProductPurchaseLookup {
  const configured = Boolean(config?.googlePlayCredentials) || config?.googlePlayUseAdc === true;
  const prodAllowed =
    ledgerTarget === 'production'
    && config?.playQaService === false
    && (process.env.K_SERVICE ?? '').trim() === 'oracly-api'
    && (config?.firestoreDatabaseId === null || config?.firestoreDatabaseId === '(default)');
  if (configured && (ledgerTarget === 'qa' || prodAllowed)) {
    const client = createPlayConsumableClient(config);
    return Object.freeze({
      getProductPurchase: (input: { packageName: string; productId: string; purchaseToken: string }) => client.read(input),
    });
  }
  return Object.freeze({
    async getProductPurchase(): Promise<PlayProductPurchaseLookupResult> {
      return { status: 'unavailable', reason: configured ? 'play_lookup_unwired' : 'provider_not_configured' };
    },
  });
}

function none(decision: EnergySourceDecision): PlayEnergyTestVerifierResult {
  return { decision, verification: null };
}

function exactString(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

function primitiveField(body: Record<string, unknown>, key: string): unknown {
  if (!Object.prototype.hasOwnProperty.call(body, key)) return undefined;
  const value = body[key];
  if (value === null || value === undefined) return value;
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? value : MALFORMED_FIELD;
}
