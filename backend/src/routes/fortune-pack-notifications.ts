/**
 * Play RTDN and App Store Server Notifications V2.
 * Neither route grants fortune credits. The paid-reading flag stays the
 * switch for ledger changes. Push and JWS failures are refused.
 * G10B — Play Premium notices are reflected (fresh Play read, existing
 * binding only) independently of that flag.
 * RP-02a — App Store Premium refund / revoke / reversal notices likewise
 * (fresh App Store read, existing iOS binding only).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { createAppleNotificationVerifier, type AppleNoticeResult } from '../billing/apple-notification.js';
import { configuredFortuneProductIds } from '../billing/fortune-pack-catalog.js';
import {
  handleAppleNotification,
  handlePlayNotification,
  PREMIUM_VOIDED_STILL_ACTIVE,
  premiumProductIds,
  type FortuneNotificationDeps,
} from '../billing/fortune-pack-notifications.js';
import { createPlayPushAuthorizer } from '../billing/play-push-auth.js';
import { createFortunePackVerifier, type FortunePackVerifier } from '../billing/fortune-pack-store.js';
import { createEntitlementRepository, type EntitlementBindingRepository } from '../billing/entitlement-repository.js';
import { reflectApplePremiumNotice } from '../billing/premium-status-reflect.js';
import type { StoreVerifier } from '../billing/types.js';
import { createBillingProviders } from '../billing/verify.js';
import { logSafe } from '../logging.js';
import type { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';
import type { SharedWindowStore } from '../rate-limit/shared-window-store.js';

export type FortuneNotificationRouteOptions = {
  ledger?: FirestoreReadingCreditLedger | null;
  verifier?: FortunePackVerifier;
  authorizePlayPush?: (authorization: string | undefined) => Promise<boolean>;
  verifyAppleNotification?: (signedPayload: string) => Promise<AppleNoticeResult>;
  sharedWindowStore?: SharedWindowStore;
  onPremiumPurchase?: (purchaseToken: string, productId: string | null) => Promise<void>;
  /** G10B — Premium status reflection (premium-status-reflect). */
  reflectPremium?: FortuneNotificationDeps['reflectPremium'];
  /** RP-02a — iOS Premium refund / revoke reflection. Defaults to the configured store. */
  reflectApplePremium?: FortuneNotificationDeps['reflectApplePremium'];
  /** PO FIX 22 — energy pack refund / cancel notices (composition root; Play QA only). */
  energyNotice?: FortuneNotificationDeps['energyNotice'];
};

/**
 * RP-02a — default iOS reflection: the configured entitlement store (the same
 * shared durable Firestore client the billing routes use) and a fresh App
 * Store read. Never claims, never grants.
 */
function defaultApplePremiumReflect(config: AppConfig): NonNullable<FortuneNotificationDeps['reflectApplePremium']> {
  let repository: EntitlementBindingRepository | null = null;
  let apple: StoreVerifier | null = null;
  return async (originalTransactionId, productId) => {
    repository ??= createEntitlementRepository(config);
    apple ??= createBillingProviders(config).apple;
    const store = apple;
    return reflectApplePremiumNotice({
      originalTransactionId,
      productId,
      repository,
      read: async (original, product) => store.readAppleSubscription
        ? store.readAppleSubscription(original, product)
        : { status: 'unverified', reason: 'provider_not_configured' },
    });
  };
}

export async function registerFortunePackNotificationRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: FortuneNotificationRouteOptions = {},
): Promise<void> {
  const deps: FortuneNotificationDeps = {
    enabled: config.paidReadingCreditsRequired,
    ledger: options.ledger ?? null,
    verifier: options.verifier ?? createFortunePackVerifier(config),
    playPackageName: config.playPackageName,
    appleBundleId: config.appleBundleId,
    appleEnvironment: config.appleBundleId ? config.applePreferEnvironment : null,
    premiumProductIds: premiumProductIds(),
    fortuneProductIds: new Set(configuredFortuneProductIds(config.fortunePackIds)),
    authorizePlayPush: options.authorizePlayPush ?? createPlayPushAuthorizer(config),
    verifyAppleNotification: options.verifyAppleNotification ?? createAppleNotificationVerifier(config),
    onPremiumPurchase: options.onPremiumPurchase,
    reflectPremium: options.reflectPremium,
    reflectApplePremium: options.reflectApplePremium ?? defaultApplePremiumReflect(config),
    energyNotice: options.energyNotice,
  };
  const limit = createRetryableLimit(
    config.billingRateLimitMax,
    config.billingRateLimitWindowMs,
    options.sharedWindowStore,
  );

  app.post('/v1/billing/fortune-packs/notifications/google', { preHandler: [limit] }, async (request, reply) => {
    const result = await handlePlayNotification(deps, request.headers.authorization, request.body);
    logNotice(request, 'play_rtdn', result);
    // G10B P1-1(c) — voided at Play but still active on a fresh read: kept,
    // flagged for review. Reason code and a count only; no token or identity.
    if (result.body.reason === PREMIUM_VOIDED_STILL_ACTIVE) {
      logSafe(request.log, 'warn', 'play_rtdn_premium_voided_still_active', {
        requestId: request.requestId || String(request.id),
        operation: 'play_rtdn',
        status: result.http,
        errorCode: PREMIUM_VOIDED_STILL_ACTIVE,
        ackAttention: 1,
      });
    }
    return reply.code(result.http).send(result.body);
  });

  app.post('/v1/billing/fortune-packs/notifications/apple', { preHandler: [limit] }, async (request, reply) => {
    const result = await handleAppleNotification(deps, request.body);
    logNotice(request, 'apple_notification', result);
    return reply.code(result.http).send(result.body);
  });
}

function logNotice(
  request: FastifyRequest,
  operation: string,
  result: { http: number; body: Record<string, unknown> },
): void {
  logSafe(request.log, result.http >= 500 ? 'error' : 'info', operation, {
    requestId: request.requestId || String(request.id),
    operation,
    status: result.http,
    errorCode: typeof result.body.reason === 'string' ? result.body.reason : undefined,
  });
}

function createRetryableLimit(max: number, windowMs: number, shared?: SharedWindowStore) {
  const hits = new Map<string, number[]>();
  return async function notificationRateLimit(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const key = `fortune-notice:${request.ip || 'unknown'}`;
    if (shared && !(await shared.consume('fortune-notice', key, max, windowMs))) {
      await reply.code(503).send({ status: 'pending', reason: 'rate_limited' });
      return;
    }
    if (shared) return;
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= max) {
      await reply.code(503).send({ status: 'pending', reason: 'rate_limited' });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
  };
}
