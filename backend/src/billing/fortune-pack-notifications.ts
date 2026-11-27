/**
 * Store refund and cancellation notices for fortune packs.
 * A notice never grants credits. Premium notices do not touch this ledger.
 * The live store state is read again before any credit is revoked.
 * Apple REFUND_REVERSED restores unused credits only after that read says
 * the same transaction is purchased again. Play has no such proof, so a
 * purchased Play recheck never mints or restores credits.
 */
import { PREMIUM_PRODUCTS } from './catalog.js';
import type { AppleNoticeResult, VerifiedAppleNotice } from './apple-notification.js';
import type { FortunePackVerifier, FortuneVerification } from './fortune-pack-store.js';
import type { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';

export type NotificationReply = {
  http: 200 | 401 | 503;
  body: Record<string, unknown>;
};

export type FortuneNotificationDeps = {
  enabled: boolean;
  ledger: FirestoreReadingCreditLedger | null;
  verifier: FortunePackVerifier;
  playPackageName: string;
  appleBundleId: string | null;
  appleEnvironment: 'Production' | 'Sandbox' | null;
  premiumProductIds: ReadonlySet<string>;
  fortuneProductIds: ReadonlySet<string>;
  authorizePlayPush: (authorization: string | undefined) => Promise<boolean>;
  verifyAppleNotification: (signedPayload: string) => Promise<AppleNoticeResult>;
  /** Recovers a committed Premium acknowledge. Never grants a fortune credit. */
  onPremiumPurchase?: (purchaseToken: string, productId: string | null) => Promise<void>;
};

type NoticeIntent = 'revoke' | 'observe' | 'restore';

type Recheck = {
  notificationId: string;
  platform: 'android' | 'ios';
  productId: string;
  canonicalId: string;
  eventAtMs: number;
  intent: NoticeIntent;
};

export function planPlayNotification(
  body: Record<string, unknown>,
  expectedPackageName: string,
  premiumProductIds: ReadonlySet<string>,
  fortuneProductIds: ReadonlySet<string>,
):
  | { action: 'reject'; reason: string }
  | { action: 'ignore'; reason: string }
  | { action: 'premium_ack'; purchaseToken: string; productId: string | null; eventAtMs: number }
  | { action: 'recheck'; intent: 'revoke' | 'observe'; productId: string | null; purchaseToken: string; eventAtMs: number }
  | { action: 'local'; intent: 'revoke' | 'observe'; purchaseToken: string; eventAtMs: number } {
  const packageName = asString(body.packageName);
  if (!packageName || packageName !== expectedPackageName) {
    return { action: 'reject', reason: 'package_mismatch' };
  }
  const eventAtMs = numberOrZero(body.eventTimeMillis);
  if (body.testNotification) return { action: 'ignore', reason: 'test' };
  const subscription = record(body.subscriptionNotification);
  if (subscription) {
    const token = asString(subscription.purchaseToken);
    if (!token) return { action: 'ignore', reason: 'premium' };
    return {
      action: 'premium_ack',
      purchaseToken: token,
      productId: asString(subscription.subscriptionId),
      eventAtMs,
    };
  }
  if (body.pendingRefundReviewNotification) {
    return { action: 'ignore', reason: 'premium' };
  }
  const oneTime = record(body.oneTimeProductNotification);
  if (oneTime) {
    const token = asString(oneTime.purchaseToken);
    const sku = asString(oneTime.sku);
    const type = Number(oneTime.notificationType);
    if (!token) return { action: 'reject', reason: 'invalid_notification' };
    if (sku && premiumProductIds.has(sku)) {
      return { action: 'premium_ack', purchaseToken: token, productId: sku, eventAtMs };
    }
    const intent = type === 2 ? 'revoke' : type === 1 ? 'observe' : null;
    if (!intent) return { action: 'ignore', reason: 'unsupported' };
    if (sku && fortuneProductIds.has(sku)) {
      return { action: 'recheck', intent, productId: sku, purchaseToken: token, eventAtMs };
    }
    return { action: 'local', intent, purchaseToken: token, eventAtMs };
  }
  const voided = record(body.voidedPurchaseNotification);
  if (voided) {
    const token = asString(voided.purchaseToken);
    const productType = Number(voided.productType);
    if (!token) return { action: 'reject', reason: 'invalid_notification' };
    if (productType === 1) return { action: 'ignore', reason: 'premium' };
    if (productType !== 2) return { action: 'ignore', reason: 'unsupported' };
    return { action: 'local', intent: 'revoke', purchaseToken: token, eventAtMs };
  }
  return { action: 'ignore', reason: 'unsupported' };
}

export function planAppleNotification(
  notice: VerifiedAppleNotice,
  premiumProductIds: ReadonlySet<string>,
  fortuneProductIds: ReadonlySet<string>,
):
  | { action: 'ignore'; reason: string }
  | { action: 'recheck'; intent: NoticeIntent; productId: string | null }
  | { action: 'local'; intent: 'revoke' | 'observe' } {
  if (premiumProductIds.has(notice.productId)) return { action: 'ignore', reason: 'premium' };
  const fortune = fortuneProductIds.has(notice.productId);
  if (notice.notificationType === 'REFUND' || notice.notificationType === 'REVOKE') {
    if (fortune) return { action: 'recheck', intent: 'revoke', productId: notice.productId };
    return { action: 'local', intent: 'revoke' };
  }
  if (notice.notificationType === 'REFUND_REVERSED') {
    if (!fortune) return { action: 'ignore', reason: 'unknown_product' };
    return { action: 'recheck', intent: 'restore', productId: notice.productId };
  }
  if (notice.notificationType === 'REFUND_DECLINED') {
    if (!fortune) return { action: 'ignore', reason: 'unknown_product' };
    return { action: 'recheck', intent: 'observe', productId: notice.productId };
  }
  if (notice.notificationType === 'ONE_TIME_CHARGE') {
    if (!fortune) return { action: 'ignore', reason: 'unknown_product' };
    return { action: 'recheck', intent: 'observe', productId: notice.productId };
  }
  if (notice.notificationType === 'CONSUMPTION_REQUEST') {
    return { action: 'ignore', reason: 'consumption_request' };
  }
  return { action: 'ignore', reason: fortune ? 'unsupported' : 'unknown_product' };
}

export async function handlePlayNotification(
  deps: FortuneNotificationDeps,
  authorization: string | undefined,
  body: unknown,
): Promise<NotificationReply> {
  const allowed = await deps.authorizePlayPush(authorization).catch(() => false);
  if (!allowed) return rejected('push_unauthorized');
  if (!deps.enabled) return ignored('fortune_packs_disabled');
  const message = record(record(body)?.message);
  const messageId = asString(message?.messageId);
  const encoded = asString(message?.data);
  if (!messageId || !encoded) return ignored('invalid_notification');
  const decoded = decodeJson(Buffer.from(encoded, 'base64').toString('utf8'));
  if (!decoded) return ignored('invalid_notification');
  const plan = planPlayNotification(
    decoded,
    deps.playPackageName,
    deps.premiumProductIds,
    deps.fortuneProductIds,
  );
  if (plan.action === 'reject') return ignored(plan.reason);
  if (plan.action === 'ignore') return ignored(plan.reason);
  if (plan.action === 'premium_ack') {
    await deps.onPremiumPurchase?.(plan.purchaseToken, plan.productId).catch(() => undefined);
    return ignored('premium');
  }
  const token = plan.purchaseToken;
  let productId = plan.action === 'recheck' ? plan.productId : null;
  if (!productId) {
    const local = await deps.ledger?.inspectPurchase(`android\0${token}`);
    if (!local) return ignored('unknown_product');
    productId = local.productId;
  }
  return settle(deps, {
    notificationId: `play:${messageId}`,
    platform: 'android',
    productId,
    canonicalId: token,
    eventAtMs: plan.eventAtMs,
    intent: plan.intent,
  });
}

export async function handleAppleNotification(
  deps: FortuneNotificationDeps,
  body: unknown,
): Promise<NotificationReply> {
  const signedPayload = asString(record(body)?.signedPayload);
  if (!signedPayload) return rejected('invalid_notification');
  const verified = await deps.verifyAppleNotification(signedPayload).catch(() => ({
    ok: false as const,
    reason: 'signature_invalid' as const,
  }));
  if (!verified.ok) return rejected(verified.reason);
  if (!deps.enabled) return ignored('fortune_packs_disabled');
  if (!deps.appleBundleId || verified.notice.bundleId !== deps.appleBundleId) {
    return ignored('bundle_mismatch');
  }
  if (!deps.appleEnvironment || verified.notice.environment !== deps.appleEnvironment) {
    return ignored('environment_mismatch');
  }
  const plan = planAppleNotification(verified.notice, deps.premiumProductIds, deps.fortuneProductIds);
  if (plan.action === 'ignore') return ignored(plan.reason);
  let productId = plan.action === 'recheck' ? plan.productId : null;
  if (!productId) {
    const local = await deps.ledger?.inspectPurchase(`ios\0${verified.notice.transactionId}`);
    if (!local) return ignored('unknown_product');
    productId = local.productId;
  }
  return settle(deps, {
    notificationId: `apple:${verified.notice.notificationUUID}`,
    platform: 'ios',
    productId,
    canonicalId: verified.notice.transactionId,
    eventAtMs: verified.notice.signedDate,
    intent: plan.intent,
  });
}

export async function reconcileFortuneNotice(
  deps: FortuneNotificationDeps,
  notificationId: string,
): Promise<NotificationReply> {
  if (!deps.enabled || !deps.ledger) return ignored('fortune_packs_disabled');
  const notice = await deps.ledger.readNotice(notificationId);
  if (!notice) return ignored('notice_missing');
  if (notice.status === 'applied') return { http: 200, body: { status: 'replayed' } };
  const canonicalId = notice.storeKey.startsWith(`${notice.platform}\0`)
    ? notice.storeKey.slice(notice.platform.length + 1)
    : '';
  if (!canonicalId) return ignored('invalid_notification');
  return settle(deps, {
    notificationId,
    platform: notice.platform,
    productId: notice.productId,
    canonicalId,
    eventAtMs: notice.eventAtMs,
    intent: notice.intent,
  });
}

async function settle(deps: FortuneNotificationDeps, item: Recheck): Promise<NotificationReply> {
  if (!deps.ledger) return { http: 503, body: { status: 'error', reason: 'credit_store_unavailable' } };
  const prior = await deps.ledger.readNotice(item.notificationId);
  if (prior?.status === 'applied') return { http: 200, body: { status: 'replayed' } };
  let verified: FortuneVerification;
  try {
    verified = await deps.verifier.verify({
      platform: item.platform,
      productId: item.productId,
      purchaseToken: item.canonicalId,
      transactionId: item.platform === 'ios' ? item.canonicalId : undefined,
      expectedPackageName: deps.playPackageName,
      expectedBundleId: deps.appleBundleId,
    });
  } catch {
    await deps.ledger.savePendingNotice(pendingFrom(item));
    return { http: 503, body: { status: 'pending', reason: 'provider_unavailable' } };
  }
  if (verified.kind === 'unavailable') {
    await deps.ledger.savePendingNotice(pendingFrom(item));
    return { http: 503, body: { status: 'pending', reason: verified.reason } };
  }
  if (item.intent === 'restore' && verified.kind === 'pending') {
    await deps.ledger.savePendingNotice(pendingFrom(item));
    return { http: 503, body: { status: 'pending', reason: 'reversal_not_confirmed' } };
  }
  if (verified.kind === 'rejected' || verified.kind === 'pending') {
    await deps.ledger.markNoticeApplied(pendingFrom(item));
    return ignored(verified.reason);
  }
  if (item.intent === 'restore') {
    const confirmed = verified.kind === 'purchased'
      && verified.canonicalId === item.canonicalId
      && verified.productId === item.productId;
    if (!confirmed) {
      await deps.ledger.savePendingNotice(pendingFrom(item));
      return { http: 503, body: { status: 'pending', reason: 'reversal_not_confirmed' } };
    }
    const restored = await deps.ledger.restoreRevokedFromPurchase({
      notificationId: item.notificationId,
      storeKey: `${item.platform}\0${verified.canonicalId}`,
      platform: item.platform,
      productId: item.productId,
      eventAtMs: item.eventAtMs,
    });
    return { http: 200, body: { status: restored.disposition, restored: restored.restored } };
  }
  if (verified.kind === 'purchased') {
    await deps.ledger.markNoticeApplied(pendingFrom(item));
    return {
      http: 200,
      body: {
        status: 'observed',
        reason: item.intent === 'revoke' ? 'stale_notification' : 'not_granted',
      },
    };
  }
  if (verified.canonicalId !== item.canonicalId) return ignored('store_app_mismatch');
  const result = await deps.ledger.applyStoreRevocation({
    notificationId: item.notificationId,
    storeKey: `${item.platform}\0${verified.canonicalId}`,
    platform: item.platform,
    productId: item.productId,
    eventAtMs: item.eventAtMs,
  });
  return {
    http: 200,
    body: { status: result.disposition, revoked: result.revoked, retained: result.retained },
  };
}

function pendingFrom(item: Recheck) {
  return {
    notificationId: item.notificationId,
    storeKey: `${item.platform}\0${item.canonicalId}`,
    platform: item.platform,
    productId: item.productId,
    intent: item.intent,
    eventAtMs: item.eventAtMs,
  };
}

export function premiumProductIds(): ReadonlySet<string> {
  return new Set(Object.keys(PREMIUM_PRODUCTS));
}

function ignored(reason: string): NotificationReply {
  return { http: 200, body: { status: 'ignored', reason } };
}

function rejected(reason: string): NotificationReply {
  return { http: 401, body: { status: 'rejected', reason } };
}

function record(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function numberOrZero(value: unknown): number {
  const parsed = typeof value === 'string' || typeof value === 'number' ? Number(value) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

function decodeJson(value: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(value));
  } catch {
    return null;
  }
}
