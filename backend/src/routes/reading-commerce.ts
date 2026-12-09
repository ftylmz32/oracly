/**
 * Dark reading-credit catalog, trial, and consumable verification.
 * Closed unless the commerce flag is on. The live store verifier grants
 * nothing until products are admitted. Client prices are rejected.
 */
import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { findAccountDeletedError, hasDeletionBarrier } from '../account/deletion-barrier.js';
import type { AppCheckVerifier } from '../auth/app-check.js';
import { createAppCheckVerifier } from '../auth/app-check.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import {
  androidAccountTag,
  isAppleAccountToken,
  matchStoreAccount,
} from '../billing/fortune-account-tag.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope, successEnvelope } from '../errors.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import { systemClock, toEpochMs, type ServerClock } from '../reading/clock.js';
import {
  readingCommerceProduct,
  readingCommerceProposals,
  type ReadingCommerceProductId,
} from '../reading/reading-commerce-catalog.js';
import { billingQaRejectsPurchase, catalogPurchasable } from '../reading/reading-billing-qa.js';
import { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';
import { readingBudgetOpen, readingFulfillmentOpen } from '../reading/reading-commerce-gate.js';
import {
  ReadingEntitlementError,
  ReadingEntitlementLedger,
} from '../reading/reading-entitlement-ledger.js';
import {
  createClosedConsumableVerifier,
  type ConsumableVerifier,
} from '../reading/reading-commerce-verify.js';
import {
  noteReadingPurchaseReview,
  replayReadingPurchase,
  type PurchaseGrantInput,
  type PurchaseReviewReason,
} from '../reading/reading-entitlement-purchase.js';

const PRICE_KEYS = ['price', 'priceMinor', 'amount', 'currency', 'grants', 'cost'];

/**
 * D-210 — no grant, one idempotent review record (deletion barrier inside),
 * then the stable reason. A failed review write is 503 (retryable, the next
 * call writes the same single record); it never turns into a grant.
 */
async function sendForReview(
  reply: FastifyReply,
  store: FirestoreLike,
  purchase: PurchaseGrantInput,
  reason: PurchaseReviewReason,
): Promise<FastifyReply> {
  let noted: Awaited<ReturnType<typeof noteReadingPurchaseReview>>;
  try {
    noted = await noteReadingPurchaseReview(store, { ...purchase, reason });
  } catch {
    return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
  }
  if (noted === 'account_deleted') {
    // Same final answer as the purchase transaction's barrier (D-210 F-1).
    return reply.code(200).send(successEnvelope({ granted: false, reason: 'account_unavailable' }));
  }
  return reply.code(200).send(successEnvelope({ granted: false, reason }));
}

/**
 * D-211 — the server's Apple account UUID of an identity (D-186 contract,
 * `ensureAppleAccountToken`: the same `readingCreditAccountTags` document and
 * UUID as iOS Premium, fortune packs and `/v1/billing/account-tag`). Valid
 * lower-case UUID or null; never throws. A deleted / deleting account gets
 * no token and no token document.
 */
async function appleAccountTokenFor(
  source: ((identityKey: string) => Promise<string>) | null,
  store: FirestoreLike | undefined,
  identityKey: string,
): Promise<string | null> {
  if (!source || !store || !identityKey) return null;
  try {
    if (await hasDeletionBarrier(store, identityKey)) return null;
    const value = (await source(identityKey))?.trim().toLowerCase() ?? '';
    return isAppleAccountToken(value) ? value : null;
  } catch {
    return null;
  }
}

function commerceAppId(config: AppConfig, platform: 'android' | 'ios'): string {
  const bundle = platform === 'ios' ? config.appleBundleId?.trim() : '';
  return bundle || config.playPackageName.trim();
}

export type ReadingCommerceRouteOptions = {
  appCheck?: AppCheckVerifier;
  store?: FirestoreLike;
  clock?: ServerClock;
  verifier?: ConsumableVerifier;
  lookupOperation?: (ownerUserId: string, operationId: string) => Promise<{ ownerUserId: string } | null>;
  /**
   * D-211 — server Apple account UUID source. Default: the D-186 ledger
   * (`ensureAppleAccountToken`) on `store`. No source → iOS stays fail closed
   * (no token on `/account-tag`, `iosAdmitted` false, no new iOS grant).
   */
  appleAccountTokenFor?: (identityKey: string) => Promise<string>;
};

export async function registerReadingCommerceRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: ReadingCommerceRouteOptions = {},
): Promise<void> {
  const auth = requireAuth(createAuthenticationService(config));
  const appCheck = requireAppCheck(options.appCheck ?? createAppCheckVerifier(config));
  const clock = options.clock ?? systemClock();
  const verifier = options.verifier ?? createClosedConsumableVerifier();
  const ledger = options.store ? new ReadingEntitlementLedger(options.store) : null;
  const tokenLedger = options.store ? new FirestoreReadingCreditLedger(options.store, clock) : null;
  const appleTokenSource: ((identityKey: string) => Promise<string>) | null = options.appleAccountTokenFor
    ?? (tokenLedger ? (identityKey: string) => tokenLedger.ensureAppleAccountToken(identityKey) : null);

  app.get('/v1/reading-entitlements/catalog', { preHandler: [auth, appCheck] }, async (request, reply) => {
    const owner = request.identityKey;
    if (!owner) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!config.readingCommerceEnabled || !options.store || !ledger) {
      return reply.code(200).send(successEnvelope({ commerce: 'closed', purchasable: false, storeAdmitted: false }));
    }
    const nowMs = toEpochMs(clock.now());
    const budgetOpen = await readingBudgetOpen(options.store, config, nowMs);
    const purchasable = catalogPurchasable({
      admitted: verifier.admitted,
      budgetOpen,
      billingQa: config.readingBillingQa,
    });
    if (options.lookupOperation) {
      await ledger.reconcile({
        ownerUserId: owner,
        nowMs,
        lookup: (operationId) => options.lookupOperation!(owner, operationId),
      });
    }
    const store = options.store;
    await store.runTransaction(async (tx) => {
      tx.set(store.collection('readingCommerceEvents').doc(createHash('sha256').update(`shown\0${owner}\0${nowMs}`).digest('hex')), {
        name: 'price_shown',
        feature: null,
        productId: null,
        proposedTryMinor: null,
        storeCutKnown: false,
        storeCutMicros: null,
        aiCostMicros: null,
        atMs: nowMs,
      });
    });
    return reply.code(200).send(successEnvelope({
      commerce: 'open',
      purchasable,
      storeAdmitted: verifier.admitted,
      androidAdmitted: verifier.androidAdmitted === true,
      // D-211 — iOS opens only with a server Apple account token source.
      iosAdmitted: verifier.iosAdmitted === true && appleTokenSource !== null,
      fulfillmentOpen: readingFulfillmentOpen(config) && budgetOpen,
      billingQa: config.readingBillingQa,
      proposals: readingCommerceProposals(),
      balance: await ledger.balance(owner),
    }));
  });

  app.post('/v1/reading-entitlements/verify', { preHandler: [auth, appCheck] }, async (request, reply) => {
    const owner = request.identityKey;
    if (!owner) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    const body = request.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    const record = body as Record<string, unknown>;
    if (PRICE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(record, key))) {
      return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    const store = options.store;
    if (!config.readingCommerceEnabled || !ledger || !store) {
      return reply.code(200).send(successEnvelope({ granted: false, reason: 'commerce_closed' }));
    }
    const productId = typeof record.productId === 'string' ? record.productId.trim() : '';
    const product = readingCommerceProduct(productId);
    const platform = record.platform === 'android' || record.platform === 'ios' ? record.platform : null;
    const purchaseToken = typeof record.purchaseToken === 'string' ? record.purchaseToken.trim() : '';
    if (!product || !platform || !purchaseToken) {
      return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
    }
    const verified = await verifier.verify({
      platform,
      productId: productId as ReadingCommerceProductId,
      purchaseToken,
    });
    if (verified.ok && billingQaRejectsPurchase(config.readingBillingQa, verified.licenseTest)) {
      return reply.code(200).send(successEnvelope({ granted: false, reason: 'not_license_test' }));
    }
    if (!verified.ok) {
      if (verified.reason === 'canceled' || verified.reason === 'revoked') {
        try {
          await ledger.noteStoreRefund({
            ownerUserId: owner,
            platform,
            appId: commerceAppId(config, platform),
            purchaseToken,
            transactionId: verified.transactionId,
            atMs: toEpochMs(clock.now()),
          });
        } catch (error) {
          if (error instanceof ReadingEntitlementError && error.code === 'owned_by_other') {
            return reply.code(200).send(successEnvelope({
              granted: false,
              reason: 'purchase_bound_to_other_account',
            }));
          }
          return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
        }
      }
      return reply.code(200).send(successEnvelope({ granted: false, reason: verified.reason }));
    }
    const purchase: PurchaseGrantInput = {
      ownerUserId: owner,
      platform,
      appId: commerceAppId(config, platform),
      productId: productId as ReadingCommerceProductId,
      purchaseToken,
      transactionId: verified.transactionId,
      atMs: toEpochMs(clock.now()),
    };
    // D-209 / D-210 — Android. A Play tag that differs from the caller's
    // server tag rejects before any credit, ack, or consume (Premium rule).
    // D-210: a purchase with NO tag grants only when this account already
    // holds its server record (an old right, idempotent replay, no second
    // credit). A new untagged purchase is `account_unverified`: no credit, no
    // consume, no binding. Both rejections leave one review record (no raw
    // token); nothing is deleted or moved.
    let replayOnly = false;
    if (platform === 'android') {
      const storeTag = verified.externalAccountId?.trim().toLowerCase() ?? '';
      const expectedTag = androidAccountTag(request.authSubject ?? '');
      if (storeTag && (!expectedTag || storeTag !== expectedTag)) {
        return sendForReview(reply, store, purchase, 'account_mismatch');
      }
      replayOnly = !storeTag;
    }
    // D-211 — iOS, same rule with Apple's appAccountToken. Only the token of
    // the signature-verified transaction counts (`verified.appAccountToken`);
    // any client body field is ignored. It must equal the server UUID of THIS
    // identity (D-186 contract). Different → `account_mismatch`; absent →
    // replay of this account's existing record only, else
    // `account_unverified`. Rejections write one review record; nothing is
    // deleted or moved, no credit, no token transfer.
    if (platform === 'ios') {
      const storeToken = verified.appAccountToken?.trim().toLowerCase() ?? '';
      if (storeToken) {
        let deleted: boolean;
        try {
          deleted = await hasDeletionBarrier(store, owner);
        } catch {
          return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
        }
        if (deleted) {
          return reply.code(200).send(successEnvelope({ granted: false, reason: 'account_unavailable' }));
        }
        const expectedToken = await appleAccountTokenFor(appleTokenSource, store, owner);
        // No server UUID → cannot prove ownership: fail closed, retryable.
        if (!expectedToken) return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
        if (matchStoreAccount('ios', storeToken, expectedToken) !== 'match') {
          return sendForReview(reply, store, purchase, 'account_mismatch');
        }
      }
      replayOnly = !storeToken;
    }
    try {
      const granted = replayOnly
        ? await replayReadingPurchase(store, purchase)
        : await ledger.grantPurchase(purchase);
      if (!granted) {
        return sendForReview(reply, store, purchase, 'account_unverified');
      }
      const consumeState = platform === 'android' && verifier.consume
        ? await verifier.consume({
            platform,
            productId: productId as ReadingCommerceProductId,
            purchaseToken,
          })
        : 'skipped';
      return reply.code(200).send(successEnvelope({
        granted: true,
        idempotent: granted.idempotent,
        balance: granted.balance,
        consumeState,
      }));
    } catch (error) {
      // D-210 F-1 — deleted / deleting owner: nothing written, no consume.
      // Same final reason as fortune packs (`fortune-pack-service.ts`).
      if (findAccountDeletedError(error)) {
        return reply.code(200).send(successEnvelope({ granted: false, reason: 'account_unavailable' }));
      }
      if (error instanceof ReadingEntitlementError && error.code === 'owned_by_other') {
        return reply.code(200).send(successEnvelope({ granted: false, reason: 'purchase_bound_to_other_account' }));
      }
      if (error instanceof ReadingEntitlementError && error.code === 'invalid') {
        return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      }
      return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    }
  });

  // D-209 — server-issued Android account tag for reading credits. Same tag
  // function as Premium and fortune packs (SHA-256 of the verified uid). The
  // uid comes only from the auth token; query and body are ignored. The tag
  // alone proves no purchase.
  // D-211 — also the server's Apple account UUID (`appleAccountToken`) for
  // iOS StoreKit `appAccountToken`: the existing D-186 per-identity UUID
  // (same document and value as iOS Premium and fortune packs), keyed by the
  // verified identity only. Its only possible write is that UUID's one-time
  // creation; never a purchase, balance, or tag row. Unavailable (no source,
  // deleted account, storage failure) → the field is absent and the client
  // must not start an iOS purchase (fail closed).
  app.get('/v1/reading-entitlements/account-tag', { preHandler: [auth, appCheck] }, async (request, reply) => {
    const owner = request.identityKey?.trim() ?? '';
    if (!owner) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!config.readingCommerceEnabled) {
      return reply.code(200).send(successEnvelope({ status: 'rejected', reason: 'commerce_closed' }));
    }
    const androidTag = androidAccountTag(request.authSubject ?? '');
    if (!androidTag) {
      return reply.code(200).send(successEnvelope({ status: 'rejected', reason: 'account_unbound' }));
    }
    const appleAccountToken = await appleAccountTokenFor(appleTokenSource, options.store, owner);
    return reply.code(200).send(successEnvelope(
      appleAccountToken ? { status: 'ready', androidTag, appleAccountToken } : { status: 'ready', androidTag },
    ));
  });

  app.post('/v1/reading-entitlements/trial', { preHandler: [auth, appCheck] }, async (request, reply) => {
    const owner = request.identityKey;
    if (!owner) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    if (!config.readingCommerceEnabled || !config.readingTrialEnabled || !options.store || !ledger) {
      return reply.code(200).send(successEnvelope({ granted: false, reason: 'trial_closed' }));
    }
    const nowMs = toEpochMs(clock.now());
    if (!(await readingBudgetOpen(options.store, config, nowMs))) {
      return reply.code(503).send(errorEnvelope(ErrorCode.spendGuard));
    }
    const outcome = await ledger.grantTrial({ ownerUserId: owner, atMs: nowMs });
    return reply.code(200).send(successEnvelope({
      granted: outcome === 'granted',
      reason: outcome,
      balance: await ledger.balance(owner),
    }));
  });
}
