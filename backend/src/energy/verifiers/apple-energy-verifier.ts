/**
 * D-207 — App Store energy verification boundary (PO D-207 §2).
 * D-208 — production / test provenance (PO D-208 §2).
 *
 * The ONLY place a `BrandedAppleVerification` is produced. The boundary:
 *  1. decodes the signed transaction through the decoder (production: the
 *     existing `decodeSignedAppleTransaction` of `billing/apple-store.ts`,
 *     which verifies the JWS chain with the configured Apple root
 *     certificates);
 *  2. loads the server's own appAccountToken UUID for the identity
 *     (`appleAccountTokenFor`, the D-186 `ensureAppleAccountToken` source) —
 *     never a caller-supplied token;
 *  3. resolves the allowed environment from the registered configuration
 *     (`appleEnergyAllowedEnvironment`);
 *  4. copies the primitive payload fields into a frozen object, records it in
 *     a module-private `WeakSet` and hands it to `fromAppleVerification`.
 *
 * D-208 — two brand registries, one per construction path:
 *  - `productionBranded`: ONLY `createProductionAppleEnergyVerifier(config)`.
 *    The `AppleStoreConfig` is built HERE field by field from the server
 *    configuration, WITHOUT any test seam (`verifyJws`, `getTransactionInfo`,
 *    … are never set), so the JWS is always checked by SignedDataVerifier.
 *    No decoder, catalog or environment policy can be injected; the result
 *    carries the decision only. The D-186 token source is accepted only as a
 *    registered `FirestoreReadingCreditLedger` (PO FIX 22); without it every
 *    production purchase is `account_unbound` (fail closed).
 *  - `testBranded`: `createAppleEnergyVerifier(deps)` (injectable fake
 *    decoder). Accepted by the adapter only inside the local test runner
 *    context (`energy-source.ts`).
 *
 * Environment policy (fail closed): the registered setting is
 * `APPLE_IAP_ENVIRONMENT` → `config.applePreferEnvironment` (config.ts). For
 * energy exactly the configured environment is accepted and the fallback
 * environment is refused. D-208: Sandbox (incl. TestFlight) is allowed ONLY
 * when the ledger target is the QA ledger (`energy-ledger-target.ts`); on
 * the production ledger a Sandbox configuration resolves to "no environment"
 * (refused) in every app environment.
 */
import { decodeSignedAppleTransaction, type AppleStoreConfig } from '../../billing/apple-store.js';
import { isAppleAccountToken } from '../../billing/fortune-account-tag.js';
import type { AppConfig, AppEnv } from '../../config.js';
import { FirestoreReadingCreditLedger } from '../../reading/reading-credit-ledger.js';
import type { EnergyCatalog } from '../energy-catalog.js';
import { MAX_IDENTITY_KEY_LENGTH, MAX_SOURCE_REF_LENGTH } from '../energy-ledger-model.js';
import { fromAppleVerification, type EnergySourceDecision } from '../energy-source.js';
import { energyLedgerTarget, type EnergyLedgerTarget } from './energy-ledger-target.js';

declare const brandedAppleVerificationBrand: unique symbol;

export type AppleEnvironmentName = 'Production' | 'Sandbox';

export type BrandedAppleVerification = {
  readonly identityKey: string;
  /** Server-configured bundle and requested product. */
  readonly lookupBundleId: string;
  readonly lookupProductId: string;
  /** Environment whose certificate chain verified the JWS. */
  readonly environment: unknown;
  /** Environment the registered policy allows (null → none). */
  readonly allowedEnvironment: AppleEnvironmentName | null;
  /** Signed payload fields, primitives only. */
  readonly signedEnvironment: unknown;
  readonly bundleId: unknown;
  readonly productId: unknown;
  readonly transactionId: unknown;
  readonly originalTransactionId: unknown;
  readonly type: unknown;
  readonly revocationDate: unknown;
  readonly appAccountToken: unknown;
  readonly inAppOwnershipType: unknown;
  /** The server's UUID for `identityKey` (null when unavailable / invalid). */
  readonly serverAppAccountToken: string | null;
  readonly [brandedAppleVerificationBrand]: true;
};

export type AppleDecodedTransaction =
  | { ok: true; payload: unknown; environment: unknown }
  | { ok: false; reason: string };

export interface AppleSignedTransactionDecoder {
  decode(signedTransaction: string): Promise<AppleDecodedTransaction>;
}

export type AppleEnergyEnvironmentPolicy = {
  appEnv: AppEnv;
  applePreferEnvironment: AppleEnvironmentName;
  /** D-208: absent → production ledger. */
  ledgerTarget?: EnergyLedgerTarget;
};

export function appleEnergyAllowedEnvironment(policy: AppleEnergyEnvironmentPolicy | null | undefined): AppleEnvironmentName | null {
  if (!policy) return null;
  // D-210 (P2): the ledger target decides the ONLY acceptable environment —
  // QA ledger → Sandbox only (real money never lands in QA), production
  // ledger → Production only. Any other combination → none (refused).
  if (policy.ledgerTarget === 'qa') return policy.applePreferEnvironment === 'Sandbox' ? 'Sandbox' : null;
  return policy.applePreferEnvironment === 'Production' ? 'Production' : null;
}

/** TEST construction only (`createAppleEnergyVerifier`). */
export type AppleEnergyVerifierDeps = {
  decoder: AppleSignedTransactionDecoder;
  /** Server-configured bundle id (config.appleBundleId). */
  bundleId: string | null;
  environmentPolicy: AppleEnergyEnvironmentPolicy;
  /** D-186 server UUID source; absent → every purchase is `account_unbound`. */
  appleAccountTokenFor?: (identityKey: string) => Promise<string>;
  catalog: EnergyCatalog;
};

export type AppleEnergyRequest = {
  identityKey: string;
  productId: string;
  signedTransaction: string;
};

/** Production result: the decision only. */
export type AppleEnergyVerifierResult = {
  decision: EnergySourceDecision;
};

export type AppleEnergyTestVerifierResult = AppleEnergyVerifierResult & {
  verification: BrandedAppleVerification | null;
};

export interface AppleEnergyVerifier {
  verify(request: AppleEnergyRequest): Promise<AppleEnergyVerifierResult>;
}

export interface AppleEnergyTestVerifier {
  verify(request: AppleEnergyRequest): Promise<AppleEnergyTestVerifierResult>;
}

/**
 * PO FIX 22 — the D-186 server UUID source: ONLY a `FirestoreReadingCreditLedger`
 * instance (`ensureAppleAccountToken`, the same readingCreditAccountTags
 * document the fortune-pack and Premium flows bind). Anything else → no source.
 */
export type AppleAccountTokenRegistration = { accountTokens: unknown };

/** Production server configuration the boundary reads (nothing else is accepted). */
export type AppleEnergyProductionConfig = Pick<
  AppConfig,
  | 'appEnv'
  | 'appleBundleId'
  | 'appleAppAppleId'
  | 'appleRootCertificates'
  | 'applePreferEnvironment'
  | 'playQaService'
  | 'firestoreDatabaseId'
>;

const productionBranded = new WeakSet<object>();
const testBranded = new WeakSet<object>();

export function isBrandedAppleVerification(value: unknown): value is BrandedAppleVerification {
  return typeof value === 'object' && value !== null && (productionBranded.has(value) || testBranded.has(value));
}

/** Which construction path produced the verification (null: not branded). */
export function appleVerificationProvenance(value: unknown): 'production' | 'test' | null {
  if (typeof value !== 'object' || value === null) return null;
  if (productionBranded.has(value)) return 'production';
  return testBranded.has(value) ? 'test' : null;
}

const MALFORMED_FIELD = Symbol('malformed_apple_field');

/** Decoder reasons that mean "try again later", not "not genuine". */
const TRANSIENT_DECODE_REASONS = new Set(['provider_unavailable', 'missing_app_apple_id']);

/** TEST construction (fake decoder allowed). Output is TEST-branded. */
export function createAppleEnergyVerifier(deps: AppleEnergyVerifierDeps): AppleEnergyTestVerifier {
  return buildAppleEnergyVerifier(
    {
      decoder: deps.decoder,
      bundleId: deps.bundleId,
      allowedEnvironment: appleEnergyAllowedEnvironment(deps.environmentPolicy),
      appleAccountTokenFor: deps.appleAccountTokenFor,
      catalog: deps.catalog,
    },
    testBranded,
  );
}

/**
 * PRODUCTION construction. The decoder wraps the existing JWS verifier with a
 * seam-free `AppleStoreConfig` built here. Missing bundle id or root
 * certificates → `store_app_unconfigured` before any decode.
 */
export function createProductionAppleEnergyVerifier(
  config: AppleEnergyProductionConfig,
  registration: AppleAccountTokenRegistration | null = null,
): AppleEnergyVerifier {
  const tokenLedger = registration?.accountTokens instanceof FirestoreReadingCreditLedger ? registration.accountTokens : null;
  const bundleId = typeof config?.appleBundleId === 'string' ? config.appleBundleId : null;
  const rootCertificates = Array.isArray(config?.appleRootCertificates) ? [...config.appleRootCertificates] : [];
  const preferEnvironment: AppleEnvironmentName = config?.applePreferEnvironment === 'Sandbox' ? 'Sandbox' : 'Production';
  const configured = bundleId !== null && rootCertificates.length > 0;
  const inner = buildAppleEnergyVerifier(
    {
      decoder: productionAppleDecoder({
        bundleId,
        appAppleId: typeof config?.appleAppAppleId === 'number' ? config.appleAppAppleId : null,
        rootCertificates,
        preferEnvironment,
      }),
      bundleId: configured ? bundleId : null,
      allowedEnvironment: appleEnergyAllowedEnvironment({
        appEnv: config?.appEnv,
        applePreferEnvironment: preferEnvironment,
        ledgerTarget: energyLedgerTarget(config),
      }),
      appleAccountTokenFor: tokenLedger ? (identityKey: string) => tokenLedger.ensureAppleAccountToken(identityKey) : undefined,
      catalog: null,
    },
    productionBranded,
  );
  return Object.freeze({
    async verify(request: AppleEnergyRequest): Promise<AppleEnergyVerifierResult> {
      const { decision } = await inner.verify(request);
      return { decision };
    },
  });
}

/**
 * Seam-free App Store config: only data fields, listed explicitly. The App
 * Store Server API credentials are not needed for decoding (and are refused
 * on the Play QA service), so they are left null.
 */
function productionAppleDecoder(fields: {
  bundleId: string | null;
  appAppleId: number | null;
  rootCertificates: Buffer[];
  preferEnvironment: AppleEnvironmentName;
}): AppleSignedTransactionDecoder {
  const storeConfig: AppleStoreConfig = Object.freeze({
    bundleId: fields.bundleId,
    appAppleId: fields.appAppleId,
    issuerId: null,
    keyId: null,
    privateKey: null,
    rootCertificates: fields.rootCertificates,
    preferEnvironment: fields.preferEnvironment,
  });
  return Object.freeze({
    decode: (signedTransaction: string) => decodeSignedAppleTransaction(storeConfig, signedTransaction),
  });
}

type AppleCoreDeps = {
  decoder: AppleSignedTransactionDecoder;
  bundleId: string | null;
  allowedEnvironment: AppleEnvironmentName | null;
  appleAccountTokenFor: ((identityKey: string) => Promise<string>) | undefined;
  /** null → production catalog (resolved by the adapter). */
  catalog: EnergyCatalog | null;
};

function buildAppleEnergyVerifier(deps: AppleCoreDeps, brand: WeakSet<object>): AppleEnergyTestVerifier {
  const decoder = deps.decoder;
  const configuredBundle = deps.bundleId;
  const allowedEnvironment = deps.allowedEnvironment;
  const tokenFor = deps.appleAccountTokenFor;
  const catalog = deps.catalog;
  return Object.freeze({
    async verify(request: AppleEnergyRequest): Promise<AppleEnergyTestVerifierResult> {
      const identityKey = exactString(request?.identityKey, MAX_IDENTITY_KEY_LENGTH);
      if (!identityKey) return none({ rejected: true, reason: 'invalid_identity' });
      const bundleId = exactString(configuredBundle, MAX_SOURCE_REF_LENGTH);
      if (!bundleId) return none({ unavailable: true, reason: 'store_app_unconfigured' });
      const productId = exactString(request.productId, MAX_SOURCE_REF_LENGTH);
      if (!productId) return none({ rejected: true, reason: 'product_mismatch' });
      const jws = typeof request.signedTransaction === 'string' ? request.signedTransaction.trim() : '';
      if (!jws) return none({ rejected: true, reason: 'invalid_token' });
      let decoded: AppleDecodedTransaction;
      try {
        decoded = await decoder.decode(jws);
      } catch {
        return none({ unavailable: true, reason: 'provider_unavailable' });
      }
      if (!decoded || typeof decoded !== 'object') return none({ rejected: true, reason: 'signature_unverified' });
      if (decoded.ok !== true) {
        const reason = typeof decoded.reason === 'string' ? decoded.reason : '';
        return TRANSIENT_DECODE_REASONS.has(reason)
          ? none({ unavailable: true, reason })
          : none({ rejected: true, reason: 'signature_unverified' });
      }
      const payload = decoded.payload;
      if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
        return none({ rejected: true, reason: 'invalid_verification' });
      }
      let serverAppAccountToken: string | null = null;
      if (tokenFor) {
        try {
          const value = (await tokenFor(identityKey))?.trim().toLowerCase() ?? '';
          serverAppAccountToken = isAppleAccountToken(value) ? value : null;
        } catch {
          return none({ unavailable: true, reason: 'token_source_failed' });
        }
      }
      const record = payload as Record<string, unknown>;
      const verification = Object.freeze({
        identityKey,
        lookupBundleId: bundleId,
        lookupProductId: productId,
        environment: primitive(decoded.environment),
        allowedEnvironment,
        signedEnvironment: primitiveField(record, 'environment'),
        bundleId: primitiveField(record, 'bundleId'),
        productId: primitiveField(record, 'productId'),
        transactionId: primitiveField(record, 'transactionId'),
        originalTransactionId: primitiveField(record, 'originalTransactionId'),
        type: primitiveField(record, 'type'),
        revocationDate: primitiveField(record, 'revocationDate'),
        appAccountToken: primitiveField(record, 'appAccountToken'),
        inAppOwnershipType: primitiveField(record, 'inAppOwnershipType'),
        serverAppAccountToken,
      });
      brand.add(verification);
      const output = verification as unknown as BrandedAppleVerification;
      return {
        decision: fromAppleVerification(output, { identityKey, catalog: catalog ?? undefined }),
        verification: output,
      };
    },
  });
}

function none(decision: EnergySourceDecision): AppleEnergyTestVerifierResult {
  return { decision, verification: null };
}

function exactString(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

function primitive(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? value : MALFORMED_FIELD;
}

function primitiveField(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? primitive(record[key]) : undefined;
}
