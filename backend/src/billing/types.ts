/** Billing verify outcomes — matches Flutter PremiumVerifyResult statuses. */

export type BillingStatus =
  | 'active'
  | 'inactive'
  | 'pending'
  | 'expired'
  | 'error'
  | 'unverified';

export type BillingVerifyResult = {
  status: BillingStatus;
  reason?: string;
  /**
   * SMD1-E1 — internal only, computed by the store verifiers when they
   * already have a concrete authoritative expiry (a subscription's
   * `expiryTime`/`expiresDate`). Never a Soulmate-specific value, never
   * client-supplied. `routes/billing.ts` MUST NOT forward this to the
   * client response — it exists only to let the route persist a real
   * expiry onto the existing `purchaseBindings` record, closing the
   * "purchase once, treated as Premium forever" gap. Absent for lifetime
   * products (no expiry concept) and for states with no concrete expiry
   * (grace period, pending, error, etc.).
   */
  expiryAtMs?: number;
  /**
   * Internal only. True when Play still requires acknowledgement.
   * Never forwarded on the verify wire response.
   */
  acknowledgementPending?: boolean;
  /** Internal. Play obfuscated account tag. Never sent on the verify wire. */
  playAccountTag?: string;
  /**
   * RP-02a — internal only. Apple original transaction id read from the
   * VERIFIED signed transaction (never the client's `transactionId`). Set on
   * an `active` iOS result so the binding can later be found by an App Store
   * refund / revoke notice. Never sent on the verify wire.
   */
  appleOriginalTransactionId?: string;
  /**
   * D-186 — internal only. `appAccountToken` of the VERIFIED Apple
   * transaction, lower-case, present only when it is a valid UUID (the
   * server-issued account UUID the purchase was started with). Never sent
   * on the verify wire.
   */
  appleAppAccountToken?: string;
  /** D-186 — internal only. Verified `inAppOwnershipType` (PURCHASED / FAMILY_SHARED). */
  appleInAppOwnershipType?: string;
  /** D-186 — internal only. Verified `originalPurchaseDate` (epoch ms). */
  appleOriginalPurchaseDateMs?: number;
};

/**
 * D-186 — verify reasons of the iOS Premium single-owner claim. The wire
 * carries only these codes: never a token, an Apple id or an identity.
 */
export const IOS_OWNERSHIP_REVIEW_REASON = 'ownership_review_required';
export const IOS_OWNERSHIP_UNAVAILABLE_REASON = 'ownership_check_unavailable';
export const ACCOUNT_DELETED_REASON = 'account_deleted';
/**
 * D-189 — an operator DENIED this requester's ownership review (permanent
 * for this request, unlike `ownership_check_unavailable`, a transient
 * failure). Not an unconditional ban: an operator `reopen` or the
 * requester's own appAccountToken on the latest Apple transaction re-opens it.
 */
export const IOS_OWNERSHIP_DENIED_REASON = 'ownership_review_denied';
/**
 * D-189 — `active` reason of the requester's FIRST successful verify after an
 * operator grant (one-time marker on the ownership document); later
 * verifies answer the normal active reason.
 */
export const IOS_OWNERSHIP_RECOVERED_REASON = 'ownership_recovered';

export type PlayAcknowledgeResult = {
  ok: boolean;
  /** Do not retry: the purchase cannot be acknowledged. */
  permanent: boolean;
  already: boolean;
};

export type BillingVerifyRequest = {
  platform: 'android' | 'ios';
  productId: string;
  purchaseToken: string;
  transactionId?: string;
};

export type StoreVerifier = {
  readonly configured: boolean;
  verify(request: BillingVerifyRequest): Promise<BillingVerifyResult>;
  /** Google Play only. Absent on Apple. */
  acknowledge?(request: BillingVerifyRequest): Promise<PlayAcknowledgeResult>;
  /**
   * RP-02a — Apple only. Fresh App Store read of one iOS Premium
   * subscription by its original transaction id (verified status rows).
   */
  readAppleSubscription?(originalTransactionId: string, productId: string): Promise<BillingVerifyResult>;
  /**
   * D-188 — Apple only. App Store "Look Up Order ID" (Production only).
   * Auxiliary purchase evidence for an operator review; never account
   * ownership proof (K2).
   */
  lookUpAppleOrder?(orderId: string): Promise<AppleOrderLookupResult>;
};

/**
 * D-188 — result of an Apple Order ID lookup: only facts of cryptographically
 * verified transactions of this app. Never the order id, a raw JWS or an
 * appAccountToken (nothing is stored). `unavailable` also covers Sandbox,
 * where Apple does not offer the API.
 */
export type AppleOrderLookupResult =
  | {
      result: 'found';
      transactions: Array<{
        originalTransactionId: string;
        productId: string;
        inAppOwnershipType?: string;
        revoked: boolean;
      }>;
    }
  | { result: 'not_found' | 'invalid' | 'unavailable' };

export type BillingProviders = {
  google?: StoreVerifier;
  apple?: StoreVerifier;
};

export function billingResult(
  status: BillingStatus,
  reason?: string,
  expiryAtMs?: number,
): BillingVerifyResult {
  const result: BillingVerifyResult = { status };
  if (reason) result.reason = reason;
  if (expiryAtMs != null) result.expiryAtMs = expiryAtMs;
  return result;
}