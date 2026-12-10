/**
 * PO FIX 21 — composition of the Play QA energy wallet from the EXISTING
 * pieces: the energy ledger (balance), the D-209..D-211 rewarded-ad energy
 * policy / attempt store / credit service, and the production SSV boundary
 * (`createProductionEnergyVerifiers`, Google signature verifier built inside).
 *
 * PO FIX 22: plus the D-210 energy pack service / refund processor on the
 * production Play / Apple boundaries, and the store-notice routing.
 *
 * Everything is fail closed: no durable store, a ledger target other than
 * `qa`, or any missing energy ad setting → disabled (no balance, no ad).
 * Nothing here trusts a client "I watched the ad" message: energy is only
 * credited from a signed AdMob callback bound to a server-issued attempt.
 */
import {
  APPROVED_ENERGY_AD_CATALOG_VERSION,
  APPROVED_ENERGY_AD_PER_ACCOUNT_DAY,
} from '../ads/energy-ad-reward.js';
import { gemRewardUnitIds } from '../ads/ritual-reward-units.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import type { EnergyStoreNotice, NotificationReply } from '../billing/fortune-pack-notifications.js';
import { createPlayConsumableClient } from '../billing/fortune-pack-store.js';
import type { AppConfig } from '../config.js';
import { productionEnergyCatalog } from '../energy/energy-catalog.js';
import { FirestoreEnergyLedger } from '../energy/energy-ledger.js';
import { ENERGY_STORE_DELIVERIES, lotIdFor } from '../energy/energy-ledger-model.js';
import {
  createEnergyPackRefundProcessor,
  energyPackSourceRef,
  type EnergyRefundLookup,
  type EnergyRefundLookupResult,
  type EnergyRefundOutcome,
} from '../energy/energy-pack-refund.js';
import {
  createEnergyPackService,
  energyPackDeliveryIdFor,
  parseEnergyPackDelivery,
  type EnergyPackService,
} from '../energy/energy-pack-service.js';
import { createEnergyAdRewards, type EnergyAdRewards, type EnergyAdSsvBoundary } from '../energy/ssv/energy-ad-credit.js';
import {
  createEnergyAdAttemptService,
  type EnergyAdAttemptService,
  type EnergyAdRateLimiter,
} from '../energy/ssv/energy-ad-gates.js';
import { energyLedgerTarget } from '../energy/verifiers/energy-ledger-target.js';
import { createProductionEnergyVerifiers } from '../energy/verifiers/production-energy-verifiers.js';
import type { ServerClock } from '../reading/clock.js';
import { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';

export type EnergyWalletDeps = Readonly<{
  firestore: FirestoreLike | null;
  clock: ServerClock;
  rateLimiter: EnergyAdRateLimiter | null;
}>;

export type EnergyWallet = Readonly<{
  /** Null → balance unavailable (not the QA ledger, or no durable store). */
  ledger: FirestoreEnergyLedger | null;
  rewards: EnergyAdRewards;
  attempts: EnergyAdAttemptService;
  /** Null → the SSV callback answers 503 (energy from ads disabled). */
  ssv: EnergyAdSsvBoundary | null;
  /** PO FIX 22 — store packs (null: not the QA ledger, no durable store, or construction failed). */
  packs: EnergyPackService | null;
  /** D-186 Apple appAccountToken source; null together with `packs`. */
  accountTokens: FirestoreReadingCreditLedger | null;
}>;

function walletLedgerTarget(config: AppConfig): 'qa' | 'production' | null {
  try {
    const target = energyLedgerTarget(config);
    if (config.playQaService || config.iosReviewService) return target === 'qa' ? 'qa' : null;
    const service = (process.env.K_SERVICE ?? '').trim();
    if (
      target === 'production'
      && config.appEnv === 'production'
      && service === 'oracly-api'
      && (config.firestoreDatabaseId === null || config.firestoreDatabaseId === '(default)')
    ) {
      return 'production';
    }
    return null;
  } catch {
    return null;
  }
}

export function createEnergyWallet(config: AppConfig, deps: EnergyWalletDeps): EnergyWallet {
  const target = walletLedgerTarget(config);
  const firestore = target ? deps.firestore : null;
  const ledger = firestore ? new FirestoreEnergyLedger(firestore, deps.clock) : null;
  const ads = target ? config.energyAds : null;
  const sharedSecret = ads?.claimSecret != null && ads.claimSecret === config.rewardedAdClaimSecret;
  const rewards = createEnergyAdRewards({
    firestore,
    ledger,
    clock: deps.clock,
    policy: ads && !sharedSecret
      ? {
          claimSecret: ads.claimSecret,
          adUnitIds: ads.adUnitIds,
          catalog: productionEnergyCatalog(),
          catalogVersion: APPROVED_ENERGY_AD_CATALOG_VERSION,
          ledgerTarget: target,
          perUserDailyCap: APPROVED_ENERGY_AD_PER_ACCOUNT_DAY,
          globalDailyCap: ads.globalDailyCap,
          startWindowMs: ads.startWindowMs,
          callbackAcceptWindowMs: ads.callbackAcceptWindowMs,
          ritualExtraUnitIds: config.ritualRewardUnitIds,
          otherAdUnitIds: gemRewardUnitIds(),
        }
      : null,
  });
  const attempts = createEnergyAdAttemptService(rewards, {
    rateLimiter: deps.rateLimiter,
    accountMaxPerWindow: ads?.accountRateMax ?? null,
    rateWindowMs: ads?.rateWindowMs ?? null,
  });
  let ssv: EnergyAdSsvBoundary | null = null;
  if (rewards.enabled) {
    try {
      ssv = createProductionEnergyVerifiers(config, {
        claims: rewards.policy.claims,
        attempts: rewards.attempts,
      }).ssv;
    } catch {
      ssv = null;
    }
  }
  return Object.freeze({ ledger, rewards, attempts, ssv, ...createEnergyStorePacks(config, firestore, deps.clock) });
}

/**
 * PO FIX 22 — the existing D-210 pack service on the production verifier
 * boundaries: Play via the billing-owned consumable client (consume strictly
 * after the delivery commit), Apple via the JWS verifier + the D-186 token
 * source (the client finishes the iOS transaction after `delivered`).
 */
/** Play QA pack service for wallet routes and FIX 26 pending-consume scheduler. */
export function createEnergyStorePacks(
  config: AppConfig,
  firestore: FirestoreLike | null,
  clock: ServerClock,
): { packs: EnergyPackService | null; accountTokens: FirestoreReadingCreditLedger | null } {
  if (!firestore) return { packs: null, accountTokens: null };
  try {
    const accountTokens = new FirestoreReadingCreditLedger(firestore, clock);
    const verifiers = createProductionEnergyVerifiers(config, null, { accountTokens });
    const play = createPlayConsumableClient(config);
    const packs = createEnergyPackService({
      firestore,
      clock,
      verifiers: { play: verifiers.play, apple: verifiers.apple },
      playFinisher: Object.freeze({ consume: (input: { productId: string; purchaseToken: string }) => play.consume(input) }),
      playPackageName: config.playPackageName,
    });
    return { packs, accountTokens };
  } catch {
    return { packs: null, accountTokens: null };
  }
}

export type EnergyStoreNoticeDeps = Readonly<{ firestore: FirestoreLike | null; clock: ServerClock }>;

/**
 * PO FIX 22 — energy pack refund / cancel notices from the existing Play RTDN
 * and App Store notification routes, into the D-210 refund processor. Null →
 * not an energy purchase or not the QA ledger: the caller's unchanged fortune
 * path continues. A notice is a trigger only (R-1): a Play refund is
 * confirmed by a fresh `purchases.products.get` read; an iOS refund by the
 * Apple-signed transaction inside the JWS-verified notice (App Store Server
 * API credentials are refused on the Play QA service). Resolved per call, so
 * the startup gate registration order does not matter.
 */
export function createEnergyStoreNotices(
  config: AppConfig,
  deps: EnergyStoreNoticeDeps,
): (notice: EnergyStoreNotice) => Promise<NotificationReply | null> {
  const packs = deps.firestore ? createEnergyStorePacks(config, deps.firestore, deps.clock).packs : null;
  return async (notice) => {
    const target = walletLedgerTarget(config);
    if (!target) return null;
    const catalog = productionEnergyCatalog();
    const firestore = deps.firestore;
    if (notice.platform === 'ios') {
      const n = notice.notice;
      if (catalog.resolve('apple_purchase', n.productId) === null) return null;
      if (!firestore) return noticeReply({ status: 'retry', reason: 'store_unavailable' });
      const status: 'refunded' | 'refund_reversed' | null = n.notificationType === 'REFUND' || n.notificationType === 'REVOKE'
        ? 'refunded'
        : n.notificationType === 'REFUND_REVERSED' ? 'refund_reversed' : null;
      if (!status) return energyIgnored('notice_unsupported');
      if (!config.appleBundleId || n.bundleId !== config.appleBundleId) return energyIgnored('bundle_mismatch');
      if (status === 'refunded' && n.revocationDate == null) return energyIgnored('not_revoked');
      const evidence = status;
      const lookup: EnergyRefundLookup = Object.freeze({
        async check(input: { platform: string; productId: string; storeTransactionId: string }): Promise<EnergyRefundLookupResult> {
          if (input.platform !== 'ios' || input.productId !== n.productId || input.storeTransactionId !== n.transactionId) {
            return { status: 'not_refunded' };
          }
          return { status: evidence, ledgerTarget: n.environment === 'Sandbox' ? 'qa' : 'production' };
        },
      });
      return noticeReply(await refunds(config, firestore, deps.clock, lookup, target).process({
        platform: 'ios', productId: n.productId, storeTransactionId: n.transactionId, noticeId: notice.noticeId,
      }));
    }
    let productId = notice.productId;
    if (productId !== null && catalog.resolve('play_purchase', productId) === null) return null;
    if (!firestore) return productId === null ? null : noticeReply({ status: 'retry', reason: 'store_unavailable' });
    productId ??= await deliveredPlayProduct(config, firestore, notice.purchaseToken);
    if (productId === null) return null;
    if (notice.intent === 'observe') {
      // PO FIX 24 — retry pending Play consume without the user reopening the app.
      // 503 while still pending so Play redelivers; never credits here.
      if (!packs) return energyIgnored('purchase_observed');
      const outcome = await packs.retryPendingPlayConsume({
        productId,
        purchaseToken: notice.purchaseToken,
        playPackageName: config.playPackageName,
      });
      if (outcome.status === 'not_found') return null;
      if (outcome.status === 'retry') {
        return { http: 503, body: { status: 'pending', reason: outcome.reason } };
      }
      if (outcome.status === 'recovered' && outcome.storeFinish === 'pending') {
        return { http: 503, body: { status: 'pending', reason: 'energy_store_finish_pending' } };
      }
      if (outcome.status === 'recovered') {
        return {
          http: 200,
          body: {
            status: 'recorded',
            reason: outcome.storeFinish === 'done' || outcome.storeFinish === 'store_gone'
              ? 'energy_store_finish_done'
              : 'energy_purchase_observed',
          },
        };
      }
      return energyIgnored(outcome.status === 'rejected' ? outcome.reason : 'purchase_observed');
    }
    return noticeReply(await refunds(config, firestore, deps.clock, playRefundLookup(config), target).process({
      platform: 'android', productId, storeTransactionId: notice.purchaseToken, noticeId: notice.noticeId,
    }));
  };
}

function refunds(
  config: AppConfig,
  firestore: FirestoreLike,
  clock: ServerClock,
  lookup: EnergyRefundLookup,
  ledgerTarget: 'qa' | 'production',
) {
  return createEnergyPackRefundProcessor({
    firestore,
    clock,
    lookup,
    ledgerTarget,
    playPackageName: config.playPackageName,
    appleBundleId: config.appleBundleId,
  });
}

/** Voided Play purchase (no sku): an energy purchase only if THIS token has an energy delivery record. */
async function deliveredPlayProduct(config: AppConfig, firestore: FirestoreLike, purchaseToken: string): Promise<string | null> {
  if (!config.playPackageName || !purchaseToken) return null;
  const lotId = lotIdFor('purchase', energyPackSourceRef('android', config.playPackageName, purchaseToken));
  const deliveryId = energyPackDeliveryIdFor(lotId);
  const snap = await firestore.collection(ENERGY_STORE_DELIVERIES).doc(deliveryId).get();
  if (!snap.exists) return null;
  const delivery = parseEnergyPackDelivery(snap.data(), deliveryId);
  return delivery.platform === 'android' && delivery.lotId === lotId ? delivery.productId : null;
}

/**
 * Fresh Play read only. Unverified / transient / pending (state 2) / purchased
 * (state 0) / gone (410) never deduct or re-credit energy.
 */
function playRefundLookup(config: AppConfig): EnergyRefundLookup {
  const client = createPlayConsumableClient(config);
  return Object.freeze({
    async check(input: { platform: string; productId: string; storeTransactionId: string }): Promise<EnergyRefundLookupResult> {
      if (input.platform !== 'android') return { status: 'not_refunded' };
      let read: Awaited<ReturnType<typeof client.read>>;
      try {
        read = await client.read({
          packageName: config.playPackageName,
          productId: input.productId,
          purchaseToken: input.storeTransactionId,
        });
      } catch {
        return { status: 'unavailable', reason: 'provider_unavailable' };
      }
      if (!read || typeof read !== 'object') return { status: 'unavailable', reason: 'provider_unavailable' };
      if (read.status === 'unavailable') {
        return { status: 'unavailable', reason: typeof read.reason === 'string' ? read.reason : 'provider_unavailable' };
      }
      if (read.status === 'not_found') {
        return { status: 'not_found', httpStatus: read.httpStatus, reasons: read.reasons };
      }
      if (read.status !== 'ok') return { status: 'unavailable', reason: 'provider_unavailable' };
      if (read.body.productId !== undefined && read.body.productId !== input.productId) {
        return { status: 'not_refunded' };
      }
      // Only canceled (1) is refund evidence. Pending (2) and purchased (0) are not.
      if (Number(read.body.purchaseState) !== 1) return { status: 'not_refunded' };
      return { status: 'refunded', ledgerTarget: read.body.purchaseType === 0 ? 'qa' : 'production' };
    },
  });
}

function noticeReply(outcome: EnergyRefundOutcome): NotificationReply {
  switch (outcome.status) {
    case 'revoked':
      return { http: 200, body: { status: 'energy_revoked', reason: outcome.replayed ? 'energy_refund_replayed' : 'energy_refund_applied' } };
    case 'revoked_before_delivery':
      return { http: 200, body: { status: 'energy_revoked', reason: 'energy_revoked_before_delivery' } };
    case 'refund_reversed_recorded':
      return { http: 200, body: { status: 'recorded', reason: 'energy_refund_reversed_recorded' } };
    case 'shell_noop':
      return energyIgnored('shell_noop');
    case 'owner_deleted':
      return energyIgnored('owner_deleted');
    case 'notice_replayed':
      return energyIgnored('notice_replayed');
    case 'not_refunded':
    case 'rejected':
      return energyIgnored(outcome.reason);
    case 'retry':
    case 'error':
      return { http: 503, body: { status: 'pending', reason: `energy_${outcome.status}_${outcome.reason}` } };
  }
}

function energyIgnored(reason: string): NotificationReply {
  return { http: 200, body: { status: 'ignored', reason: `energy_${reason}` } };
}
