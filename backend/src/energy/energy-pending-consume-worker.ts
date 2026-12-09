/**
 * PO FIX 24 / FIX 26 — bounded worker: retries Play consume for energy
 * deliveries that stayed `storeFinish: pending` after credit.
 *
 * The worker module stays route-free. FIX 26 binds it on Play QA only through
 * `POST /v1/internal/energy/pending-consume` (OIDC via `verifyCloudTask`).
 * Creating the Firestore composite index and the Cloud Scheduler job still
 * needs explicit Product Owner approval.
 *
 * Candidates need `pendingPlayToken` (written only while finish is pending).
 * Consume never credits; failures leave the delivery pending for the next run.
 */
import type { FirestoreQueryStoreLike } from '../billing/entitlement-repository.js';
import { ENERGY_STORE_DELIVERIES, lotIdFor } from './energy-ledger-model.js';
import {
  parseEnergyPackDelivery,
  type EnergyPackRecoveryOutcome,
  type EnergyPackService,
} from './energy-pack-service.js';

export const ENERGY_PENDING_CONSUME_MAX_BATCH = 25;

export type EnergyPendingConsumeCandidate = Readonly<{
  deliveryId: string;
  productId: string;
  purchaseToken: string;
}>;

export type EnergyPendingConsumeSource = (
  afterDeliveryId: string | null,
  limit: number,
) => Promise<readonly EnergyPendingConsumeCandidate[]>;

export type EnergyPendingConsumeItem = Readonly<{
  deliveryId: string;
  outcome: EnergyPackRecoveryOutcome['status'] | 'failed';
  storeFinish: string | null;
  reason: string | null;
}>;

export type EnergyPendingConsumeReport = Readonly<{
  scanned: number;
  items: readonly EnergyPendingConsumeItem[];
  nextCursor: string | null;
}>;

/** Equality on storeFinish + order by deliveryId — needs a composite index (undeployed). */
export function firestoreEnergyPendingConsumeSource(
  store: FirestoreQueryStoreLike,
  playPackageName: string,
): EnergyPendingConsumeSource {
  if (!store || typeof store.collection !== 'function' || typeof playPackageName !== 'string' || !playPackageName) {
    throw new Error('energy_pending_consume_unconfigured');
  }
  return async (afterDeliveryId, limit) => {
    let query = store.collection(ENERGY_STORE_DELIVERIES)
      .where('storeFinish', '==', 'pending')
      .orderBy('deliveryId', 'asc');
    if (afterDeliveryId !== null) query = query.startAfter(afterDeliveryId);
    const snap = await query.limit(limit).get();
    return snap.docs.flatMap((doc) => {
      try {
        const delivery = parseEnergyPackDelivery(doc.data(), doc.id);
        if (delivery.platform !== 'android' || delivery.storeFinish !== 'pending' || !delivery.pendingPlayToken) {
          return [];
        }
        // Token must mint THIS delivery's lot — skip corrupt / swapped tokens.
        const lotId = lotIdFor('purchase', `play\0${playPackageName}\0${delivery.pendingPlayToken}`);
        if (lotId !== delivery.lotId) return [];
        return [Object.freeze({
          deliveryId: doc.id,
          productId: delivery.productId,
          purchaseToken: delivery.pendingPlayToken,
        })];
      } catch {
        return [];
      }
    });
  };
}

export async function runEnergyPendingConsumeBatch(input: {
  source: EnergyPendingConsumeSource;
  packs: Pick<EnergyPackService, 'retryPendingPlayConsume'>;
  playPackageName: string;
  limit: number;
  afterDeliveryId?: string | null;
}): Promise<EnergyPendingConsumeReport> {
  const { source, packs, playPackageName, limit } = input;
  const after = input.afterDeliveryId ?? null;
  if (typeof source !== 'function' || typeof packs?.retryPendingPlayConsume !== 'function') {
    throw new Error('energy_pending_consume_unconfigured');
  }
  if (typeof playPackageName !== 'string' || !playPackageName) throw new Error('energy_pending_consume_unconfigured');
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > ENERGY_PENDING_CONSUME_MAX_BATCH) {
    throw new Error('energy_pending_consume_invalid_limit');
  }
  const listed = await source(after, limit);
  if (!Array.isArray(listed)) throw new Error('energy_pending_consume_unavailable');
  const items: EnergyPendingConsumeItem[] = [];
  for (const candidate of listed) {
    try {
      const outcome = await packs.retryPendingPlayConsume({
        productId: candidate.productId,
        purchaseToken: candidate.purchaseToken,
        playPackageName,
      });
      items.push(Object.freeze({
        deliveryId: candidate.deliveryId,
        outcome: outcome.status,
        storeFinish: outcome.status === 'recovered' ? outcome.storeFinish : null,
        reason: outcome.status === 'recovered'
          ? outcome.storeFinishReason
          : outcome.status === 'rejected' || outcome.status === 'retry' || outcome.status === 'pending'
            ? outcome.reason
            : null,
      }));
    } catch {
      items.push(Object.freeze({
        deliveryId: candidate.deliveryId,
        outcome: 'failed',
        storeFinish: null,
        reason: 'consume_worker_failed',
      }));
    }
  }
  const nextCursor = listed.length === limit ? listed[listed.length - 1]?.deliveryId ?? null : null;
  return Object.freeze({ scanned: listed.length, items: Object.freeze(items), nextCursor });
}
