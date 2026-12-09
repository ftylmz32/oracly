/** Deep Tarot: Premium is not charged Gems while legacy mode stays for others. */

import { describe, expect, it } from 'vitest';
import type { ValidatedRequest } from '../src/ai/validate-request.js';
import { admitDeepTarot } from '../src/reading/tarot-premium-gate.js';
import type { SoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { testConfig } from './helpers-core.js';

const DEEP = {
  operation: 'tarot_reading',
  cards: [{}, {}, {}],
} as unknown as ValidatedRequest;

const ONE = {
  operation: 'tarot_reading',
  cards: [{}],
} as unknown as ValidatedRequest;

function guard(premium: boolean): SoulmateEntitlementGuard {
  return {
    async isPremiumActive() {
      return premium;
    },
    async isReviewAccessActive() {
      return false;
    },
  };
}

describe('Deep Tarot legacy mode does not debit Premium', () => {
  const config = testConfig();

  it('an active Premium member skips the Gem path', async () => {
    const result = await admitDeepTarot({
      validated: DEEP,
      identity: 'user-premium',
      idempotencyKey: 'tarot-op-12345678',
      config,
      guard: guard(true),
      passes: undefined,
      nowMs: 1,
    });
    expect(config.deepTarotAccessMode).toBe('legacy_gems');
    expect(result.action).toBe('premium');
  });

  it('a non-member stays on the legacy Gem path', async () => {
    const result = await admitDeepTarot({
      validated: DEEP,
      identity: 'user-gems',
      idempotencyKey: 'tarot-op-12345678',
      config,
      guard: guard(false),
      passes: undefined,
      nowMs: 1,
    });
    expect(result.action).toBe('legacy');
  });

  it('one card is never gated', async () => {
    const result = await admitDeepTarot({
      validated: ONE,
      identity: 'user-gems',
      idempotencyKey: null,
      config,
      guard: guard(false),
      passes: undefined,
      nowMs: 1,
    });
    expect(result.action).toBe('skip');
  });
});
