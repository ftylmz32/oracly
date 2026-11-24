/**
 * Store reviewer access to personal fortunes (the single / 3 / 10 fortune
 * packs) without a purchase.
 *
 * A reviewer account with an ACTIVE server-held review grant that has no
 * spendable, reserved or held fortune credit receives ONE credit through the
 * existing fortune ledger (`grant`, source `review_access`). From there the
 * unchanged paid-reading pipeline reserves, consumes, refunds or holds it
 * exactly like a purchased credit — no parallel payment path, no client flag.
 *
 * Bounds: one credit at a time, and at most `fortuneDailyMax` per account per
 * Turkey day (provider cost guard). Grant keys are `review-access:<day>:<slot>`
 * so a retried issue never doubles a credit. Normal accounts are never
 * touched: the guard below answers true only for an active review grant, and
 * every failure leaves the account exactly as it was (fail closed).
 */
import type { AppConfig } from '../config.js';
import { systemClock, toEpochMs, type ServerClock } from '../reading/clock.js';
import type { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';
import type { SoulmateEntitlementGuard } from '../reading/soulmate-entitlement-guard.js';
import type { ReviewAccessRepository } from './review-access-repository.js';

export type ReviewFortuneIssue = 'issued' | 'not_reviewer' | 'has_credit' | 'daily_limit' | 'unavailable';

export class ReviewFortuneCredits {
  constructor(
    private readonly ledger: FirestoreReadingCreditLedger,
    private readonly reviews: ReviewAccessRepository,
    private readonly guard: SoulmateEntitlementGuard,
    private readonly config: Pick<AppConfig, 'reviewAccessEnabled'>,
    private readonly clock: ServerClock = systemClock(),
  ) {}

  /**
   * Issues one review credit when this reviewer has none. For an account
   * whose review access ended (revoked, expired, code retired, kill switch),
   * any unused review credit is revoked first, so ended access never leaves
   * a free reading. Never throws; called before every access check and every
   * paid reservation.
   */
  async ensureCredit(identityKey: string): Promise<ReviewFortuneIssue> {
    try {
      const active =
        this.config.reviewAccessEnabled &&
        this.guard.isReviewAccessActive != null &&
        (await this.guard.isReviewAccessActive(identityKey));
      if (!active) {
        // Only accounts that ever held a review grant can own review credits.
        if (await this.reviews.hasRecord(identityKey)) {
          await this.ledger.revokeUnusedReviewCredits(identityKey);
        }
        return 'not_reviewer';
      }
      const summary = await this.ledger.accountSummary(identityKey);
      if (summary.available > 0 || summary.reserved > 0 || summary.held > 0) return 'has_credit';
      const slot = await this.reviews.claimFortuneSlot(identityKey, toEpochMs(this.clock.now()));
      if (!slot.granted) {
        if (slot.reason === 'daily_limit') return 'daily_limit';
        await this.ledger.revokeUnusedReviewCredits(identityKey);
        return 'not_reviewer';
      }
      await this.ledger.grant({
        ownerUserId: identityKey,
        units: 1,
        grantKey: `review-access:${slot.day}:${slot.slot}`,
        source: 'review_access',
      });
      return 'issued';
    } catch {
      return 'unavailable';
    }
  }
}
