/**
 * PO FIX 21 — Play QA energy wallet routes (registered by the composition
 * root's registrar; a no-op on every service but Play QA).
 *
 *  - GET  /v1/energy/balance                     signed-in balance (never expires);
 *  - POST /v1/energy/ad-attempts                 server-issued rewarded-ad attempt;
 *  - POST /v1/energy/ad-attempts/:attemptId/start ad start acknowledgement;
 *  - GET  /v1/energy/ad-ssv                      AdMob SSV callback (no user auth);
 *  - PO FIX 22: store pack purchase / recovery / binding (see registerEnergyPurchaseRoutes).
 *
 * The app never says "I watched the ad": energy is credited only from a
 * Google-signed callback bound to a server attempt (one credit per ad event,
 * approved amount, one per account per day; see energy/ssv).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  ADMOB_SSV_PROBE,
  GoogleAdMobSsvVerifier,
  isAdMobSsvKeysUnavailable,
  parseAdMobSsv,
} from '../ads/admob-ssv.js';
import { createAppCheckVerifier, type AppCheckVerifier } from '../auth/app-check.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { androidAccountTag } from '../billing/fortune-account-tag.js';
import type { AppConfig } from '../config.js';
import type { EnergyPackPurchaseRequest } from '../energy/energy-pack-service.js';
import type { EnergyAdCaller, EnergyAdServiceFailure } from '../energy/ssv/energy-ad-gates.js';
import { ErrorCode, errorEnvelope, successEnvelope, type ErrorCodeName } from '../errors.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import { createSharedWindowStore, type SharedWindowStore } from '../rate-limit/shared-window-store.js';
import { systemClock, toEpochMs, type ServerClock } from '../reading/clock.js';
import { firstFreeRef } from '../energy/orchestrator/free-first-reading.js';
import { weeklyFreeRef } from '../energy/orchestrator/weekly-free-reading.js';
import { istanbulWeekKey } from '../energy/orchestrator/week-key.js';
import { createEnergyStoreNotices, createEnergyWallet, type EnergyWallet } from './energy-wallet-wiring.js';

export { createEnergyStoreNotices };

export type EnergyWalletRouteDeps = Readonly<{
  firestore: FirestoreLike | null;
  appCheck?: AppCheckVerifier;
  clock?: ServerClock;
  sharedWindowStore?: SharedWindowStore;
}>;

/** Callback outcomes AdMob should retry (nothing was decided). */
const TRANSIENT = new Set([
  'unavailable', 'provider_unavailable', 'attempt_store_unavailable', 'catalog_unavailable',
  'ssv_claim_issuer_unavailable', 'store_app_unconfigured',
]);

const REFUSAL: Readonly<Record<string, readonly [number, ErrorCodeName]>> = {
  disabled: [503, ErrorCode.noConfiguration],
  unavailable: [503, ErrorCode.internalError],
  unauthenticated: [401, ErrorCode.authenticationRequired],
  app_check_required: [401, ErrorCode.appCheckRequired],
  anonymous_not_allowed: [403, ErrorCode.forbidden],
  account_deleted: [403, ErrorCode.forbidden],
  rate_limited: [429, ErrorCode.rateLimited],
  daily_cap_reached: [429, ErrorCode.energyAdDailyLimit],
  global_cap_reached: [429, ErrorCode.energyAdDailyLimit],
  open_attempt_limit: [409, ErrorCode.energyAdPendingVerification],
};

function refuse(reply: FastifyReply, failure: EnergyAdServiceFailure) {
  const [status, code] = REFUSAL[failure.reason] ?? [400, ErrorCode.invalidRequest];
  return reply.code(status).send(errorEnvelope(code));
}

export async function registerEnergyWalletRoutes(
  app: FastifyInstance,
  config: AppConfig,
  deps: EnergyWalletRouteDeps,
): Promise<void> {
  const prodWalletAllowed =
    config.appEnv === 'production'
    && (process.env.K_SERVICE ?? '').trim() === 'oracly-api'
    && (config.firestoreDatabaseId === null || config.firestoreDatabaseId === '(default)');
  if (!config.playQaService && !config.iosReviewService && !prodWalletAllowed && !config.coffeeSpendOrchestratorEnabled && !config.energyAds) return;
  const appCheckVerifier = deps.appCheck ?? createAppCheckVerifier(config);
  const auth = requireAuth(createAuthenticationService(config));
  const appCheck = requireAppCheck(appCheckVerifier);
  const rateLimiter = deps.sharedWindowStore ?? createSharedWindowStore(config);
  const wallet = createEnergyWallet(config, {
    firestore: deps.firestore,
    clock: deps.clock ?? systemClock(),
    rateLimiter,
  });
  const ssv = wallet.rewards.enabled ? wallet.ssv : null;
  const probeVerifier = new GoogleAdMobSsvVerifier();
  const caller = (request: FastifyRequest): EnergyAdCaller => ({
    identityKey: request.identityKey,
    signInProvider: request.signInProvider,
    // requireAppCheck passed; bypass mode is not an App Check verification.
    appCheckVerified: appCheckVerifier.mode === 'verify',
  });

  app.get('/v1/energy/balance', { preHandler: [auth, appCheck] }, async (request, reply) => {
    const identityKey = request.identityKey?.trim() ?? '';
    if (!identityKey) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!wallet.ledger) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    try {
      const balance = await wallet.ledger.getBalance(identityKey);
      let adRewardStatus: 'available' | 'pending_verification' | 'daily_limit' | 'unavailable' = 'unavailable';
      if (ssv !== null && wallet.rewards.enabled) {
        const daily = await wallet.rewards.attempts.dailyStatus(identityKey);
        adRewardStatus = daily.status;
      }
      let firstFreeAvailable = false;
      let weeklyFreeAvailable = false;
      if (config.coffeeSpendOrchestratorEnabled && deps.firestore) {
        const nowMs = toEpochMs((deps.clock ?? systemClock()).now());
        const weekKey = istanbulWeekKey(nowMs);
        const [firstSnap, weeklySnap] = await Promise.all([
          firstFreeRef(deps.firestore, identityKey).get(),
          weeklyFreeRef(deps.firestore, identityKey, weekKey).get(),
        ]);
        firstFreeAvailable = !firstSnap.exists;
        weeklyFreeAvailable = !weeklySnap.exists;
      }
      return reply.code(200).send(successEnvelope({
        available: balance.available,
        reserved: balance.reserved,
        adRewardAvailable: adRewardStatus === 'available',
        adRewardStatus,
        firstFreeAvailable,
        weeklyFreeAvailable,
        coffeeCost: 20,
      }));
    } catch {
      return reply.code(503).send(errorEnvelope(ErrorCode.internalError));
    }
  });

  app.post('/v1/energy/ad-attempts', { preHandler: [auth, appCheck] }, async (request, reply) => {
    if (!ssv || config.energyAds?.newAdAttemptsEnabled === false) {
      return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    }
    const adUnitId = (request.body as { adUnitId?: unknown } | null)?.adUnitId;
    const issued = await wallet.attempts.issue(caller(request), adUnitId);
    return issued.ok ? reply.code(200).send(successEnvelope(issued.attempt)) : refuse(reply, issued);
  });

  app.post('/v1/energy/ad-attempts/:attemptId/start', { preHandler: [auth, appCheck] }, async (request, reply) => {
    if (!ssv) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    const attemptId = (request.params as { attemptId?: unknown } | null)?.attemptId;
    const started = await wallet.attempts.start(caller(request), attemptId);
    return started.ok ? reply.code(200).send(successEnvelope(started.started)) : refuse(reply, started);
  });

  app.post('/v1/energy/ad-attempts/:attemptId/cancel', { preHandler: [auth, appCheck] }, async (request, reply) => {
    if (!ssv) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    const attemptId = (request.params as { attemptId?: unknown } | null)?.attemptId;
    const cancelled = await wallet.attempts.cancel(caller(request), attemptId);
    return cancelled.ok ? reply.code(200).send(successEnvelope(cancelled.cancelled)) : refuse(reply, cancelled);
  });

  app.get('/v1/energy/ad-ssv', async (request, reply) => {
    if (!ssv || !wallet.rewards.enabled) return reply.code(503).send('unavailable');
    const rawUrl = request.raw.url ?? '';
    const parsed = parseAdMobSsv(rawUrl);
    if (parsed?.customData === ADMOB_SSV_PROBE) {
      try {
        return (await probeVerifier.verify(parsed)) ? reply.code(200).send('ok') : reply.code(400).send('invalid');
      } catch (error) {
        if (isAdMobSsvKeysUnavailable(error)) return reply.code(503).send('unavailable');
        throw error;
      }
    }
    const credited = await wallet.rewards.credit.creditFromSsv(ssv, { rawUrl });
    if (credited.ok) return reply.code(200).send('ok');
    return TRANSIENT.has(credited.reason) ? reply.code(503).send('unavailable') : reply.code(400).send('invalid');
  });

  registerEnergyPurchaseRoutes(app, config, wallet, [auth, appCheck], rateLimiter);
}

type PreHandlers = Array<(request: FastifyRequest, reply: FastifyReply) => Promise<unknown>>;

/**
 * PO FIX 22 — energy store packs (Play QA only):
 *  - GET  /v1/energy/purchase-binding  the account binding the store purchase must carry
 *    (Android obfuscatedAccountId tag, iOS appAccountToken — same sources as fortune packs);
 *  - POST /v1/energy/purchases         verify → credit once → (Android) server consume after the commit;
 *  - POST /v1/energy/purchases/recover retry a pending Play consume without any credit path.
 * The amount comes only from the server catalog. iOS: the client finishes the
 * transaction only after `delivered` (`finishTransaction: true`); Android: the
 * client never consumes, the server does.
 */
function registerEnergyPurchaseRoutes(
  app: FastifyInstance,
  config: AppConfig,
  wallet: EnergyWallet,
  guards: PreHandlers,
  rateLimiter: SharedWindowStore,
): void {
  const packs = wallet.packs;
  const limited = async (request: FastifyRequest): Promise<boolean> => {
    const key = `energy-purchase:${request.identityKey?.trim() || request.ip || 'unknown'}`;
    return !(await rateLimiter.consume('energy-purchase', key, config.billingRateLimitMax, config.billingRateLimitWindowMs));
  };

  app.get('/v1/energy/purchase-binding', { preHandler: guards }, async (request, reply) => {
    const identityKey = request.identityKey?.trim() ?? '';
    const androidTag = androidAccountTag(request.authSubject ?? '');
    if (!identityKey || !androidTag) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!packs || !wallet.accountTokens) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    if (await limited(request)) return reply.code(429).send(errorEnvelope(ErrorCode.rateLimited));
    try {
      const appleAppAccountToken = await wallet.accountTokens.ensureAppleAccountToken(identityKey);
      return reply.code(200).send(successEnvelope({ androidAccountTag: androidTag, appleAppAccountToken }));
    } catch {
      return reply.code(503).send(errorEnvelope(ErrorCode.internalError));
    }
  });

  app.post('/v1/energy/purchases', { preHandler: guards, bodyLimit: PURCHASE_BODY_LIMIT }, async (request, reply) => {
    if (!packs) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    if (!request.authSubject?.trim()) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (await limited(request)) return reply.code(429).send(errorEnvelope(ErrorCode.rateLimited));
    const purchase = purchaseRequest(request.body, request.authSubject);
    if (!purchase) return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    const outcome = await packs.deliver(purchase);
    switch (outcome.status) {
      case 'delivered':
        return reply.code(200).send(successEnvelope({
          status: 'delivered',
          amount: outcome.amount,
          created: outcome.created,
          storeFinish: outcome.storeFinish,
          finishTransaction: purchase.platform === 'ios',
        }));
      case 'pending':
      case 'rejected':
        return reply.code(200).send(successEnvelope({ status: outcome.status, reason: outcome.reason, finishTransaction: false }));
      default:
        return reply.code(503).send(errorEnvelope(ErrorCode.internalError));
    }
  });

  app.post('/v1/energy/purchases/recover', { preHandler: guards, bodyLimit: PURCHASE_BODY_LIMIT }, async (request, reply) => {
    if (!packs) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    if (!request.authSubject?.trim()) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (await limited(request)) return reply.code(429).send(errorEnvelope(ErrorCode.rateLimited));
    const purchase = purchaseRequest(request.body, request.authSubject);
    if (!purchase) return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    const outcome = await packs.recoverPendingStoreFinish(purchase);
    if (outcome.status === 'retry') return reply.code(503).send(errorEnvelope(ErrorCode.internalError));
    return reply.code(200).send(successEnvelope(outcome.status === 'recovered'
      ? { status: 'recovered', storeFinish: outcome.storeFinish }
      : outcome));
  });
}

const MAX_PURCHASE_TOKEN_LENGTH = 4096;
const MAX_SIGNED_TRANSACTION_LENGTH = 64 * 1024;
/** Parsed before the auth preHandlers run, so it is capped per route (the global limit is far larger). */
const PURCHASE_BODY_LIMIT = 128 * 1024;

/** Only these fields are read; the identity is the verified auth subject, never the body. */
function purchaseRequest(body: unknown, authSubject: string): EnergyPackPurchaseRequest | null {
  const b = body !== null && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : null;
  const productId = typeof b?.productId === 'string' && b.productId.length <= 128 ? b.productId : '';
  if (!productId) return null;
  if (b?.platform === 'android') {
    const token = b.purchaseToken;
    if (typeof token !== 'string' || !token || token.length > MAX_PURCHASE_TOKEN_LENGTH) return null;
    return { platform: 'android', authSubject, productId, purchaseToken: token };
  }
  if (b?.platform === 'ios') {
    const jws = b.signedTransaction;
    if (typeof jws !== 'string' || !jws || jws.length > MAX_SIGNED_TRANSACTION_LENGTH) return null;
    return { platform: 'ios', authSubject, productId, signedTransaction: jws };
  }
  return null;
}
