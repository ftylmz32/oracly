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
import { ackJobId } from './premium-play-ack.js';
import { productKind } from './catalog.js';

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
}): Promise<'swept' | 'claimed' | 'unowned' | 'pending' | 'rejected'> {
  const bindingKey = purchaseBindingKey('android', input.purchaseToken);
  if (await input.peekOwner(bindingKey)) {
    await input.sweep();
    return 'swept';
  }
  const productId = input.productId?.trim() ?? '';
  if (!productId || !input.tags) return 'unowned';
  const result = await input.verify(productId, input.purchaseToken);
  if (result.status === 'pending') return 'pending';
  if (result.status !== 'active') return 'unowned';
  const tag = result.playAccountTag?.trim().toLowerCase() ?? '';
  const row = tag ? await input.tags.lookup(tag) : null;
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
  const ack: PlayAckWrite | null = result.acknowledgementPending === true
    ? {
        id: ackJobId('android', input.purchaseToken),
        identityKey: row.identityKey,
        platform: 'android',
        productId,
        purchaseToken: input.purchaseToken,
        attempts: 0,
        createdAtMs: input.nowMs,
        nextAttemptAtMs: input.nowMs,
        status: 'pending',
        lastReason: 'awaiting_ack',
      }
    : null;
  const outcome = ack && input.claimWithPlayAck
    ? await input.claimWithPlayAck(bindingKey, row.identityKey, meta, ack)
    : await input.claim(bindingKey, row.identityKey, meta);
  if (outcome === 'owned_by_other' || outcome === 'error') return 'rejected';
  await input.sweep();
  return 'claimed';
}
