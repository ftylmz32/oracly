/**
 * Recovers a Play purchase whose first verify never committed.
 * No stored account tag, a pending purchase, or a foreign token is not entitled.
 */
import type { BillingVerifyResult } from './types.js';
import type { BillingAccountTagStore } from './billing-account-tags.js';
import {
  purchaseBindingKey,
  type EntitlementBindingRepository,
  type PlayAckWrite,
} from './entitlement-repository.js';
import { premiumPlayAckWrite, readPurchaseTimeMs, reflectDisposition } from './premium-play-ack.js';
import { productKind } from './catalog.js';

/**
 * D-204 — thrown by the RTDN wiring (server.ts) for a `retryable` recovery so
 * the notice handler answers the existing G10B 503 (Pub/Sub redelivers). Not
 * a generic error: only this class turns into a 503; every other throw keeps
 * the pre-D-204 handling.
 */
export class PremiumRecoveryRetryableError extends Error {
  constructor() {
    super('premium_recovery_retryable');
    this.name = 'PremiumRecoveryRetryableError';
  }
}

/**
 * Outcomes. `rejected` is PERMANENT (another live owner, or a deleted /
 * being-deleted account): nothing is written, nothing is acknowledged.
 * `retryable` (D-204) is TRANSIENT: a storage read (owner pre-check, account
 * tag), the Play verify (D-205: throw or a non-definitive answer) or the
 * claim transaction (incl. the deletion-barrier read) failed —
 * nothing is written or acknowledged, and the caller must let the notice be
 * redelivered instead of closing it. No retry loop here.
 */
export type PremiumRecoveryOutcome = 'swept' | 'claimed' | 'unowned' | 'pending' | 'rejected' | 'retryable';

export async function recoverUncommittedPremiumPurchase(input: {
  purchaseToken: string;
  productId: string | null;
  peekOwner: (bindingKey: string) => Promise<string | null>;
  tags: BillingAccountTagStore | null;
  verify: (productId: string, purchaseToken: string) => Promise<BillingVerifyResult>;
  claimWithPlayAck?: EntitlementBindingRepository['claimWithPlayAck'];
  claim: EntitlementBindingRepository['claim'];
  sweep: () => Promise<void>;
  nowMs: number;
}): Promise<PremiumRecoveryOutcome> {
  const bindingKey = purchaseBindingKey('android', input.purchaseToken);
  let owner: string | null;
  try {
    owner = await input.peekOwner(bindingKey);
  } catch {
    // D-204 — storage read failed: transient, never "unowned".
    return 'retryable';
  }
  if (owner) {
    await input.sweep();
    return 'swept';
  }
  const productId = input.productId?.trim() ?? '';
  if (!productId || !input.tags) return 'unowned';
  let result: BillingVerifyResult;
  try {
    result = await input.verify(productId, input.purchaseToken);
  } catch {
    // D-205 — the Play read itself failed: transient, never "unowned".
    return 'retryable';
  }
  if (result.status === 'pending') return 'pending';
  // D-205 (RECOVERY-PLAY-VERIFY-TRANSIENT) — only a definitive Play answer
  // (the same `reflectDisposition` the verify route uses before it writes a
  // non-active snapshot) closes the notice as `unowned`. Provider / network /
  // 401 / 403 / 429 / 5xx / not configured / unknown state is `retryable`.
  if (result.status !== 'active') return reflectDisposition(result) === 'write' ? 'unowned' : 'retryable';
  const tag = result.playAccountTag?.trim().toLowerCase() ?? '';
  let row: Awaited<ReturnType<BillingAccountTagStore['lookup']>> = null;
  if (tag) {
    try {
      row = await input.tags.lookup(tag);
    } catch {
      // D-204 — account-tag read failed: transient, never "unowned".
      return 'retryable';
    }
  }
  const kind = productKind(productId);
  if (!row || !kind) return 'unowned';
  const meta = {
    platform: 'android' as const,
    productId,
    entitlement: {
      status: result.status,
      expiryAtMs: result.expiryAtMs ?? null,
      verifiedAtMs: input.nowMs,
      kind,
    },
  };
  const purchaseTimeMs = readPurchaseTimeMs(result);
  // D-216 — shared builder (Faz 1 gate; id = ackJobId = binding document id).
  const ack: PlayAckWrite | null = result.acknowledgementPending === true
    ? premiumPlayAckWrite({
        identityKey: row.identityKey,
        productId,
        purchaseToken: input.purchaseToken,
        nowMs: input.nowMs,
        ...(purchaseTimeMs != null ? { purchaseTimeMs } : {}),
      })
    : null;
  let outcome: Awaited<ReturnType<EntitlementBindingRepository['claim']>>;
  try {
    outcome = ack && input.claimWithPlayAck
      ? await input.claimWithPlayAck(bindingKey, row.identityKey, meta, ack)
      : await input.claim(bindingKey, row.identityKey, meta);
  } catch {
    // D-204 — a throwing claim committed nothing it can prove: transient.
    return 'retryable';
  }
  // D-203 — exhaustive: a new claim outcome is a compile error here, never a
  // silent "claimed". A deleted / being-deleted account is rejected (no sweep / ack).
  // D-204 — `error` (transaction / barrier-read failure, entitlement-repository
  // claimInTransaction) is transient: retryable, NOT a permanent rejection.
  switch (outcome) {
    case 'owned_by_other':
    case 'account_deleted':
      return 'rejected';
    case 'error':
      return 'retryable';
    case 'claimed':
    case 'already_owned':
      break;
    default: {
      const unhandled: never = outcome;
      throw new Error(`unhandled_claim_outcome:${String(unhandled)}`);
    }
  }
  await input.sweep();
  return 'claimed';
}
