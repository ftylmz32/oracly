/** Apple App Store Server API + SignedDataVerifier entitlement checks. */

import { readFileSync, existsSync } from 'node:fs';
import {
  AppStoreServerAPIClient,
  Environment,
  OrderLookupStatus,
  ReceiptUtility,
  SignedDataVerifier,
  Status,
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
  /** Prefer Production; Sandbox fallback on transaction-not-found. */
  preferEnvironment: 'Production' | 'Sandbox';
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
  }>;
};

const TXN_NOT_FOUND = new Set([4040010, 4040005]);

export function createAppleStoreVerifier(
  config: AppleStoreConfig,
): StoreVerifier {
  return {
    get configured() {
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
      try {
        if (looksLikeJws(request.purchaseToken)) {
          return await verifySk2(config, request);
        }
        return await verifySk1Receipt(config, request);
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
      try {
        return await subscriptionStatusFor(config, originalId, productId, toEnv(config.preferEnvironment));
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
): Promise<BillingVerifyResult> {
  const primary = toEnv(config.preferEnvironment);
  const decoded = await decodeJwsWithFallback(config, request.purchaseToken, primary);
  if (decoded.status !== 'ok') return decoded.result;
  return evaluateDecoded(config, request, decoded.payload, decoded.environment);
}

async function verifySk1Receipt(
  config: AppleStoreConfig,
  request: BillingVerifyRequest,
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
  const primary = toEnv(config.preferEnvironment);
  const info = await loadTransactionWithFallback(config, transactionId, primary);
  if (info.status !== 'ok') return info.result;
  return evaluateDecoded(config, request, info.payload, info.environment);
}

async function evaluateDecoded(
  config: AppleStoreConfig,
  request: BillingVerifyRequest,
  payload: JWSTransactionDecodedPayload,
  environment: Environment,
): Promise<BillingVerifyResult> {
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
  const statuses = await loadStatusesWithFallback(config, originalId, environment);
  if (statuses.status !== 'ok') return statuses.result;

  const selected = selectVerifiedAppleStatus(
    statuses.snapshot.statuses,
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

async function loadStatusesWithFallback(
  config: AppleStoreConfig,
  originalTransactionId: string,
  primary: Environment,
): Promise<
  | { status: 'ok'; snapshot: AppleSubscriptionSnapshot }
  | { status: 'fail'; result: BillingVerifyResult }
> {
  const order =
    primary === Environment.PRODUCTION
      ? [Environment.PRODUCTION, Environment.SANDBOX]
      : [Environment.SANDBOX, Environment.PRODUCTION];
  let last: BillingVerifyResult = billingResult('error', 'provider_unavailable');
  for (const environment of order) {
    try {
      const snapshot = await getStatuses(config, originalTransactionId, environment);
      return { status: 'ok', snapshot };
    } catch (error) {
      if (isTxnNotFound(error) && environment === order[0]) {
        last = billingResult('unverified', 'transaction_not_found');
        continue;
      }
      last = billingResult('error', 'provider_unavailable');
      if (isTxnNotFound(error)) continue;
      return { status: 'fail', result: last };
    }
  }
  return { status: 'fail', result: last };
}

async function loadTransactionWithFallback(
  config: AppleStoreConfig,
  transactionId: string,
  primary: Environment,
): Promise<
  | { status: 'ok'; payload: JWSTransactionDecodedPayload; environment: Environment }
  | { status: 'fail'; result: BillingVerifyResult }
> {
  const order =
    primary === Environment.PRODUCTION
      ? [Environment.PRODUCTION, Environment.SANDBOX]
      : [Environment.SANDBOX, Environment.PRODUCTION];
  let last: BillingVerifyResult = billingResult('unverified', 'transaction_not_found');
  for (const environment of order) {
    try {
      const payload = await getTxn(config, transactionId, environment);
      if (!payload) {
        last = billingResult('unverified', 'transaction_not_found');
        continue;
      }
      return { status: 'ok', payload, environment };
    } catch (error) {
      if (isTxnNotFound(error) && environment === order[0]) {
        last = billingResult('unverified', 'transaction_not_found');
        continue;
      }
      last = billingResult('error', 'provider_unavailable');
      if (isTxnNotFound(error)) continue;
      return { status: 'fail', result: last };
    }
  }
  return { status: 'fail', result: last };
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
        statuses.push({
          status: last.status ?? Status.EXPIRED,
          productId,
          expiresDate: decoded.expiresDate,
          revocationDate: decoded.revocationDate,
          purchaseDate: decoded.purchaseDate,
          signedDate: decoded.signedDate,
          ...(typeof decoded.appAccountToken === 'string' ? { appAccountToken: decoded.appAccountToken } : {}),
          ...(typeof decoded.inAppOwnershipType === 'string' ? { inAppOwnershipType: decoded.inAppOwnershipType } : {}),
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

function isTxnNotFound(error: unknown): boolean {
  const apiError = error as { httpStatusCode?: number; apiError?: number; errorCode?: number };
  const code = apiError.apiError ?? apiError.errorCode;
  if (code != null && TXN_NOT_FOUND.has(Number(code))) return true;
  const message = String((error as { message?: string })?.message ?? error);
  return /TransactionIdNotFound|not found/i.test(message);
}