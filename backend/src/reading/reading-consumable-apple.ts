/**
 * Interprets an already-signed App Store transaction. This function does not
 * verify a signature and is not a sandbox pass.
 */
import { readingCommerceProduct } from './reading-commerce-catalog.js';

export type AppleConsumablePayload = {
  bundleId?: string | null;
  productId?: string | null;
  transactionId?: string | null;
  revocationDate?: number | null;
  type?: string | null;
};

export type AppleConsumableDecision =
  | { ok: true; transactionId: string; environment: 'Production' | 'Sandbox' }
  | { ok: false; reason: 'bundle_mismatch' | 'product_mismatch' | 'revoked' | 'invalid'; transactionId?: string };

export function interpretAppleConsumable(
  payload: AppleConsumablePayload,
  expected: { bundleId: string; productId: string; environment: 'Production' | 'Sandbox' },
): AppleConsumableDecision {
  if (!readingCommerceProduct(expected.productId)) return { ok: false, reason: 'invalid' };
  if (payload.bundleId && payload.bundleId !== expected.bundleId) {
    return { ok: false, reason: 'bundle_mismatch' };
  }
  if (!payload.productId || payload.productId !== expected.productId) {
    return { ok: false, reason: 'product_mismatch' };
  }
  const transactionId = payload.transactionId?.trim() ?? '';
  if (payload.revocationDate != null) {
    return { ok: false, reason: 'revoked', transactionId: transactionId || undefined };
  }
  if (payload.type != null && payload.type !== 'Consumable') return { ok: false, reason: 'invalid' };
  if (!transactionId) return { ok: false, reason: 'invalid' };
  return { ok: true, transactionId, environment: expected.environment };
}

export type AppleEnvironmentName = 'Production' | 'Sandbox';

/**
 * D-211 — the ONLY App Store environment a reading-credit ledger accepts.
 * The Play QA ledger (`readingBillingQa`, already bound to the QA database
 * and QA service) → Sandbox only, so real money never lands in QA. Every
 * other process (production, staging, local) → Production only, so a
 * Sandbox / TestFlight transaction never creates a real credit.
 */
export function readingAppleAllowedEnvironment(billingQa: boolean): AppleEnvironmentName {
  return billingQa ? 'Sandbox' : 'Production';
}

/**
 * D-211 — trust checks on a signature-verified transaction, after
 * `interpretAppleConsumable` (Economy K2):
 * - the environment whose certificate chain verified the JWS must be the
 *   allowed one (no Production → Sandbox fallback acceptance);
 * - the signed `environment` field, when present, must agree;
 * - `type` must be `Consumable` (a missing type is not accepted);
 * - `inAppOwnershipType` must be `PURCHASED` (missing → refused).
 */
export function appleConsumableTrust(input: {
  verifiedEnvironment: AppleEnvironmentName;
  allowedEnvironment: AppleEnvironmentName;
  signedEnvironment?: unknown;
  type?: unknown;
  inAppOwnershipType?: unknown;
}): { ok: true } | { ok: false; reason: 'environment_not_allowed' | 'invalid' } {
  if (input.verifiedEnvironment !== input.allowedEnvironment) {
    return { ok: false, reason: 'environment_not_allowed' };
  }
  if (input.signedEnvironment != null && String(input.signedEnvironment) !== input.verifiedEnvironment) {
    return { ok: false, reason: 'environment_not_allowed' };
  }
  if (input.type !== 'Consumable') return { ok: false, reason: 'invalid' };
  if (input.inAppOwnershipType !== 'PURCHASED') return { ok: false, reason: 'invalid' };
  return { ok: true };
}

/**
 * D-211 — the verified transaction's `appAccountToken`, trimmed and
 * lower-cased; null when absent. A present but malformed value is returned
 * as is so the ownership check treats it as a mismatch, never as "absent".
 */
export function verifiedAppleAccountToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const token = value.trim().toLowerCase();
  return token ? token : null;
}
