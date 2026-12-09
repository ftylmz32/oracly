/**
 * G10B — reflects the CURRENT Google Play state of an already-bound Android
 * Premium purchase onto its existing `purchaseBindings` snapshot.
 *
 * Triggered by a store notice (RTDN) or by a definitive Play acknowledge
 * close. A notice body is never trusted: it only says "something changed";
 * Play is read again here (subscriptionsv2 / products.get = source of truth).
 *
 *  - No binding, no owner, not Android, or not a Premium product → nothing
 *    is read from Play and nothing is written (`unowned`).
 *  - Only a definitive Play answer is written, through the existing
 *    `recordStatus` (owner check, deletion barrier, monotonic snapshot time).
 *  - Anything transient or uncertain (provider/network/timeout/429/5xx,
 *    401/403, missing credentials, unknown state, storage failure) writes
 *    nothing — the existing entitlement is kept — and returns `retry`.
 *  - Ownership never changes, nothing is claimed, nothing is granted: an
 *    `active` answer only refreshes the same owner's same binding.
 *  - Only the binding of this one purchase token is touched. Other tokens of
 *    the same identity and Apple bindings are separate documents.
 *
 * Never logs. Never returns the token or the identity.
 */
import { isProductAllowedForPlatform, productKind } from './catalog.js';
import {
  APPLE_BINDING_LOOKUP_LIMIT,
  purchaseBindingKey,
  type EntitlementBindingRepository,
  type EntitlementStatusMeta,
  type RecordStatusOutcome,
} from './entitlement-repository.js';
import { reflectDisposition } from './premium-play-ack.js';
import type { BillingStatus, BillingVerifyResult } from './types.js';

export type PremiumReflectOutcome =
  | { result: 'unowned' }
  | { result: 'recorded'; status: BillingStatus }
  | { result: 'stale' }
  | { result: 'skipped'; reason: 'not_owned' | 'account_deleted' }
  | { result: 'retry'; reason: string };

export type PremiumReflectInput = {
  purchaseToken: string;
  repository: Pick<EntitlementBindingRepository, 'recordStatus' | 'peekBinding'>;
  /** Fresh Play read for this product + token. Never the notice body. */
  verify: (productId: string, purchaseToken: string) => Promise<BillingVerifyResult>;
  /**
   * Snapshot time: taken BEFORE the Play request starts (G10B P2-2). A slow
   * read that started earlier can then never overwrite a newer one.
   */
  now?: () => number;
};

/**
 * G10B P2-1 — a definitive Play answer the caller ALREADY read (ack sweep /
 * recover terminal close). No second Play call. `readStartedAtMs` is when
 * that read started.
 */
export type PremiumVerifiedReflectInput = {
  purchaseToken: string;
  productId: string;
  repository: Pick<EntitlementBindingRepository, 'recordStatus' | 'peekBinding'>;
  verified: BillingVerifyResult;
  readStartedAtMs: number;
};

type OwnedBinding = { bindingKey: string; identityKey: string; productId: string; kind: 'subscription' | 'lifetime' };

/** Existing Android Premium binding of this token, or an outcome to return. */
async function ownedBinding(
  repository: PremiumReflectInput['repository'],
  purchaseToken: string,
): Promise<OwnedBinding | PremiumReflectOutcome> {
  const token = purchaseToken?.trim() ?? '';
  if (!token) return { result: 'unowned' };
  if (!repository.peekBinding) return { result: 'retry', reason: 'binding_lookup_unavailable' };
  const bindingKey = purchaseBindingKey('android', token);
  let binding;
  try {
    binding = await repository.peekBinding(bindingKey);
  } catch {
    return { result: 'retry', reason: 'binding_unavailable' };
  }
  if (!binding || !binding.identityKey) return { result: 'unowned' };
  if (binding.platform != null && binding.platform !== 'android') return { result: 'unowned' };
  const productId = binding.productId ?? '';
  const kind = productKind(productId);
  if (!kind) return { result: 'unowned' };
  return { bindingKey, identityKey: binding.identityKey, productId, kind };
}

function isOutcome(value: OwnedBinding | PremiumReflectOutcome): value is PremiumReflectOutcome {
  return (value as PremiumReflectOutcome).result !== undefined;
}

/** Only a definitive answer is written, through recordStatus (owner, barrier, monotonic). */
async function writeReflection(
  repository: PremiumReflectInput['repository'],
  owned: OwnedBinding,
  verified: BillingVerifyResult,
  readStartedAtMs: number,
): Promise<PremiumReflectOutcome> {
  if (reflectDisposition(verified) !== 'write') {
    return { result: 'retry', reason: verified.reason ?? verified.status };
  }
  const entitlement: EntitlementStatusMeta = {
    status: verified.status,
    expiryAtMs: verified.expiryAtMs ?? null,
    verifiedAtMs: readStartedAtMs,
    kind: owned.kind,
  };
  const outcome = await repository.recordStatus(owned.bindingKey, owned.identityKey, entitlement);
  switch (outcome) {
    case 'recorded':
      return { result: 'recorded', status: verified.status };
    case 'stale':
      return { result: 'stale' };
    case 'not_owned':
    case 'account_deleted':
      return { result: 'skipped', reason: outcome };
    default:
      return { result: 'retry', reason: 'binding_write_failed' };
  }
}

/** G10B P2-1 — reflect an already-read definitive answer (no Play call). */
export async function reflectVerifiedPremiumStatus(input: PremiumVerifiedReflectInput): Promise<PremiumReflectOutcome> {
  const owned = await ownedBinding(input.repository, input.purchaseToken);
  if (isOutcome(owned)) return owned;
  // The answer was read for this product; a binding for another product is not touched.
  if (owned.productId !== input.productId) return { result: 'unowned' };
  return writeReflection(input.repository, owned, input.verified, input.readStartedAtMs);
}

/**
 * RP-02a — iOS counterpart for App Store refund / revoke / refund-reversed
 * notices. Same contract as the Android reflection above:
 *  - only existing iOS bindings carrying this VERIFIED Apple original
 *    transaction id AND the same Premium product are touched (`unowned`
 *    otherwise — nothing is read from Apple, nothing written);
 *  - Apple is read again (status rows of that original transaction); the
 *    notice body is never the answer;
 *  - only a definitive answer is written, through the existing owner-checked,
 *    deletion-barrier, monotonic `recordStatus` path; anything else is
 *    `retry` and the existing entitlement is kept;
 *  - other bindings (other purchases, Android, other users) are other
 *    documents and are never read or written here. Fortune credits are not
 *    involved.
 */
export type ApplePremiumReflectInput = {
  originalTransactionId: string;
  productId: string;
  repository: Pick<EntitlementBindingRepository, 'findAppleBindings' | 'recordStatusByDocId'>;
  /** Fresh App Store read for this original transaction + product. */
  read: (originalTransactionId: string, productId: string) => Promise<BillingVerifyResult>;
  now?: () => number;
};

/** Apple answers that state access definitively; everything else is retried. */
const APPLE_DEFINITIVE_NO_ACCESS = new Set(['revoked', 'subscription_expired', 'subscription_past_expiry']);

function appleDefinitive(verified: BillingVerifyResult): boolean {
  if (verified.status === 'active') return true;
  return (verified.status === 'inactive' || verified.status === 'expired')
    && APPLE_DEFINITIVE_NO_ACCESS.has(verified.reason ?? '');
}

export async function reflectApplePremiumNotice(input: ApplePremiumReflectInput): Promise<PremiumReflectOutcome> {
  const originalId = input.originalTransactionId?.trim() ?? '';
  const productId = input.productId?.trim() ?? '';
  if (!originalId || productKind(productId) !== 'subscription' || !isProductAllowedForPlatform(productId, 'ios')) {
    return { result: 'unowned' };
  }
  const { findAppleBindings, recordStatusByDocId } = input.repository;
  if (!findAppleBindings || !recordStatusByDocId) {
    return { result: 'retry', reason: 'binding_lookup_unavailable' };
  }
  let found;
  try {
    found = await findAppleBindings.call(input.repository, originalId);
  } catch {
    return { result: 'retry', reason: 'binding_unavailable' };
  }
  // D-182 — more bindings than one notice may refresh: write none (no silent
  // partial revoke), read nothing from Apple, answer retry (503).
  if (found.length > APPLE_BINDING_LOOKUP_LIMIT) {
    return { result: 'retry', reason: 'binding_overflow' };
  }
  const owned = found.filter(({ snapshot }) =>
    snapshot.identityKey
    && snapshot.platform === 'ios'
    && snapshot.productId === productId);
  if (owned.length === 0) return { result: 'unowned' };
  // Stamp before the request: an older read never overwrites a newer one.
  const readStartedAtMs = (input.now ?? Date.now)();
  let verified: BillingVerifyResult;
  try {
    verified = await input.read(originalId, productId);
  } catch {
    verified = { status: 'error', reason: 'provider_unavailable' };
  }
  if (!appleDefinitive(verified)) {
    return { result: 'retry', reason: verified.reason ?? verified.status };
  }
  const entitlement: EntitlementStatusMeta = {
    status: verified.status,
    expiryAtMs: verified.expiryAtMs ?? null,
    verifiedAtMs: readStartedAtMs,
    kind: 'subscription',
  };
  const outcomes: RecordStatusOutcome[] = [];
  for (const { docId, snapshot } of owned) {
    outcomes.push(await recordStatusByDocId.call(input.repository, docId, snapshot.identityKey!, entitlement));
  }
  if (outcomes.includes('error')) return { result: 'retry', reason: 'binding_write_failed' };
  if (outcomes.includes('recorded')) return { result: 'recorded', status: verified.status };
  if (outcomes.includes('stale')) return { result: 'stale' };
  return { result: 'skipped', reason: outcomes.includes('account_deleted') ? 'account_deleted' : 'not_owned' };
}

export async function reflectPremiumStatus(input: PremiumReflectInput): Promise<PremiumReflectOutcome> {
  const owned = await ownedBinding(input.repository, input.purchaseToken);
  if (isOutcome(owned)) return owned;
  // G10B P2-2 — stamp before the request: the read happened no earlier than this.
  const readStartedAtMs = (input.now ?? Date.now)();
  let verified: BillingVerifyResult;
  try {
    verified = await input.verify(owned.productId, input.purchaseToken.trim());
  } catch {
    verified = { status: 'error', reason: 'provider_unavailable' };
  }
  return writeReflection(input.repository, owned, verified, readStartedAtMs);
}
