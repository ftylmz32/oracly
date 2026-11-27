import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { MemoryBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import { recoverUncommittedPremiumPurchase } from '../src/billing/premium-purchase-recovery.js';
import type { BillingVerifyResult } from '../src/billing/types.js';

const subject = 'firebase-user-a';
const tag = createHash('sha256').update(subject).digest('hex');

function active(accountTag: string | undefined, status: BillingVerifyResult['status'] = 'active'): BillingVerifyResult {
  return {
    status,
    acknowledgementPending: status === 'active',
    playAccountTag: accountTag,
  };
}

describe('uncommitted premium purchase recovery', () => {
  it('claims the stored account when the first verify never committed', async () => {
    const tags = new MemoryBillingAccountTagStore();
    await tags.remember({ tag, subject, identityKey: 'owner-a', atMs: 1 });
    const claims: string[] = [];
    const result = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'token-1',
      productId: 'app.oracly.premium.monthly',
      peekOwner: async () => null,
      tags,
      verify: async () => active(tag),
      claim: async (_key, identity) => {
        claims.push(identity);
        return 'claimed';
      },
      sweep: async () => undefined,
      nowMs: 10,
    });
    expect(result).toBe('claimed');
    expect(claims).toEqual(['owner-a']);
  });

  it('does not entitle or acknowledge a pending or untagged purchase', async () => {
    const tags = new MemoryBillingAccountTagStore();
    await tags.remember({ tag, subject, identityKey: 'owner-a', atMs: 1 });
    let claimed = false;
    const pending = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'token-2',
      productId: 'app.oracly.premium.monthly',
      peekOwner: async () => null,
      tags,
      verify: async () => active(tag, 'pending'),
      claim: async () => {
        claimed = true;
        return 'claimed';
      },
      sweep: async () => undefined,
      nowMs: 10,
    });
    const untagged = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'token-3',
      productId: 'app.oracly.premium.monthly',
      peekOwner: async () => null,
      tags,
      verify: async () => active(undefined),
      claim: async () => {
        claimed = true;
        return 'claimed';
      },
      sweep: async () => undefined,
      nowMs: 10,
    });
    expect(pending).toBe('pending');
    expect(untagged).toBe('unowned');
    expect(claimed).toBe(false);
  });

  it('rejects a tag that does not hash to the stored subject', async () => {
    const tags = new MemoryBillingAccountTagStore();
    await tags.remember({ tag, subject: 'someone-else', identityKey: 'owner-b', atMs: 1 });
    const result = await recoverUncommittedPremiumPurchase({
      purchaseToken: 'token-4',
      productId: 'app.oracly.premium.monthly',
      peekOwner: async () => null,
      tags,
      verify: async () => active(tag),
      claim: async () => 'claimed',
      sweep: async () => undefined,
      nowMs: 10,
    });
    expect(result).toBe('unowned');
  });
});
