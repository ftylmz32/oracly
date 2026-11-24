/**
 * Server Premium authority = a currently-active verified PURCHASE binding
 * OR a currently-active server-held REVIEW grant. Nothing the client sends
 * (body flags, headers, local review flags) is consulted. Each source fails
 * closed on its own; review grants are ignored entirely while review access
 * is disabled (env kill switch) or has no durable store.
 *
 * Used by every Premium gate (Deep Tarot, Soulmate route + durable worker,
 * Luna) because production wiring hands this guard to all of them.
 */
import type { AppConfig } from '../config.js';
import type { ServerClock } from '../reading/clock.js';
import { systemClock, toEpochMs } from '../reading/clock.js';
import type { SoulmateEntitlementGuard } from '../reading/soulmate-entitlement-guard.js';
import type { ReviewAccessRepository } from './review-access-repository.js';

export class ReviewAwarePremiumGuard implements SoulmateEntitlementGuard {
  constructor(
    private readonly purchases: SoulmateEntitlementGuard,
    private readonly reviews: ReviewAccessRepository | null,
    private readonly config: Pick<AppConfig, 'reviewAccessEnabled'>,
    private readonly clock: ServerClock = systemClock(),
  ) {}

  async isPremiumActive(ownerUserId: string): Promise<boolean> {
    let purchased = false;
    try {
      purchased = await this.purchases.isPremiumActive(ownerUserId);
    } catch {
      purchased = false;
    }
    if (purchased) return true;
    return this.isReviewAccessActive(ownerUserId);
  }

  /** Active server-held reviewer grant only (never a purchase). Fails closed. */
  async isReviewAccessActive(ownerUserId: string): Promise<boolean> {
    if (!this.config.reviewAccessEnabled || !this.reviews) return false;
    try {
      return await this.reviews.isActive(ownerUserId, toEpochMs(this.clock.now()));
    } catch {
      return false;
    }
  }
}
