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
import type { PremiumReflectOutcome } from './premium-status-reflect.js';
import { PremiumRecoveryRetryableError } from './premium-purchase-recovery.js';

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
  /**
   * G10B — reflects the fresh Play state onto an existing Premium binding
   * (premium-status-reflect). Never claims, never grants. Independent of the
   * fortune-pack flag. `retry` → the notice is answered 503 for redelivery.
   */
  reflectPremium?: (purchaseToken: string) => Promise<PremiumReflectOutcome>;
  /**
   * RP-02a — iOS counterpart: reflects a fresh App Store read onto the
   * existing iOS Premium binding(s) of this verified original transaction.
   * Never claims, never grants. Independent of the fortune-pack flag.
   * A missing hook keeps the pre-RP-02a replies.
   */
  reflectApplePremium?: (
    originalTransactionId: string,
    productId: string,
    /** IOS-REL-06A — the verified notice (read only by the JWS-only review reflection). */
    notice?: VerifiedAppleNotice,
  ) => Promise<PremiumReflectOutcome>;
  /**
   * IOS-REL-06A — the ONLY App Store environment of Premium in this process
   * (service isolation). When set, a Premium notice of any other environment
   * is ignored before anything is read or written. Fortune / energy notices
   * do not read it.
   */
  applePremiumEnvironment?: 'Production' | 'Sandbox' | null;
  /**
   * PO FIX 22 — energy pack notices (composition root; Play QA only).
   * Independent of the fortune-pack flag. Null → not an energy purchase: the
   * caller continues with the unchanged fortune path. A missing hook keeps
   * the pre-FIX-22 replies.
   */
  energyNotice?: (notice: EnergyStoreNotice) => Promise<NotificationReply | null>;
};

/** A notice the energy hook may own. Android `productId` is null for a voided purchase (no sku). */
export type EnergyStoreNotice =
  | { platform: 'android'; noticeId: string; purchaseToken: string; productId: string | null; intent: 'revoke' | 'observe' }
  | { platform: 'ios'; noticeId: string; notice: VerifiedAppleNotice };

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
  /** G10B — voided subscription: Premium only (no fortune subscriptions exist). */
  | { action: 'premium_reflect'; purchaseToken: string; eventAtMs: number }
  /** G10B — voided one-time purchase: Premium binding first, else the fortune revoke path. */
  | { action: 'voided_one_time'; purchaseToken: string; eventAtMs: number }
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
    // G10B — the notice says only that the purchase was voided; the reflect
    // reads Play again before anything is written.
    if (productType === 1) return { action: 'premium_reflect', purchaseToken: token, eventAtMs };
    if (productType !== 2) return { action: 'ignore', reason: 'unsupported' };
    return { action: 'voided_one_time', purchaseToken: token, eventAtMs };
  }
  return { action: 'ignore', reason: 'unsupported' };
}

export function planAppleNotification(
  notice: VerifiedAppleNotice,
  premiumProductIds: ReadonlySet<string>,
  fortuneProductIds: ReadonlySet<string>,
):
  | { action: 'ignore'; reason: string }
  /** RP-02a — Premium refund / revoke / reversal: fresh App Store read, existing binding only. */
  | { action: 'premium_reflect'; intent: 'revoke' | 'restore' }
  | { action: 'recheck'; intent: NoticeIntent; productId: string | null }
  | { action: 'local'; intent: 'revoke' | 'observe' } {
  if (premiumProductIds.has(notice.productId)) {
    // RP-02a — these used to be ignored here, before the REFUND / REVOKE
    // checks below, so an iOS Premium refund never reached the entitlement.
    if (notice.notificationType === 'REFUND' || notice.notificationType === 'REVOKE') {
      return { action: 'premium_reflect', intent: 'revoke' };
    }
    if (notice.notificationType === 'REFUND_REVERSED') {
      return { action: 'premium_reflect', intent: 'restore' };
    }
    return { action: 'ignore', reason: 'premium' };
  }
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
  // G10B — Premium notices are handled whatever the fortune-pack flag says;
  // every fortune path below still answers `fortune_packs_disabled` exactly
  // as before when the flag is off (authorization above stays first).
  const fortuneOff = () => ignored('fortune_packs_disabled');
  const message = record(record(body)?.message);
  const messageId = asString(message?.messageId);
  const encoded = asString(message?.data);
  if (!messageId || !encoded) return deps.enabled ? ignored('invalid_notification') : fortuneOff();
  const decoded = decodeJson(Buffer.from(encoded, 'base64').toString('utf8'));
  if (!decoded) return deps.enabled ? ignored('invalid_notification') : fortuneOff();
  const plan = planPlayNotification(
    decoded,
    deps.playPackageName,
    deps.premiumProductIds,
    deps.fortuneProductIds,
  );
  if (plan.action === 'premium_ack') {
    // D-204 — only a recovery that reports a transient storage / barrier
    // failure answers the existing G10B 503 (Pub/Sub redelivers; no retry
    // loop here). Every other throw keeps the pre-D-204 handling.
    let recoveryRetryable = false;
    await deps.onPremiumPurchase?.(plan.purchaseToken, plan.productId).catch((error: unknown) => {
      if (error instanceof PremiumRecoveryRetryableError) recoveryRetryable = true;
    });
    if (recoveryRetryable) return premiumReply({ result: 'retry', reason: 'recovery_unavailable' });
    return premiumReply(await reflectPremium(deps, plan.purchaseToken));
  }
  if (plan.action === 'premium_reflect') {
    return premiumReply(await reflectPremium(deps, plan.purchaseToken), { voided: true });
  }
  if (plan.action === 'voided_one_time') {
    const reflected = await reflectPremium(deps, plan.purchaseToken);
    if (reflected && reflected.result !== 'unowned') return premiumReply(reflected, { voided: true });
    // Not a Premium binding: the existing fortune-pack revoke path.
  }
  if (plan.action === 'voided_one_time' || plan.action === 'local') {
    const energy = await energyNotice(deps, {
      platform: 'android',
      noticeId: `play:${messageId}`,
      purchaseToken: plan.purchaseToken,
      productId: plan.action === 'local' ? asString(record(decoded.oneTimeProductNotification)?.sku) : null,
      intent: plan.action === 'local' ? plan.intent : 'revoke',
    });
    if (energy) return energy;
  }
  if (!deps.enabled) return fortuneOff();
  if (plan.action === 'reject') return ignored(plan.reason);
  if (plan.action === 'ignore') return ignored(plan.reason);
  const token = plan.purchaseToken;
  const intent = plan.action === 'voided_one_time' ? 'revoke' : plan.intent;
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
    intent,
  });
}

/** PO FIX 22 — never throws; a failing hook answers 503 so the store redelivers. */
async function energyNotice(
  deps: FortuneNotificationDeps,
  notice: EnergyStoreNotice,
): Promise<NotificationReply | null> {
  if (!deps.energyNotice) return null;
  try {
    return await deps.energyNotice(notice);
  } catch {
    return { http: 503, body: { status: 'pending', reason: 'energy_notice_failed' } };
  }
}

/** G10B P1-1(c) — reply reason when a voided Premium purchase is still active at Play. */
export const PREMIUM_VOIDED_STILL_ACTIVE = 'premium_voided_still_active';

/** G10B — never throws; a missing hook keeps the pre-G10B Premium behaviour. */
async function reflectPremium(
  deps: FortuneNotificationDeps,
  purchaseToken: string,
): Promise<PremiumReflectOutcome | null> {
  if (!deps.reflectPremium) return null;
  try {
    return await deps.reflectPremium(purchaseToken);
  } catch {
    return { result: 'retry', reason: 'reflect_failed' };
  }
}

/**
 * G10B — Premium notice reply. 2xx acknowledges the Pub/Sub message; a
 * transient Play/storage failure answers 503 so Pub/Sub redelivers (the
 * same retryable shape the fortune path already uses). Reason codes only.
 */
function premiumReply(
  outcome: PremiumReflectOutcome | null,
  notice: { voided?: boolean } = {},
): NotificationReply {
  if (!outcome || outcome.result === 'unowned') return ignored('premium');
  switch (outcome.result) {
    case 'recorded':
      // G10B P1-1(c) — Play says voided but the fresh read is still active:
      // access is kept (the store is the authority), never a silent success.
      if (notice.voided && outcome.status === 'active') {
        return { http: 200, body: { status: 'reflected', reason: PREMIUM_VOIDED_STILL_ACTIVE } };
      }
      return { http: 200, body: { status: 'reflected', reason: 'premium_recorded' } };
    case 'stale':
      return { http: 200, body: { status: 'reflected', reason: 'premium_stale' } };
    case 'skipped':
      return ignored(`premium_${outcome.reason}`);
    case 'retry':
      return { http: 503, body: { status: 'pending', reason: `premium_retry_${reasonCode(outcome.reason)}` } };
  }
}

function reasonCode(value: string): string {
  const code = value.toLowerCase().replace(/[^a-z0-9_]/g, '_').slice(0, 48);
  return code || 'unknown';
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
  const premium = await applePremiumNotice(deps, verified.notice);
  if (premium) return premium;
  const energy = await energyNotice(deps, {
    platform: 'ios',
    noticeId: `apple:${verified.notice.notificationUUID}`,
    notice: verified.notice,
  });
  if (energy) return energy;
  if (!deps.enabled) return ignored('fortune_packs_disabled');
  if (!deps.appleBundleId || verified.notice.bundleId !== deps.appleBundleId) {
    return ignored('bundle_mismatch');
  }
  if (!deps.appleEnvironment || verified.notice.environment !== deps.appleEnvironment) {
    return ignored('environment_mismatch');
  }
  const plan = planAppleNotification(verified.notice, deps.premiumProductIds, deps.fortuneProductIds);
  if (plan.action === 'ignore') return ignored(plan.reason);
  // Only reached without the RP-02a hook: the pre-RP-02a reply.
  if (plan.action === 'premium_reflect') return ignored('premium');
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

/**
 * RP-02a — a JWS-verified Premium refund / revoke / reversal, independent of
 * the fortune-pack flag. Bundle and environment are checked first (fail
 * closed, nothing read). Null → not a Premium reflection (or no hook): the
 * caller continues with the unchanged fortune path. Never touches the ledger.
 */
async function applePremiumNotice(
  deps: FortuneNotificationDeps,
  notice: VerifiedAppleNotice,
): Promise<NotificationReply | null> {
  if (!deps.reflectApplePremium) return null;
  const plan = planAppleNotification(notice, deps.premiumProductIds, deps.fortuneProductIds);
  if (plan.action !== 'premium_reflect') return null;
  if (!deps.appleBundleId || notice.bundleId !== deps.appleBundleId) return ignored('bundle_mismatch');
  if (!deps.appleEnvironment || notice.environment !== deps.appleEnvironment) {
    return ignored('environment_mismatch');
  }
  if (deps.applePremiumEnvironment !== undefined && notice.environment !== deps.applePremiumEnvironment) {
    return ignored('environment_mismatch');
  }
  const originalTransactionId = notice.originalTransactionId?.trim() ?? '';
  if (!originalTransactionId) return ignored('premium_missing_original_transaction');
  let outcome: PremiumReflectOutcome;
  try {
    outcome = await deps.reflectApplePremium(originalTransactionId, notice.productId, notice);
  } catch {
    outcome = { result: 'retry', reason: 'reflect_failed' };
  }
  return premiumReply(outcome, { voided: plan.intent === 'revoke' });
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
