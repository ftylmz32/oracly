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
};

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
};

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