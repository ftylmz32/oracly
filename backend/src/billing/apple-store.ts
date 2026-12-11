/** Apple App Store Server API + SignedDataVerifier entitlement checks. */

import { readFileSync, existsSync } from 'node:fs';
import {
  AppStoreServerAPIClient,
  Environment,
  OrderLookupStatus,
  ReceiptUtility,
  SignedDataVerifier,
  Status,
  Type,
  VerificationException,
  VerificationStatus,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import { isKnownProduct, isProductAllowedForPlatform, productKind } from './catalog.js';
import { isAppleAccountToken } from './fortune-account-tag.js';
import {
  billingResult,
  type AppleOrderLookupResult,
  type BillingVerifyRequest,
  type BillingVerifyResult,
  type StoreVerifier,
} from './types.js';

export type AppleStoreConfig = {
  bundleId: string | null;
  appAppleId: number | null;
  issuerId: string | null;
  keyId: string | null;
  privateKey: string | null;
  rootCertificates: Buffer[];
  /**
   * Configured App Store environment (APPLE_IAP_ENVIRONMENT). IOS-REL-06A —
   * Premium uses it ONLY when it equals `allowedEnvironment`; there is no
   * fallback to the other environment. The shared
   * `decodeSignedAppleTransaction` (energy / reading consumables, which apply
   * their own environment policy) keeps its earlier behavior.
   */
  preferEnvironment: 'Production' | 'Sandbox';
  /**
   * IOS-REL-06A — the ONLY App Store environment Premium accepts, from the
   * service isolation (verify.ts). Absent → Production (a Sandbox Premium
   * environment must be named explicitly).
   */
  allowedEnvironment?: 'Production' | 'Sandbox';
  /**
   * IOS-REL-06A (PO decision) — isolated iOS review service only: Premium is
   * decided from the signed Sandbox transaction alone (SignedDataVerifier),
   * without the App Store Server API and without a private key. The
   * entitlement never outlives the signed `expiresDate`.
   */
  jwsOnlySandbox?: boolean;
  /** Test seams */
  verifyJws?: (
    jws: string,
    environment: Environment,
  ) => Promise<JWSTransactionDecodedPayload>;
  getSubscriptionStatuses?: (
    originalTransactionId: string,
    environment: Environment,
  ) => Promise<AppleSubscriptionSnapshot>;
  getTransactionInfo?: (
    transactionId: string,
    environment: Environment,
  ) => Promise<JWSTransactionDecodedPayload | null>;
  extractReceiptTransactionId?: (receipt: string) => string | null;
  /**
   * D-188 — test seam for App Store Server API "Look Up Order ID" (Production
   * only). Returns Apple's raw response shape; every signed transaction is
   * still verified through `verifyJws` / SignedDataVerifier.
   */
  lookUpOrderId?: (
    orderId: string,
    environment: Environment,
  ) => Promise<{ status?: number; signedTransactions?: string[] }>;
};

export type { AppleOrderLookupResult };

/** D-188 — Apple order ids are short upper-case alphanumerics (e.g. MK5TTTVWJH). */
const APPLE_ORDER_ID = /^[A-Za-z0-9]{8,32}$/;

export type AppleSubscriptionSnapshot = {
  /** Only cryptographically verified rows belong here. */
  statuses: Array<{
    status: number;
    productId: string;
    expiresDate?: number;
    revocationDate?: number;
    /** Verified JWS purchaseDate — preferred chronology. */
    purchaseDate?: number;
    /** Verified JWS signedDate — secondary chronology. */
    signedDate?: number;
    /**
     * D-186 P1-A — `appAccountToken` of this row's VERIFIED transaction
     * (the latest one of the subscription). The ownership proof is read
     * from here, never from the JWS the client presented.
     */
    appAccountToken?: string;
    /** D-186 P1-A — verified `inAppOwnershipType` of this row's transaction. */
    inAppOwnershipType?: string;
    /** IOS-REL-06A — signed environment of this row's transaction (a row of another environment is discarded). */
    environment?: string;
  }>;
};

/** IOS-REL-06A — the transaction's App Store environment is not the one this service's Premium accepts. */
export const PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED = 'environment_not_allowed';
/** IOS-REL-06A — APPLE_IAP_ENVIRONMENT disagrees with the service isolation: closed before any call. */
export const PREMIUM_APPLE_ENVIRONMENT_MISCONFIGURED = 'apple_environment_misconfigured';
/** IOS-REL-06A — JWS-only (review) Premium: an SK1 receipt needs the Server API, which is not used. */
export const PREMIUM_APPLE_RECEIPT_REQUIRES_SERVER_API = 'receipt_requires_server_api';
/** IOS-REL-06A — JWS-only (review) Premium: no fresh App Store read exists (no Server API). */
export const PREMIUM_APPLE_SERVER_READ_UNAVAILABLE = 'server_read_unavailable';
/**
 * IOS-REL-06A FINAL (1) — the App Store Server API answered "transaction not
 * found" in this service's (only) environment, e.g. an old Sandbox SK1
 * receipt on the Production service. Status stays `error` (the earlier
 * answer); the route never writes it onto an existing binding.
 */
export const PREMIUM_APPLE_TRANSACTION_NOT_IN_ENVIRONMENT = 'transaction_not_found_in_environment';
/** IOS-REL-06A FINAL (3) — JWS-only: a signed transaction without a signed date cannot be ordered. */
export const PREMIUM_APPLE_MISSING_SIGNED_DATE = 'missing_signed_date';

export type PremiumAppleEnvironment =
  | { ok: true; name: 'Production' | 'Sandbox'; environment: Environment; jwsOnly: boolean }
  | { ok: false };

/**
 * IOS-REL-06A — the single App Store environment of Premium for this
 * configuration. Configured ≠ allowed, an unknown value, or JWS-only outside
 * Sandbox → not ok (fail closed, nothing is called).
 */
export function premiumAppleEnvironment(
  config: Pick<AppleStoreConfig, 'preferEnvironment' | 'allowedEnvironment' | 'jwsOnlySandbox'>,
): PremiumAppleEnvironment {
  const allowed = config.allowedEnvironment ?? 'Production';
  if (allowed !== 'Production' && allowed !== 'Sandbox') return { ok: false };
  if (config.preferEnvironment !== allowed) return { ok: false };
  const jwsOnly = config.jwsOnlySandbox === true;
  if (jwsOnly && allowed !== 'Sandbox') return { ok: false };
  return { ok: true, name: allowed, environment: toEnv(allowed), jwsOnly };
}

export function createAppleStoreVerifier(
  config: AppleStoreConfig,
): StoreVerifier {
  return {
    get configured() {
      if (config.jwsOnlySandbox === true) {
        // IOS-REL-06A — signed-data verification only: no Server API key.
        return Boolean(config.bundleId && config.rootCertificates.length > 0);
      }
      return Boolean(
        config.bundleId &&
          config.issuerId &&
          config.keyId &&
          config.privateKey &&
          config.rootCertificates.length > 0,
      );
    },
    async verify(request: BillingVerifyRequest): Promise<BillingVerifyResult> {
      if (!this.configured) {
        return billingResult('unverified', 'provider_not_configured');
      }
      if (!isKnownProduct(request.productId)) {
        return billingResult('unverified', 'unknown_product');
      }
      // PART 4B REPAIR A — defense-in-depth mirror of verify.ts's central
      // gate: even if this verifier were ever invoked directly, iOS can
      // never be evaluated for a platform-restricted product (e.g.
      // lifetime), no matter how a genuine Apple signature might exist.
      if (!isProductAllowedForPlatform(request.productId, request.platform)) {
        return billingResult('unverified', 'platform_product_mismatch');
      }
      // IOS-REL-06A — one environment, decided by the server configuration
      // before any decode or App Store call.
      const env = premiumAppleEnvironment(config);
      if (!env.ok) {
        return billingResult('unverified', PREMIUM_APPLE_ENVIRONMENT_MISCONFIGURED);
      }
      try {
        if (looksLikeJws(request.purchaseToken)) {
          return env.jwsOnly
            ? await verifySk2JwsOnly(config, request, env.environment)
            : await verifySk2(config, request, env.environment);
        }
        if (env.jwsOnly) {
          return billingResult('unverified', PREMIUM_APPLE_RECEIPT_REQUIRES_SERVER_API);
        }
        return await verifySk1Receipt(config, request, env.environment);
      } catch {
        return billingResult('error', 'provider_unavailable');
      }
    },
    /**
     * RP-02a — fresh read for a store notice: the notice body is never the
     * answer. iOS Premium subscriptions only (iOS sells no lifetime).
     */
    async readAppleSubscription(originalTransactionId: string, productId: string): Promise<BillingVerifyResult> {
      if (!this.configured) {
        return billingResult('unverified', 'provider_not_configured');
      }
      if (productKind(productId) !== 'subscription' || !isProductAllowedForPlatform(productId, 'ios')) {
        return billingResult('unverified', 'platform_product_mismatch');
      }
      const originalId = originalTransactionId?.trim() ?? '';
      if (!originalId) return billingResult('unverified', 'missing_transaction_id');
      const env = premiumAppleEnvironment(config);
      if (!env.ok) return billingResult('unverified', PREMIUM_APPLE_ENVIRONMENT_MISCONFIGURED);
      // IOS-REL-06A — JWS-only (review): no Server API read; not definitive,
      // so a reflection writes nothing from this answer.
      if (env.jwsOnly) return billingResult('unverified', PREMIUM_APPLE_SERVER_READ_UNAVAILABLE);
      try {
        return await subscriptionStatusFor(config, originalId, productId, env.environment);
      } catch {
        return billingResult('error', 'provider_unavailable');
      }
    },
    /** D-188 — Apple Order ID lookup (operator review evidence only). */
    async lookUpAppleOrder(orderId: string): Promise<AppleOrderLookupResult> {
      if (!this.configured) return { result: 'unavailable' };
      return lookUpAppleOrderWith(config, orderId);
    },
  };
}

/**
 * D-188 — App Store Server API "Look Up Order ID". Production only: Apple
 * does not offer it in Sandbox, so a Sandbox configuration answers
 * `unavailable` without a call. Every signed transaction must verify
 * (SignedDataVerifier / `verifyJws` seam); one unverifiable entry fails the
 * whole lookup closed (no partial list). Other-bundle transactions are
 * dropped. Nothing is stored and no raw value is returned.
 */
export async function lookUpAppleOrderWith(
  config: AppleStoreConfig,
  orderId: string,
): Promise<AppleOrderLookupResult> {
  const id = typeof orderId === 'string' ? orderId.trim() : '';
  if (!APPLE_ORDER_ID.test(id)) return { result: 'invalid' };
  if (config.preferEnvironment !== 'Production') return { result: 'unavailable' };
  // IOS-REL-06A — Production Premium configuration only (never JWS-only).
  const env = premiumAppleEnvironment(config);
  if (!env.ok || env.name !== 'Production' || env.jwsOnly) return { result: 'unavailable' };
  const environment = Environment.PRODUCTION;
  let response: { status?: number; signedTransactions?: string[] };
  try {
    response = config.lookUpOrderId
      ? await config.lookUpOrderId(id, environment)
      : await apiClient(config, environment).lookUpOrderId(id);
  } catch {
    return { result: 'unavailable' };
  }
  if (response?.status === OrderLookupStatus.INVALID) return { result: 'invalid' };
  if (response?.status !== OrderLookupStatus.VALID) return { result: 'unavailable' };
  const transactions: Extract<AppleOrderLookupResult, { result: 'found' }>['transactions'] = [];
  for (const signed of response.signedTransactions ?? []) {
    let decoded: JWSTransactionDecodedPayload;
    try {
      decoded = await decodeJws(config, signed, environment);
    } catch {
      return { result: 'unavailable' };
    }
    if (decoded.bundleId !== config.bundleId) continue;
    if (decoded.environment != null && decoded.environment !== Environment.PRODUCTION) continue;
    const originalTransactionId = decoded.originalTransactionId?.trim() ?? '';
    const productId = decoded.productId?.trim() ?? '';
    if (!originalTransactionId || !productId) continue;
    const ownership = typeof decoded.inAppOwnershipType === 'string' ? decoded.inAppOwnershipType.trim() : '';
    transactions.push({
      originalTransactionId,
      productId,
      ...(ownership ? { inAppOwnershipType: ownership } : {}),
      revoked: decoded.revocationDate != null,
    });
  }
  return transactions.length > 0 ? { result: 'found', transactions } : { result: 'not_found' };
}

async function verifySk2(
  config: AppleStoreConfig,
  request: BillingVerifyRequest,
  environment: Environment,
): Promise<BillingVerifyResult> {
  // IOS-REL-06A — the allowed environment only; no fallback.
  const decoded = await decodePremiumJws(config, request.purchaseToken, environment);
  if (decoded.status !== 'ok') return decoded.result;
  return evaluateDecoded(config, request, decoded.payload, environment);
}

/**
 * IOS-REL-06A (PO decision) — review service Premium from the signed Sandbox
 * transaction alone: no App Store Server API, no private key. Every field is
 * read from the SignedDataVerifier-verified payload; the entitlement ends at
 * its signed `expiresDate`. The ownership proof is this verified
 * transaction's `appAccountToken` (no "latest transaction" row exists without
 * the Server API — PO-approved deviation, isolated review database only).
 */
async function verifySk2JwsOnly(
  config: AppleStoreConfig,
  request: BillingVerifyRequest,
  environment: Environment,
): Promise<BillingVerifyResult> {
  const decoded = await decodePremiumJws(config, request.purchaseToken, environment);
  if (decoded.status !== 'ok') return decoded.result;
  const payload = decoded.payload;
  // Strict: the signed environment must be present and equal (ambiguous → refused).
  if (typeof payload.environment !== 'string' || payload.environment !== environment) {
    return billingResult('unverified', PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED);
  }
  if (!config.bundleId || payload.bundleId !== config.bundleId) {
    return billingResult('unverified', 'bundle_mismatch');
  }
  const ownedProduct = payload.productId;
  if (!ownedProduct || ownedProduct !== request.productId) {
    return billingResult('unverified', 'product_mismatch');
  }
  if (!isKnownProduct(ownedProduct) || productKind(ownedProduct) !== 'subscription') {
    return billingResult('unverified', 'unknown_product');
  }
  if (payload.type !== Type.AUTO_RENEWABLE_SUBSCRIPTION) {
    return billingResult('unverified', 'not_subscription');
  }
  // IOS-REL-06A FINAL (3) — the signed date orders this answer against App
  // Store notices (monotonic snapshot): required, else fail closed.
  const signedDateMs = finiteMs(payload.signedDate);
  if (signedDateMs == null) {
    return billingResult('unverified', PREMIUM_APPLE_MISSING_SIGNED_DATE);
  }
  const originalId = payload.originalTransactionId?.trim() || payload.transactionId?.trim() || '';
  const facts: AppleJwsOnlyFacts = {
    signedDateMs,
    transactionTimeMs: finiteMs(payload.purchaseDate) ?? signedDateMs,
    originalTransactionId: originalId || null,
  };
  if (payload.revocationDate != null) {
    return withJwsOnlyFacts(billingResult('inactive', 'revoked'), facts);
  }
  if (!originalId) {
    return billingResult('unverified', 'missing_transaction_id');
  }
  const expires = payload.expiresDate;
  if (typeof expires !== 'number' || !Number.isFinite(expires)) {
    return billingResult('unverified', 'missing_expiry');
  }
  if (expires <= Date.now()) {
    return withJwsOnlyFacts(billingResult('expired', 'subscription_past_expiry', expires), facts);
  }
  const token = typeof payload.appAccountToken === 'string' ? payload.appAccountToken.trim() : '';
  return withJwsOnlyFacts({
    ...billingResult('active', 'subscription_active', expires),
    appleOriginalTransactionId: originalId,
    ...(token && isAppleAccountToken(token) ? { appleAppAccountToken: token.toLowerCase() } : {}),
    ...presentedOwnershipFields(payload),
  }, facts);
}

/**
 * IOS-REL-06A FINAL — internal facts of a JWS-only (review) verify answer,
 * kept OFF the result object (never on the wire, never in a stored field):
 *  - `signedDateMs`: the verified transaction's signed date — the time the
 *    route stamps the snapshot with, so a later-delivered older App Store
 *    notice and this answer are ordered by Apple's own times;
 *  - `transactionTimeMs`: the transaction's purchase date (signed date when
 *    absent) — compared with an existing revocation record (route barrier);
 *  - `originalTransactionId`: the verified original id.
 * Absent on every Server API answer (production behavior unchanged).
 */
export type AppleJwsOnlyFacts = {
  signedDateMs: number;
  transactionTimeMs: number;
  originalTransactionId: string | null;
};

const jwsOnlyFacts = new WeakMap<object, AppleJwsOnlyFacts>();

function withJwsOnlyFacts(result: BillingVerifyResult, facts: AppleJwsOnlyFacts): BillingVerifyResult {
  jwsOnlyFacts.set(result, Object.freeze({ ...facts }));
  return result;
}

/** IOS-REL-06A FINAL — facts of a JWS-only answer produced by this module; null otherwise. */
export function appleJwsOnlyFacts(result: unknown): AppleJwsOnlyFacts | null {
  return typeof result === 'object' && result !== null ? jwsOnlyFacts.get(result) ?? null : null;
}

function finiteMs(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * IOS-REL-06A — JWS-only (review) reflection of a VERIFIED App Store notice:
 * the notice's signed transaction (verified by the notification verifier in
 * the allowed environment) is the answer, because no Server API read exists
 * there. Never used on a Server API configuration.
 */
export function applePremiumStateFromVerifiedNotice(
  notice: {
    environment: string;
    productId: string;
    originalTransactionId?: string | null;
    revocationDate: number | null;
    expiresDate?: number | null;
  },
  expected: { originalTransactionId: string; productId: string; allowedEnvironment: 'Production' | 'Sandbox' },
  nowMs: number = Date.now(),
): BillingVerifyResult {
  if (notice.environment !== expected.allowedEnvironment) {
    return billingResult('unverified', PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED);
  }
  if (notice.productId !== expected.productId
    || (notice.originalTransactionId?.trim() ?? '') !== expected.originalTransactionId) {
    return billingResult('unverified', 'product_mismatch');
  }
  if (notice.revocationDate != null) return billingResult('inactive', 'revoked');
  const expires = notice.expiresDate;
  if (typeof expires !== 'number' || !Number.isFinite(expires)) {
    return billingResult('unverified', 'missing_expiry');
  }
  return expires > nowMs
    ? billingResult('active', 'subscription_active', expires)
    : billingResult('expired', 'subscription_past_expiry', expires);
}

async function verifySk1Receipt(
  config: AppleStoreConfig,
  request: BillingVerifyRequest,
  environment: Environment,
): Promise<BillingVerifyResult> {
  const extract =
    config.extractReceiptTransactionId ??
    ((receipt: string) => {
      try {
        return new ReceiptUtility().extractTransactionIdFromAppReceipt(receipt);
      } catch {
        return null;
      }
    });
  const transactionId =
    extract(request.purchaseToken) ?? request.transactionId ?? null;
  if (!transactionId) {
    return billingResult('unverified', 'receipt_no_transaction_id');
  }
  // IOS-REL-06A — the allowed environment only; no fallback.
  const info = await loadTransactionStrict(config, transactionId, environment);
  if (info.status !== 'ok') return info.result;
  return evaluateDecoded(config, request, info.payload, environment);
}

async function evaluateDecoded(
  config: AppleStoreConfig,
  request: BillingVerifyRequest,
  payload: JWSTransactionDecodedPayload,
  environment: Environment,
): Promise<BillingVerifyResult> {
  // IOS-REL-06A — FIRST check: a signed environment other than the allowed
  // one is refused before any revoke / grant branch. (The real
  // SignedDataVerifier already refuses a missing or different environment.)
  if (payload.environment != null && payload.environment !== environment) {
    return billingResult('unverified', PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED);
  }
  if (payload.bundleId && payload.bundleId !== config.bundleId) {
    return billingResult('unverified', 'bundle_mismatch');
  }
  const ownedProduct = payload.productId;
  if (!ownedProduct || ownedProduct !== request.productId) {
    return billingResult('unverified', 'product_mismatch');
  }
  if (!isKnownProduct(ownedProduct)) {
    return billingResult('unverified', 'unknown_product');
  }
  if (payload.revocationDate != null) {
    return billingResult('inactive', 'revoked');
  }

  const kind = productKind(ownedProduct)!;
  if (kind === 'lifetime') {
    return billingResult('active', 'lifetime_owned');
  }

  const originalId =
    payload.originalTransactionId ?? payload.transactionId ?? null;
  if (!originalId) {
    return billingResult('unverified', 'missing_transaction_id');
  }

  const result = await subscriptionStatusFor(config, originalId, request.productId, environment);
  // RP-02a — the verified original transaction id lets an App Store refund /
  // revoke notice find this binding later. Internal only (never on the wire).
  // D-186 P1-A — the ownership proof (appAccountToken) is the one of the
  // LATEST verified transaction (the status row the state was read from,
  // set by subscriptionStatusFor), never the presented JWS's token. The
  // presented transaction only adds: FAMILY_SHARED (stricter) and its
  // original purchase date.
  if (result.status !== 'active') return result;
  const presented = presentedOwnershipFields(payload);
  const familyShared = result.appleInAppOwnershipType === 'FAMILY_SHARED'
    || presented.appleInAppOwnershipType === 'FAMILY_SHARED';
  return {
    ...result,
    appleOriginalTransactionId: originalId,
    ...(familyShared
      ? { appleInAppOwnershipType: 'FAMILY_SHARED' }
      : result.appleInAppOwnershipType == null && presented.appleInAppOwnershipType != null
        ? { appleInAppOwnershipType: presented.appleInAppOwnershipType }
        : {}),
    ...(presented.appleOriginalPurchaseDateMs != null
      ? { appleOriginalPurchaseDateMs: presented.appleOriginalPurchaseDateMs }
      : {}),
  };
}

/**
 * D-186 — non-proof facts of the presented VERIFIED transaction: ownership
 * type and original purchase date. Its appAccountToken is deliberately NOT
 * read here (P1-A).
 */
function presentedOwnershipFields(
  payload: JWSTransactionDecodedPayload,
): Pick<BillingVerifyResult, 'appleInAppOwnershipType' | 'appleOriginalPurchaseDateMs'> {
  const out: Pick<BillingVerifyResult, 'appleInAppOwnershipType' | 'appleOriginalPurchaseDateMs'> = {};
  const ownership = typeof payload.inAppOwnershipType === 'string' ? payload.inAppOwnershipType.trim() : '';
  if (ownership) out.appleInAppOwnershipType = ownership;
  const purchased = payload.originalPurchaseDate;
  if (typeof purchased === 'number' && Number.isFinite(purchased)) out.appleOriginalPurchaseDateMs = purchased;
  return out;
}

/** Current state of one subscription from verified App Store status rows. */
async function subscriptionStatusFor(
  config: AppleStoreConfig,
  originalId: string,
  productId: string,
  environment: Environment,
): Promise<BillingVerifyResult> {
  // IOS-REL-06A — status rows of the allowed environment only; no fallback.
  const statuses = await loadStatusesStrict(config, originalId, environment);
  if (statuses.status !== 'ok') return statuses.result;

  // IOS-REL-06A — only rows of the allowed environment count.
  const selected = selectVerifiedAppleStatus(
    statuses.snapshot.statuses.filter((row) => row.environment == null || row.environment === environment),
    productId,
  );
  if (selected.kind === 'none') {
    return billingResult('unverified', 'no_verified_matching_status');
  }
  if (selected.kind === 'ambiguous') {
    return billingResult('unverified', 'ambiguous_subscription_chronology');
  }
  const match = selected.row;
  if (match.revocationDate != null || match.status === Status.REVOKED) {
    return billingResult('inactive', 'revoked');
  }
  const mapped = mapAppleStatus(match.status, match.expiresDate);
  // D-186 P1-A — ownership facts of the SAME verified row the state was read
  // from (the latest transaction). Internal only.
  return mapped.status === 'active' ? { ...mapped, ...latestOwnershipFields(match) } : mapped;
}

/** D-186 P1-A — token (valid UUID, lower-case) and ownership type of the latest verified row. */
function latestOwnershipFields(
  row: VerifiedAppleStatus,
): Pick<BillingVerifyResult, 'appleAppAccountToken' | 'appleInAppOwnershipType'> {
  const out: Pick<BillingVerifyResult, 'appleAppAccountToken' | 'appleInAppOwnershipType'> = {};
  const token = typeof row.appAccountToken === 'string' ? row.appAccountToken.trim() : '';
  if (token && isAppleAccountToken(token)) out.appleAppAccountToken = token.toLowerCase();
  const ownership = typeof row.inAppOwnershipType === 'string' ? row.inAppOwnershipType.trim() : '';
  if (ownership) out.appleInAppOwnershipType = ownership;
  return out;
}

function mapAppleStatus(
  status: number,
  expiresDate?: number,
): BillingVerifyResult {
  const now = Date.now();
  const futureExpiry =
    typeof expiresDate === 'number' &&
    Number.isFinite(expiresDate) &&
    expiresDate > now;

  switch (status) {
    case Status.ACTIVE:
      if (expiresDate == null || !Number.isFinite(expiresDate)) {
        return billingResult('unverified', 'missing_expiry');
      }
      return futureExpiry
        ? billingResult('active', 'subscription_active', expiresDate)
        : billingResult('expired', 'subscription_past_expiry', expiresDate);
    case Status.BILLING_GRACE_PERIOD:
      return billingResult('active', 'grace_period');
    case Status.BILLING_RETRY:
      // Retry alone is not entitlement; require proven future expiry.
      if (expiresDate == null || !Number.isFinite(expiresDate)) {
        return billingResult('unverified', 'billing_retry_missing_expiry');
      }
      return futureExpiry
        ? billingResult('active', 'billing_retry_entitled', expiresDate)
        : billingResult('pending', 'billing_retry');
    case Status.EXPIRED:
      return billingResult('expired', 'subscription_expired');
    case Status.REVOKED:
      return billingResult('inactive', 'revoked');
    default:
      return billingResult('unverified', 'unknown_subscription_status');
  }
}

type VerifiedAppleStatus = AppleSubscriptionSnapshot['statuses'][number];

type AppleStatusSelection =
  | { kind: 'row'; row: VerifiedAppleStatus }
  | { kind: 'none' }
  | { kind: 'ambiguous' };

/**
 * Current authoritative matching row by verified chronology.
 * Never picks historically "best" entitlement over a newer end-state.
 */
function selectVerifiedAppleStatus(
  statuses: VerifiedAppleStatus[],
  productId: string,
): AppleStatusSelection {
  const matching = statuses.filter((s) => s.productId === productId);
  if (matching.length === 0) return { kind: 'none' };
  if (matching.length === 1) return { kind: 'row', row: matching[0] };

  const dated = matching.map((row) => ({
    row,
    t: chronologyMs(row),
  }));
  // Multiple candidates without a total authoritative order → fail closed.
  if (dated.some((d) => d.t == null)) {
    return { kind: 'ambiguous' };
  }
  dated.sort((a, b) => (b.t as number) - (a.t as number));
  const newest = dated[0];
  const tied = dated.filter((d) => d.t === newest.t);
  if (tied.length > 1) {
    const sameOutcome = tied.every(
      (d) =>
        d.row.status === newest.row.status &&
        (d.row.revocationDate != null) === (newest.row.revocationDate != null),
    );
    if (!sameOutcome) return { kind: 'ambiguous' };
  }
  return { kind: 'row', row: newest.row };
}

/** Prefer purchaseDate, then signedDate, then expiresDate. */
function chronologyMs(row: VerifiedAppleStatus): number | null {
  if (typeof row.purchaseDate === 'number' && Number.isFinite(row.purchaseDate)) {
    return row.purchaseDate;
  }
  if (typeof row.signedDate === 'number' && Number.isFinite(row.signedDate)) {
    return row.signedDate;
  }
  if (typeof row.expiresDate === 'number' && Number.isFinite(row.expiresDate)) {
    return row.expiresDate;
  }
  return null;
}

/**
 * Used ONLY by `decodeSignedAppleTransaction` (energy / reading consumables,
 * which refuse a wrong environment downstream). IOS-REL-06A — Premium never
 * reaches this fallback (see `decodePremiumJws`).
 */
async function decodeJwsWithFallback(
  config: AppleStoreConfig,
  jws: string,
  primary: Environment,
): Promise<
  | { status: 'ok'; payload: JWSTransactionDecodedPayload; environment: Environment }
  | { status: 'fail'; result: BillingVerifyResult }
> {
  const order =
    primary === Environment.PRODUCTION
      ? [Environment.PRODUCTION, Environment.SANDBOX]
      : [Environment.SANDBOX, Environment.PRODUCTION];
  let last: BillingVerifyResult = billingResult('unverified', 'jws_invalid');
  for (const environment of order) {
    try {
      const payload = await decodeJws(config, jws, environment);
      return { status: 'ok', payload, environment };
    } catch (error) {
      last = mapVerifyError(error);
      // Only a proven environment mismatch may try the other environment;
      // bundle, signature, retryable and unknown failures stay fail-closed.
      if (last.reason !== 'environment_mismatch') {
        return { status: 'fail', result: last };
      }
    }
  }
  return { status: 'fail', result: last };
}

async function decodeJws(
  config: AppleStoreConfig,
  jws: string,
  environment: Environment,
): Promise<JWSTransactionDecodedPayload> {
  if (config.verifyJws) return config.verifyJws(jws, environment);
  if (environment === Environment.PRODUCTION && config.appAppleId == null) {
    throw Object.assign(new Error('missing_app_apple_id'), {
      appleStatus: 'MISSING_APP_APPLE_ID',
    });
  }
  const verifier = new SignedDataVerifier(
    config.rootCertificates,
    true,
    environment,
    config.bundleId!,
    config.appAppleId ?? undefined,
  );
  return verifier.verifyAndDecodeTransaction(jws);
}

/**
 * IOS-REL-06A — Premium JWS decode in exactly one environment. A proven
 * environment mismatch is `environment_not_allowed`; the other environment
 * is never tried. Other failures keep their existing mapping.
 */
async function decodePremiumJws(
  config: AppleStoreConfig,
  jws: string,
  environment: Environment,
): Promise<
  | { status: 'ok'; payload: JWSTransactionDecodedPayload }
  | { status: 'fail'; result: BillingVerifyResult }
> {
  try {
    return { status: 'ok', payload: await decodeJws(config, jws, environment) };
  } catch (error) {
    const mapped = mapVerifyError(error);
    return {
      status: 'fail',
      result: mapped.reason === 'environment_mismatch'
        ? billingResult('unverified', PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED)
        : mapped,
    };
  }
}

/** IOS-REL-06A — status rows in exactly one environment (no fallback). */
async function loadStatusesStrict(
  config: AppleStoreConfig,
  originalTransactionId: string,
  environment: Environment,
): Promise<
  | { status: 'ok'; snapshot: AppleSubscriptionSnapshot }
  | { status: 'fail'; result: BillingVerifyResult }
> {
  try {
    return { status: 'ok', snapshot: await getStatuses(config, originalTransactionId, environment) };
  } catch {
    // Not found (or any failure) in the allowed environment: the same answer
    // the earlier two-environment loop gave when neither had the transaction.
    // Never definitive: no reflection writes from it.
    return { status: 'fail', result: billingResult('error', 'provider_unavailable') };
  }
}

/** IOS-REL-06A — SK1 transaction read in exactly one environment (no fallback). */
async function loadTransactionStrict(
  config: AppleStoreConfig,
  transactionId: string,
  environment: Environment,
): Promise<
  | { status: 'ok'; payload: JWSTransactionDecodedPayload }
  | { status: 'fail'; result: BillingVerifyResult }
> {
  try {
    const payload = await getTxn(config, transactionId, environment);
    if (!payload) return { status: 'fail', result: billingResult('unverified', 'transaction_not_found') };
    return { status: 'ok', payload };
  } catch (error) {
    // IOS-REL-06A FINAL (1) — "not found in this environment" (Apple's
    // TransactionIdNotFound) gets its own reason so the route never writes it
    // onto an existing binding; status `error` as before. Any other failure
    // (5xx, network, timeout) keeps `provider_unavailable` unchanged.
    return {
      status: 'fail',
      result: isTxnNotFound(error)
        ? billingResult('error', PREMIUM_APPLE_TRANSACTION_NOT_IN_ENVIRONMENT)
        : billingResult('error', 'provider_unavailable'),
    };
  }
}

const TXN_NOT_FOUND = new Set([4040010, 4040005]);

/** Apple TransactionIdNotFound / OriginalTransactionIdNotFound (structured code first). */
function isTxnNotFound(error: unknown): boolean {
  const apiError = error as { httpStatusCode?: number; apiError?: number; errorCode?: number } | null;
  const code = apiError?.apiError ?? apiError?.errorCode;
  if (code != null && TXN_NOT_FOUND.has(Number(code))) return true;
  const message = String((error as { message?: string })?.message ?? error);
  return /TransactionIdNotFound|not found/i.test(message);
}

async function getStatuses(
  config: AppleStoreConfig,
  originalTransactionId: string,
  environment: Environment,
): Promise<AppleSubscriptionSnapshot> {
  if (config.getSubscriptionStatuses) {
    // Test/prod seam must only supply already-verified rows (productId required).
    return config.getSubscriptionStatuses(originalTransactionId, environment);
  }
  const client = apiClient(config, environment);
  const response = await client.getAllSubscriptionStatuses(originalTransactionId);
  const statuses: AppleSubscriptionSnapshot['statuses'] = [];
  for (const group of response.data ?? []) {
    for (const last of group.lastTransactions ?? []) {
      if (!last.signedTransactionInfo) continue;
      try {
        const decoded = await decodeJws(
          config,
          last.signedTransactionInfo,
          environment,
        );
        const productId = decoded.productId?.trim();
        if (!productId) continue;
        if (decoded.bundleId && decoded.bundleId !== config.bundleId) continue;
        // IOS-REL-06A — a row signed for another environment is discarded.
        if (decoded.environment != null && decoded.environment !== environment) continue;
        const rowEnvironment = typeof decoded.environment === 'string' ? decoded.environment : undefined;
        statuses.push({
          status: last.status ?? Status.EXPIRED,
          productId,
          expiresDate: decoded.expiresDate,
          revocationDate: decoded.revocationDate,
          purchaseDate: decoded.purchaseDate,
          signedDate: decoded.signedDate,
          ...(typeof decoded.appAccountToken === 'string' ? { appAccountToken: decoded.appAccountToken } : {}),
          ...(typeof decoded.inAppOwnershipType === 'string' ? { inAppOwnershipType: decoded.inAppOwnershipType } : {}),
          ...(rowEnvironment ? { environment: rowEnvironment } : {}),
        });
      } catch {
        // Discard unverified nested JWS — never keep numeric status alone.
      }
    }
  }
  return { statuses };
}

async function getTxn(
  config: AppleStoreConfig,
  transactionId: string,
  environment: Environment,
): Promise<JWSTransactionDecodedPayload | null> {
  if (config.getTransactionInfo) {
    return config.getTransactionInfo(transactionId, environment);
  }
  const client = apiClient(config, environment);
  const response = await client.getTransactionInfo(transactionId);
  if (!response.signedTransactionInfo) return null;
  return decodeJws(config, response.signedTransactionInfo, environment);
}

function apiClient(
  config: AppleStoreConfig,
  environment: Environment,
): AppStoreServerAPIClient {
  return new AppStoreServerAPIClient(
    normalizePem(config.privateKey!),
    config.keyId!,
    config.issuerId!,
    config.bundleId!,
    environment,
  );
}

export function looksLikeJws(token: string): boolean {
  const parts = token.split('.');
  return parts.length === 3 && parts.every((p) => p.length > 0);
}

export function loadAppleRootCertificates(paths: string[]): Buffer[] {
  const out: Buffer[] = [];
  for (const raw of paths) {
    const path = raw.trim();
    if (!path || !existsSync(path)) continue;
    out.push(readFileSync(path));
  }
  return out;
}

function toEnv(value: 'Production' | 'Sandbox'): Environment {
  return value === 'Sandbox' ? Environment.SANDBOX : Environment.PRODUCTION;
}

function normalizePem(key: string): string {
  return key.includes('\\n') ? key.replace(/\\n/g, '\n') : key;
}

/**
 * Apple's `VerificationException` has an empty message and carries its reason
 * in `status`, so a structured status is authoritative whenever present. An
 * unrecognized structured status fails closed; the message mapper only serves
 * legacy errors that carry no numeric status.
 */
function mapVerifyError(error: unknown): BillingVerifyResult {
  const status = structuredVerificationStatus(error);
  if (status === 'absent') return mapVerifyErrorMessage(error);
  switch (status) {
    case VerificationStatus.INVALID_ENVIRONMENT:
      return billingResult('unverified', 'environment_mismatch');
    case VerificationStatus.INVALID_APP_IDENTIFIER:
      return billingResult('unverified', 'bundle_mismatch');
    case VerificationStatus.VERIFICATION_FAILURE:
    case VerificationStatus.INVALID_CHAIN_LENGTH:
    case VerificationStatus.INVALID_CERTIFICATE:
    case VerificationStatus.FAILURE:
      return billingResult('unverified', 'jws_invalid');
    case VerificationStatus.RETRYABLE_VERIFICATION_FAILURE:
    case VerificationStatus.OK:
    default:
      return billingResult('error', 'provider_unavailable');
  }
}

function structuredVerificationStatus(
  error: unknown,
): VerificationStatus | 'unknown' | 'absent' {
  const status =
    error instanceof VerificationException
      ? error.status
      : (error as { status?: unknown } | null)?.status;
  if (typeof status !== 'number') {
    return error instanceof VerificationException ? 'unknown' : 'absent';
  }
  return isVerificationStatus(status) ? status : 'unknown';
}

function isVerificationStatus(value: number): value is VerificationStatus {
  return Number.isInteger(value) && typeof VerificationStatus[value] === 'string';
}

function mapVerifyErrorMessage(error: unknown): BillingVerifyResult {
  const message = String((error as { message?: string })?.message ?? error);
  if (/MISSING_APP_APPLE_ID/i.test(message)) {
    return billingResult('error', 'missing_app_apple_id');
  }
  if (/INVALID_APP_IDENTIFIER|bundle/i.test(message)) {
    return billingResult('unverified', 'bundle_mismatch');
  }
  if (/INVALID_ENVIRONMENT/i.test(message)) {
    return billingResult('unverified', 'environment_mismatch');
  }
  if (/VERIFICATION|signature|certificate|INVALID/i.test(message)) {
    return billingResult('unverified', 'jws_invalid');
  }
  return billingResult('error', 'provider_unavailable');
}

/** Signed transaction only. Does not decide Premium or a reading credit. */
export async function decodeSignedAppleTransaction(
  config: AppleStoreConfig,
  jws: string,
): Promise<
  | { ok: true; payload: JWSTransactionDecodedPayload; environment: 'Production' | 'Sandbox' }
  | { ok: false; reason: string }
> {
  const decoded = await decodeJwsWithFallback(config, jws, toEnv(config.preferEnvironment));
  if (decoded.status !== 'ok') {
    return { ok: false, reason: decoded.result.reason ?? 'unverified' };
  }
  return {
    ok: true,
    payload: decoded.payload,
    environment: decoded.environment === Environment.SANDBOX ? 'Sandbox' : 'Production',
  };
}