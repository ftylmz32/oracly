/**
 * Turns one verified consumable fortune purchase into ledger credits.
 * The client does not choose the unit count. Store finish runs only after
 * the credit write commits.
 */
import type { FortunePackCatalog } from './fortune-pack-catalog.js';
import { matchStoreAccount } from './fortune-account-tag.js';
import type { FortunePackVerifier, FortuneVerification } from './fortune-pack-store.js';
import {
  ReadingCreditPurchaseError,
  type FirestoreReadingCreditLedger,
} from '../reading/reading-credit-ledger.js';
import { ReadingCreditUnavailableError } from '../reading/reading-credit-policy.js';
import { findAccountDeletedError } from '../account/deletion-barrier.js';

export type FortuneFulfillmentRequest = {
  ownerUserId: string;
  platform: 'android' | 'ios';
  productId: string;
  purchaseToken: string;
  transactionId?: string;
  clientFinished?: boolean;
  expectedAccountTag: string;
};

export type FortuneFulfillment =
  | { status: 'granted' | 'replayed'; units: number; storeFinish: 'pending' | 'finished' }
  | { status: 'revoked'; revoked: number; retained: number }
  | { status: 'pending'; reason: string }
  | { status: 'rejected'; reason: string }
  | { status: 'error'; reason: string };

export type FortunePackServiceOptions = {
  enabled: boolean;
  catalog: FortunePackCatalog;
  ledger: FirestoreReadingCreditLedger | null;
  verifier: FortunePackVerifier;
  playPackageName: string;
  appleBundleId: string | null;
};

export function createFortunePackService(options: FortunePackServiceOptions) {
  return {
    fulfill(request: FortuneFulfillmentRequest): Promise<FortuneFulfillment> {
      return fulfillFortunePack(options, request);
    },
  };
}

export async function fulfillFortunePack(
  options: FortunePackServiceOptions,
  request: FortuneFulfillmentRequest,
): Promise<FortuneFulfillment> {
  if (!options.enabled) return { status: 'rejected', reason: 'fortune_packs_disabled' };
  if (!options.catalog.activatable) {
    return { status: 'rejected', reason: 'fortune_catalog_inactive' };
  }
  const ownerUserId = request.ownerUserId.trim();
  const productId = request.productId.trim();
  const purchaseToken = request.purchaseToken.trim();
  if (!ownerUserId || !productId || !purchaseToken) {
    return { status: 'rejected', reason: 'invalid_request' };
  }
  const listed = options.catalog.find(request.platform, productId);
  if (!listed) return { status: 'rejected', reason: 'unknown_product' };
  if (!options.ledger) return { status: 'error', reason: 'credit_store_unavailable' };

  const expectedApp = request.platform === 'android' ? options.playPackageName : options.appleBundleId;
  if (!expectedApp) return { status: 'rejected', reason: 'store_app_unconfigured' };

  let verified: FortuneVerification;
  try {
    verified = await options.verifier.verify({
      platform: request.platform,
      productId,
      purchaseToken,
      transactionId: request.transactionId?.trim(),
      expectedPackageName: options.playPackageName,
      expectedBundleId: options.appleBundleId,
    });
  } catch {
    return { status: 'error', reason: 'provider_unavailable' };
  }
  if (verified.kind === 'pending') return { status: 'pending', reason: verified.reason };
  if (verified.kind === 'unavailable') return { status: 'error', reason: verified.reason };
  if (verified.kind === 'rejected') return { status: 'rejected', reason: verified.reason };
  if (verified.kind === 'inactive') {
    return settleInactive(options.ledger, ownerUserId, request.platform, verified);
  }
  if (verified.productId !== productId || verified.storeAppId !== expectedApp) {
    return { status: 'rejected', reason: 'store_app_mismatch' };
  }
  const binding = matchStoreAccount(
    request.platform,
    verified.externalAccountId,
    request.expectedAccountTag,
  );
  if (binding !== 'match') {
    return { status: 'rejected', reason: binding === 'unbound' ? 'account_unbound' : 'account_mismatch' };
  }
  const storeKey = `${request.platform}\0${verified.canonicalId}`;
  if (verified.alreadyFinished) {
    return replayFinished(options.ledger, ownerUserId, storeKey, productId);
  }
  try {
    const granted = await options.ledger.grantPurchasedPack({
      ownerUserId,
      platform: request.platform,
      productId,
      units: listed.units,
      storeKey,
    });
    const finished = await finishStore(options, request, verified.canonicalId, storeKey, ownerUserId);
    if (finished.storeFinish === 'revoked') {
      return { status: 'revoked', revoked: finished.revoked, retained: finished.retained };
    }
    return {
      status: granted.created ? 'granted' : 'replayed',
      units: listed.units,
      storeFinish: finished.storeFinish,
    };
  } catch (error) {
    // Deleted / deleting owner: no credit was written and finishStore did not
    // run, so the store purchase stays unacknowledged (Play refunds it).
    if (findAccountDeletedError(error)) return { status: 'rejected', reason: 'account_unavailable' };
    if (error instanceof ReadingCreditPurchaseError && error.code === 'owned_by_other') {
      return { status: 'rejected', reason: 'purchase_bound_to_other_account' };
    }
    if (error instanceof ReadingCreditPurchaseError && error.code === 'revoked') {
      return { status: 'rejected', reason: 'purchase_revoked' };
    }
    if (error instanceof ReadingCreditPurchaseError && error.code === 'replay_mismatch') {
      return { status: 'rejected', reason: 'purchase_replay_mismatch' };
    }
    if (error instanceof ReadingCreditUnavailableError || error instanceof ReadingCreditPurchaseError) {
      return { status: 'error', reason: 'credit_write_failed' };
    }
    return { status: 'error', reason: 'credit_write_failed' };
  }
}

async function settleInactive(
  ledger: FirestoreReadingCreditLedger,
  ownerUserId: string,
  platform: 'android' | 'ios',
  verified: Extract<FortuneVerification, { kind: 'inactive' }>,
): Promise<FortuneFulfillment> {
  const storeKey = `${platform}\0${verified.canonicalId}`;
  try {
    const result = await ledger.revokeUnusedFromPurchase({ ownerUserId, storeKey });
    if (!result) return { status: 'rejected', reason: verified.reason };
    return { status: 'revoked', revoked: result.revoked, retained: result.retained };
  } catch (error) {
    if (error instanceof ReadingCreditPurchaseError && error.code === 'owned_by_other') {
      return { status: 'rejected', reason: 'purchase_bound_to_other_account' };
    }
    return { status: 'error', reason: 'credit_write_failed' };
  }
}

async function replayFinished(
  ledger: FirestoreReadingCreditLedger,
  ownerUserId: string,
  storeKey: string,
  productId: string,
): Promise<FortuneFulfillment> {
  const existing = await ledger.inspectPurchase(storeKey);
  if (!existing) return { status: 'rejected', reason: 'store_already_finished' };
  if (existing.ownerUserId !== ownerUserId) {
    return { status: 'rejected', reason: 'purchase_bound_to_other_account' };
  }
  if (existing.productId !== productId) return { status: 'rejected', reason: 'purchase_replay_mismatch' };
  if (existing.storeFinish !== 'finished') {
    await ledger.markStoreFinished({ ownerUserId, storeKey });
  }
  return { status: 'replayed', units: existing.units, storeFinish: 'finished' };
}

async function finishStore(
  options: FortunePackServiceOptions,
  request: FortuneFulfillmentRequest,
  canonicalId: string,
  storeKey: string,
  ownerUserId: string,
): Promise<
  | { storeFinish: 'pending' | 'finished' }
  | { storeFinish: 'revoked'; revoked: number; retained: number }
> {
  if (request.platform === 'ios') {
    if (!request.clientFinished || !options.ledger) return { storeFinish: 'pending' };
    await options.ledger.markStoreFinished({ ownerUserId, storeKey }).catch(() => undefined);
    return { storeFinish: 'finished' };
  }
  let outcome: 'finished' | 'pending' | 'inactive' = 'pending';
  try {
    outcome = await options.verifier.finish({
      platform: 'android',
      productId: request.productId.trim(),
      purchaseToken: request.purchaseToken.trim(),
      canonicalId,
    });
  } catch {
    outcome = 'pending';
  }
  if (outcome === 'inactive' && options.ledger) {
    const revoked = await options.ledger.revokeUnusedFromPurchase({ ownerUserId, storeKey });
    return { storeFinish: 'revoked', revoked: revoked?.revoked ?? 0, retained: revoked?.retained ?? 0 };
  }
  if (outcome === 'finished' && options.ledger) {
    await options.ledger.markStoreFinished({ ownerUserId, storeKey }).catch(() => undefined);
  }
  return { storeFinish: outcome === 'finished' ? 'finished' : 'pending' };
}
