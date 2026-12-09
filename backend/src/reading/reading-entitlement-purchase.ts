/**
 * A store transaction grants one credit record. The identity is
 * platform + app + transaction id, not the raw purchase token.
 * Apple can present the same transaction as another JWS.
 */
import {
  AccountDeletedError,
  deletionBarrierExists,
  findAccountDeletedError,
} from '../account/deletion-barrier.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { ReadingEntitlementError } from './reading-entitlement-error.js';
import { purchaseIdentityId, purchaseTokenId, readingDocId } from './reading-entitlement-ids.js';
import { ENTITLEMENT_LOTS, appendLot, readLots } from './reading-entitlement-lots.js';
import { readingCommerceProduct } from './reading-commerce-catalog.js';
import {
  BALANCES,
  PURCHASES,
  addBalance,
  aliasBody,
  assertSamePurchase,
  purchaseBody,
  readBalance,
  writeEvent,
  type BalanceDoc,
  type PurchaseGrantInput,
} from './reading-entitlement-purchase-record.js';

export type { PurchaseGrantInput };

export async function grantReadingPurchase(
  store: FirestoreLike,
  input: PurchaseGrantInput,
): Promise<{ balance: BalanceDoc; idempotent: boolean }> {
  const settled = await settleReadingPurchase(store, input, true);
  if (!settled) throw new ReadingEntitlementError('unavailable');
  return settled;
}

/**
 * D-210 — replay only. Same transaction and same checks as
 * `grantReadingPurchase`, but a purchase with no server record is never
 * created: returns null and writes nothing. A record of this owner replays
 * idempotently (no second credit); another owner's record throws
 * `owned_by_other`. Used for an Android purchase with no account tag.
 */
export async function replayReadingPurchase(
  store: FirestoreLike,
  input: PurchaseGrantInput,
): Promise<{ balance: BalanceDoc; idempotent: boolean } | null> {
  return settleReadingPurchase(store, input, false);
}

async function settleReadingPurchase(
  store: FirestoreLike,
  input: PurchaseGrantInput,
  allowCreate: boolean,
): Promise<{ balance: BalanceDoc; idempotent: boolean } | null> {
  const product = readingCommerceProduct(input.productId);
  const appId = input.appId.trim();
  const transactionId = input.transactionId.trim();
  const purchaseToken = input.purchaseToken.trim();
  if (!product || !appId || !transactionId || !purchaseToken) {
    throw new ReadingEntitlementError('invalid');
  }
  const identityId = purchaseIdentityId(input.platform, appId, transactionId);
  const tokenId = purchaseTokenId(input.platform, purchaseToken);
  try {
    return await store.runTransaction(async (tx) => {
      // D-210 F-1 — first read: a deleted / deleting owner gets no purchase,
      // alias, balance, lot, or event write (grant and replay alike).
      if (await deletionBarrierExists(tx, store, input.ownerUserId.trim())) {
        throw new AccountDeletedError();
      }
      const identityRef = store.collection(PURCHASES).doc(identityId);
      const tokenRef = store.collection(PURCHASES).doc(tokenId);
      const balanceRef = store.collection(BALANCES).doc(readingDocId(input.ownerUserId));
      const lotsRef = store.collection(ENTITLEMENT_LOTS).doc(readingDocId(input.ownerUserId));
      const identity = await tx.get(identityRef);
      const token = await tx.get(tokenRef);
      const balance = readBalance((await tx.get(balanceRef)).data());
      const tokenData = token.data();
      if (!identity.exists && tokenData?.alias === true) {
        assertSamePurchase(tokenData, input);
        throw new ReadingEntitlementError('invalid');
      }
      const seen = identity.exists ? identity.data() : tokenData;
      if (seen) {
        assertSamePurchase(seen, input);
        if (!identity.exists) tx.set(identityRef, purchaseBody(input, product, seen));
        if (!token.exists || tokenData?.alias !== true) tx.set(tokenRef, aliasBody(identityId, input));
        return { balance, idempotent: true };
      }
      if (!allowCreate) return null;
      const next = addBalance(balance, product.feature, product.grants);
      const purchases = product.feature === 'coffee' ? balance.coffeePurchases : balance.palmPurchases;
      next[product.feature === 'coffee' ? 'coffeePurchases' : 'palmPurchases'] = purchases + 1;
      const lots = appendLot(readLots((await tx.get(lotsRef)).data()), {
        purchaseId: identityId,
        feature: product.feature,
        remaining: product.grants,
        units: product.grants,
        refunded: false,
      });
      tx.set(balanceRef, next);
      tx.set(lotsRef, { items: lots });
      tx.set(identityRef, purchaseBody(input, product, undefined));
      tx.set(tokenRef, aliasBody(identityId, input));
      writeEvent(tx, store, `purchase:${identityId}`, 'purchase_completed', product.feature, input, product.proposedTryMinor);
      if (purchases >= 1) {
        writeEvent(tx, store, `repurchase:${identityId}`, 'repurchase', product.feature, input, product.proposedTryMinor);
      }
      return { balance: next, idempotent: false };
    });
  } catch (error) {
    if (error instanceof ReadingEntitlementError) throw error;
    if (findAccountDeletedError(error)) throw error;
    throw new ReadingEntitlementError('unavailable');
  }
}

// ---------------------------------------------------------------- D-210 manual review

/** Purchases held for safe manual review. Never a grant, never a deletion. */
export const PURCHASE_REVIEWS = 'readingEntitlementPurchaseReviews';

export type PurchaseReviewReason = 'account_unverified' | 'account_mismatch';

export function purchaseReviewId(platform: string, purchaseToken: string): string {
  return readingDocId(`review\0${platform}\0${purchaseToken.trim()}`);
}

/**
 * D-211 — Apple can present one transaction as many different JWS strings,
 * so an iOS review record is keyed by app + verified transaction id (one
 * record per App Store transaction). Android keeps the purchase-token key.
 */
export function iosPurchaseReviewId(appId: string, transactionId: string): string {
  return readingDocId(`review\0ios\0${appId.trim()}\0${transactionId.trim()}`);
}

function reviewIdFor(input: { platform: 'android' | 'ios'; appId: string; transactionId: string; purchaseToken: string }): string {
  return input.platform === 'ios' && input.transactionId.trim() && input.appId.trim()
    ? iosPurchaseReviewId(input.appId, input.transactionId)
    : purchaseReviewId(input.platform, input.purchaseToken);
}

/**
 * D-210 — one durable review record per store purchase token (D-211: iOS
 * per verified App Store transaction, `iosPurchaseReviewId`). Holds no raw
 * token and no store account tag: token hash, product, app, store order id,
 * owner, reason, time. Idempotent (the first record stays, a repeat writes
 * nothing). Behind the account-deletion barrier: a deleted or deleting owner
 * gets no record. Grants nothing, consumes nothing, deletes nothing.
 */
export async function noteReadingPurchaseReview(
  store: FirestoreLike,
  input: {
    ownerUserId: string;
    platform: 'android' | 'ios';
    appId: string;
    productId: string;
    purchaseToken: string;
    transactionId: string;
    reason: PurchaseReviewReason;
    atMs: number;
  },
): Promise<'noted' | 'already' | 'account_deleted'> {
  const ownerUserId = input.ownerUserId.trim();
  const purchaseToken = input.purchaseToken.trim();
  if (!ownerUserId || !purchaseToken) throw new ReadingEntitlementError('invalid');
  try {
    return await store.runTransaction(async (tx) => {
      // Every read before the first write (Firestore transaction rule).
      if (await deletionBarrierExists(tx, store, ownerUserId)) return 'account_deleted' as const;
      const reviewRef = store.collection(PURCHASE_REVIEWS).doc(reviewIdFor({ ...input, purchaseToken }));
      if ((await tx.get(reviewRef)).exists) return 'already' as const;
      tx.set(reviewRef, {
        ownerUserId,
        platform: input.platform,
        appId: input.appId.trim(),
        productId: input.productId,
        tokenHash: purchaseTokenId(input.platform, purchaseToken),
        transactionId: input.transactionId.trim(),
        reason: input.reason,
        state: 'open',
        createdAtMs: input.atMs,
      });
      return 'noted' as const;
    });
  } catch (error) {
    if (error instanceof ReadingEntitlementError) throw error;
    throw new ReadingEntitlementError('unavailable');
  }
}
