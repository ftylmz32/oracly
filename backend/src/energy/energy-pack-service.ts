/**
 * D-210 — energy pack purchase. No live store call here: verifiers and the
 * Play finisher are injected; the production catalog is EMPTY. PO FIX 22:
 * wired only by the Play QA composition (`routes/energy-wallet-wiring.ts`).
 *
 * Security contract (PO D-210 §2; fortune-pack contract as the model, the
 * reading-credit defects are NOT carried over):
 *  - identity: only the verified auth subject of the request
 *    (`identityKeyFromSubject`); the client never names an owner.
 *  - verification: the store purchase is verified server-side by the injected
 *    energy verifier boundary (`verifiers/`): Play `purchases.products.get` /
 *    signature-verified App Store transaction. Package / bundle, product,
 *    purchase state, quantity, purchase type / environment and the account
 *    binding are evaluated there. Android: the obfuscated account tag is
 *    MANDATORY and must equal the tag of this subject (untagged → refused);
 *    iOS: `appAccountToken` must equal the server UUID of this identity.
 *  - amount: only the server energy catalog (via the boundary). The request
 *    has no amount / price field; anything extra a caller sends is ignored.
 *    Production catalog is empty → `product_unknown` for every product.
 *  - environment: production ledger refuses test / sandbox / license-test
 *    purchases; the QA ledger accepts only test purchases (boundary policy).
 *  - one grant per store transaction: the canonical store reference is the
 *    ledger lot id (and the Play orderId an alias); the same transaction for
 *    another identity → `purchase_bound_to_other_account`.
 *  - delivery: ONE `runLedgerTransaction` (deletion barrier → all reads →
 *    all writes): ledger lot / alias / balance / event + the delivery record
 *    (`storeFinish`).
 *  - store finish (Play consume) runs ONLY after that commit, and never for a
 *    deleted / deleting owner. The delivery record keeps
 *    `storeFinish: pending | done | store_gone | not_required` (iOS
 *    consumables are finished by the client: `not_required`).
 *  - recovery: presenting the same purchase again (client retry / store
 *    notification carrying the token) re-verifies it, finds the existing lot
 *    (`created: false`, no second credit) and retries the consume while
 *    `storeFinish` is `pending`. `recoverPendingStoreFinish` does the same
 *    WITHOUT any credit path. `retryPendingPlayConsume` finishes from an
 *    RTDN / local worker without re-verify (no credit path). A Play purchase
 *    token is held on the delivery ONLY while `storeFinish` is `pending`, then
 *    cleared — so consume can complete without the user reopening the app.
 *  - transient (5xx, network, provider unavailable, unconfirmed Play 404,
 *    store write failure) → `retry`, nothing credited; permanent (invalid,
 *    product / account mismatch, 410 Gone, revoked) → `rejected`.
 */
import { deletionBarrierExists, findAccountDeletedError, hasDeletionBarrier } from '../account/deletion-barrier.js';
import { identityKeyFromSubject } from '../auth/identity.js';
import type { FirestoreDocRefLike, FirestoreLike } from '../billing/entitlement-repository.js';
import { classifyPlayNotFound } from '../billing/google-play.js';
import { toEpochMs, type ServerClock } from '../reading/clock.js';
import { runLedgerTransaction } from '../reading/reading-transaction.js';
import { FirestoreEnergyLedger } from './energy-ledger.js';
import { EnergyLedgerError } from './energy-ledger-errors.js';
import {
  ENERGY_LOTS,
  ENERGY_STORE_DELIVERIES,
  lotIdFor,
  MAX_IDENTITY_KEY_LENGTH,
  MAX_SOURCE_REF_LENGTH,
  sha256,
  storedLotOwner,
} from './energy-ledger-model.js';
import { isIssuedEnergySource, type EnergySourceDecision, type VerifiedEnergySource } from './energy-source.js';
import type { AppleEnergyRequest } from './verifiers/apple-energy-verifier.js';
import type { PlayEnergyRequest } from './verifiers/play-energy-verifier.js';

export type EnergyPackPlatform = 'android' | 'ios';

/** Request fields a route may pass. There is NO amount / price field. */
export type EnergyPackPurchaseRequest =
  | { platform: 'android'; authSubject: string; productId: string; purchaseToken: string }
  | { platform: 'ios'; authSubject: string; productId: string; signedTransaction: string };

/** The verifier boundaries as seen here: a decision only (production or test). */
export type EnergyPackStoreVerifiers = Readonly<{
  play: { verify(request: PlayEnergyRequest): Promise<{ decision: EnergySourceDecision }> };
  apple: { verify(request: AppleEnergyRequest): Promise<{ decision: EnergySourceDecision }> };
}>;

/**
 * Play `purchases.products.consume` for the server-configured package. A
 * non-2xx answer carries the HTTP status / error reasons: 404 / 410 are
 * classified with `classifyPlayNotFound` (only 410 is definitive; no status →
 * unconfirmed), 409 (concurrentUpdate) and every other status → retry.
 */
export type PlayEnergyConsumeResult =
  | { status: 'consumed' }
  | { status: 'not_found'; httpStatus?: number; reasons?: readonly string[] }
  | { status: 'http_error'; httpStatus: number; reasons?: readonly string[] }
  | { status: 'unavailable'; reason: string };

export interface PlayEnergyStoreFinisher {
  consume(input: { productId: string; purchaseToken: string }): Promise<PlayEnergyConsumeResult>;
}

/**
 * Production placeholder: no billing-owned, seam-free consume client is wired
 * yet, so every consume stays `pending` (fail closed, no network call).
 */
export const UNWIRED_PLAY_ENERGY_FINISHER: PlayEnergyStoreFinisher = Object.freeze({
  async consume(): Promise<PlayEnergyConsumeResult> {
    return { status: 'unavailable', reason: 'play_consume_unwired' };
  },
});

export type StoreFinishState = 'pending' | 'done' | 'store_gone' | 'not_required';
const STORE_FINISH_STATES: ReadonlySet<string> = new Set(['pending', 'done', 'store_gone', 'not_required']);

/**
 * Persisted recovery state (economy contract):
 *   (verified, not persisted) → delivered_unfinished → finished
 *   delivered_* → revoked_after_delivery (refund processor)
 * `rejected_before_delivery` is never persisted (nothing is written).
 */
export type DeliveryState = 'delivered_unfinished' | 'finished' | 'revoked_after_delivery';
const DELIVERY_STATES: ReadonlySet<string> = new Set(['delivered_unfinished', 'finished', 'revoked_after_delivery']);

export type EnergyPackDeliveryDoc = {
  schemaVersion: 1;
  deliveryId: string;
  identityKey: string;
  lotId: string;
  platform: EnergyPackPlatform;
  productId: string;
  amount: number;
  deliveryState: DeliveryState;
  storeFinish: StoreFinishState;
  storeFinishAttempts: number;
  /** Last consume outcome reason (explicit, never swallowed); null before any attempt. */
  lastStoreFinishReason: string | null;
  createdAtMs: number;
  updatedAtMs: number;
  storeFinishedAtMs: number | null;
  /**
   * Android only while `storeFinish === 'pending'`: the Play purchase token
   * needed for server consume recovery (RTDN / local worker). Cleared when
   * finish leaves pending. Never written for iOS.
   */
  pendingPlayToken: string | null;
};

/** deliveryState after a store-finish change (a refund state is terminal). */
export function deliveryStateFor(current: DeliveryState | null, storeFinish: StoreFinishState): DeliveryState {
  if (current === 'revoked_after_delivery') return current;
  return storeFinish === 'pending' ? 'delivered_unfinished' : 'finished';
}

export type EnergyPackOutcome =
  | {
    status: 'delivered';
    created: boolean;
    lotId: string;
    amount: number;
    storeFinish: StoreFinishState;
    /** Why the store finish is not `done` (null when nothing is outstanding). */
    storeFinishReason: string | null;
  }
  | { status: 'pending'; reason: string }
  | { status: 'rejected'; reason: string }
  | { status: 'retry'; reason: string }
  | { status: 'error'; reason: string };

export type EnergyPackRecoveryOutcome =
  | { status: 'recovered'; storeFinish: StoreFinishState; storeFinishReason: string | null }
  | { status: 'not_found' }
  | { status: 'pending'; reason: string }
  | { status: 'rejected'; reason: string }
  | { status: 'retry'; reason: string };

export type EnergyPackServiceDeps = {
  /** The shared durable Firestore client (null → every call `retry`). */
  firestore: FirestoreLike | null;
  clock: ServerClock;
  verifiers: EnergyPackStoreVerifiers;
  playFinisher: PlayEnergyStoreFinisher;
  /** Required for RTDN / worker consume recovery (lot id from package + token). */
  playPackageName?: string | null;
};

const HEX64 = /^[a-f0-9]{64}$/;

export const energyPackDeliveryIdFor = (lotId: string) => sha256(`energy-pack-delivery\0${lotId}`);

/** Strict parser (fail closed): any wrong field throws `corrupt_state` (nothing is masked). */
export function parseEnergyPackDelivery(
  raw: Record<string, unknown> | undefined,
  deliveryId: string,
): EnergyPackDeliveryDoc {
  const bad = () => new EnergyLedgerError('corrupt_state');
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || raw.deliveryId !== deliveryId) throw bad();
  const count = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (typeof raw.identityKey !== 'string' || raw.identityKey.length === 0) throw bad();
  if (typeof raw.lotId !== 'string' || !HEX64.test(raw.lotId) || energyPackDeliveryIdFor(raw.lotId) !== deliveryId) throw bad();
  if (raw.platform !== 'android' && raw.platform !== 'ios') throw bad();
  if (typeof raw.productId !== 'string' || raw.productId.length === 0) throw bad();
  if (!count(raw.amount) || (raw.amount as number) < 1) throw bad();
  if (typeof raw.storeFinish !== 'string' || !STORE_FINISH_STATES.has(raw.storeFinish)) throw bad();
  if (typeof raw.deliveryState !== 'string' || !DELIVERY_STATES.has(raw.deliveryState)) throw bad();
  if (raw.lastStoreFinishReason !== null && (typeof raw.lastStoreFinishReason !== 'string' || raw.lastStoreFinishReason.length === 0)) {
    throw bad();
  }
  if (!count(raw.storeFinishAttempts) || !count(raw.createdAtMs) || !count(raw.updatedAtMs)) throw bad();
  if (raw.storeFinishedAtMs !== null && !count(raw.storeFinishedAtMs)) throw bad();
  const pendingPlayToken = parsePendingPlayToken(raw.pendingPlayToken, raw.storeFinish as StoreFinishState, raw.platform);
  return {
    schemaVersion: 1,
    deliveryId,
    identityKey: raw.identityKey,
    lotId: raw.lotId,
    platform: raw.platform,
    productId: raw.productId,
    amount: raw.amount as number,
    deliveryState: raw.deliveryState as DeliveryState,
    storeFinish: raw.storeFinish as StoreFinishState,
    storeFinishAttempts: raw.storeFinishAttempts as number,
    lastStoreFinishReason: raw.lastStoreFinishReason as string | null,
    createdAtMs: raw.createdAtMs as number,
    updatedAtMs: raw.updatedAtMs as number,
    storeFinishedAtMs: raw.storeFinishedAtMs as number | null,
    pendingPlayToken,
  };
}

/** Token only while Android finish is pending; absent/null elsewhere. */
function parsePendingPlayToken(
  value: unknown,
  storeFinish: StoreFinishState,
  platform: EnergyPackPlatform,
): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > 4096) {
    throw new EnergyLedgerError('corrupt_state');
  }
  if (platform !== 'android' || storeFinish !== 'pending') throw new EnergyLedgerError('corrupt_state');
  return value;
}

type CheckedRequest = {
  platform: EnergyPackPlatform;
  authSubject: string;
  identityKey: string;
  productId: string;
  /** Android purchase token / iOS signed transaction (memory only). */
  storeProof: string;
};

function exact(value: unknown, max: number): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > max) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

/** Reads ONLY the named request fields; any amount / price / owner field is ignored. */
function checkRequest(request: EnergyPackPurchaseRequest): CheckedRequest | { rejected: string } {
  if (!request || typeof request !== 'object') return { rejected: 'invalid_request' };
  const platform = request.platform;
  if (platform !== 'android' && platform !== 'ios') return { rejected: 'invalid_request' };
  const authSubject = exact(request.authSubject, MAX_IDENTITY_KEY_LENGTH);
  if (!authSubject) return { rejected: 'invalid_identity' };
  const productId = exact(request.productId, MAX_SOURCE_REF_LENGTH);
  if (!productId) return { rejected: 'invalid_request' };
  const proofRaw = platform === 'android'
    ? (request as { purchaseToken?: unknown }).purchaseToken
    : (request as { signedTransaction?: unknown }).signedTransaction;
  const storeProof = typeof proofRaw === 'string' ? proofRaw.trim() : '';
  if (!storeProof || storeProof.includes('\0')) return { rejected: 'invalid_token' };
  if (platform === 'android' && storeProof.length > MAX_SOURCE_REF_LENGTH) return { rejected: 'invalid_token' };
  return { platform, authSubject, identityKey: identityKeyFromSubject(authSubject), productId, storeProof };
}

/** Boundary reasons renamed for the energy pack contract. */
function rejectReason(reason: string): string {
  if (reason === 'unknown_product') return 'product_unknown';
  return reason;
}

function ledgerFailure(error: unknown): EnergyPackOutcome {
  if (findAccountDeletedError(error)) return { status: 'rejected', reason: 'account_deleted' };
  if (error instanceof EnergyLedgerError) {
    switch (error.code) {
      case 'source_owned_by_other':
        return { status: 'rejected', reason: 'purchase_bound_to_other_account' };
      case 'source_alias_conflict':
        return { status: 'rejected', reason: 'purchase_alias_conflict' };
      case 'replay_mismatch':
        return { status: 'rejected', reason: 'purchase_replay_mismatch' };
      case 'already_consumed':
        return { status: 'rejected', reason: 'store_already_consumed' };
      case 'source_revoked':
        return { status: 'rejected', reason: 'purchase_refunded' };
      case 'capacity_exceeded':
        return { status: 'rejected', reason: 'capacity_exceeded' };
      case 'invalid_input':
      case 'invalid_source':
        return { status: 'rejected', reason: error.code };
      case 'corrupt_state':
        return { status: 'error', reason: 'corrupt_state' };
      default:
        return { status: 'retry', reason: 'store_unavailable' };
    }
  }
  return { status: 'retry', reason: 'store_unavailable' };
}

export type ConsumeClassification = { state: 'done' | 'pending' | 'store_gone'; reason: string };

/**
 * Consume answer → next store-finish state + explicit reason.
 * R1: only 410 is definitive; 404 / applicationNotFound / no status → retry;
 * 409 concurrentUpdate (and any other non-2xx) → retry, never "done".
 */
export function classifyPlayConsume(result: PlayEnergyConsumeResult | null | undefined): ConsumeClassification {
  if (!result || typeof result !== 'object') return { state: 'pending', reason: 'consume_failed' };
  if (result.status === 'consumed') return { state: 'done', reason: 'consumed' };
  const reasonsOf = (r: readonly string[] | undefined) =>
    Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [];
  if (result.status === 'not_found' || (result.status === 'http_error' && (result.httpStatus === 404 || result.httpStatus === 410))) {
    const status = typeof result.httpStatus === 'number' ? result.httpStatus : 404;
    const kind = classifyPlayNotFound(status, reasonsOf(result.reasons));
    if (kind === 'definitive') return { state: 'store_gone', reason: 'consume_gone_410' };
    return { state: 'pending', reason: kind === 'config' ? 'play_application_not_found' : 'play_not_found_unconfirmed' };
  }
  if (result.status === 'http_error') {
    const s = result.httpStatus;
    if (typeof s === 'number' && s >= 200 && s < 300) return { state: 'done', reason: 'consumed' };
    return { state: 'pending', reason: s === 409 ? 'consume_conflict_409' : `consume_http_${s}` };
  }
  if (result.status === 'unavailable') {
    return { state: 'pending', reason: typeof result.reason === 'string' && result.reason ? result.reason : 'consume_unavailable' };
  }
  return { state: 'pending', reason: 'consume_failed' };
}

export class EnergyPackService {
  private readonly ledger: FirestoreEnergyLedger | null;

  constructor(private readonly deps: EnergyPackServiceDeps) {
    // The ledger is built HERE on the same client: the delivery transaction
    // and the ledger writes always share one Firestore client.
    this.ledger = deps.firestore ? new FirestoreEnergyLedger(deps.firestore, deps.clock) : null;
  }

  /** Verify → one delivery transaction → (Android) consume after the commit. */
  async deliver(request: EnergyPackPurchaseRequest): Promise<EnergyPackOutcome> {
    const checked = checkRequest(request);
    if ('rejected' in checked) return { status: 'rejected', reason: checked.rejected };
    const firestore = this.deps.firestore;
    const ledger = this.ledger;
    if (!firestore || !ledger) return { status: 'retry', reason: 'store_unavailable' };
    const verified = await this.verify(checked);
    if (!('ok' in verified)) return verified.outcome;
    const source = verified.ok;
    const lotId = lotIdFor('purchase', source.sourceRef);
    const deliveryId = energyPackDeliveryIdFor(lotId);
    const deliveryRef = firestore.collection(ENERGY_STORE_DELIVERIES).doc(deliveryId);
    let delivered: { created: boolean; delivery: EnergyPackDeliveryDoc };
    try {
      delivered = await runLedgerTransaction(firestore, async (tx) => {
        // ---- reads (ledger: barrier, lot, aliases, balance; then the delivery record)
        const credit = await ledger.prepareCreditWithin(tx, source);
        if (credit.result.lotId !== lotId) throw new EnergyLedgerError('corrupt_state');
        const snap = await tx.get(deliveryRef);
        const nowMs = toEpochMs(this.deps.clock.now());
        const existing = snap.exists ? parseEnergyPackDelivery(snap.data(), deliveryId) : null;
        if (existing && (existing.identityKey !== source.identityKey || existing.lotId !== lotId)) {
          throw new EnergyLedgerError('corrupt_state');
        }
        if (existing && (existing.productId !== source.catalogKey || existing.amount !== source.amount)) {
          throw new EnergyLedgerError('replay_mismatch');
        }
        // A new credit never meets an existing delivery record.
        if (existing && credit.result.created) throw new EnergyLedgerError('corrupt_state');
        let delivery: EnergyPackDeliveryDoc = existing ?? {
          schemaVersion: 1,
          deliveryId,
          identityKey: source.identityKey,
          lotId,
          platform: checked.platform,
          productId: source.catalogKey,
          amount: source.amount,
          deliveryState: checked.platform === 'android' ? 'delivered_unfinished' : 'finished',
          storeFinish: checked.platform === 'android' ? 'pending' : 'not_required',
          storeFinishAttempts: 0,
          lastStoreFinishReason: checked.platform === 'android' ? null : 'client_finishes_ios',
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          storeFinishedAtMs: null,
          pendingPlayToken: checked.platform === 'android' ? checked.storeProof : null,
        };
        let write = existing === null;
        // Keep the Play token while finish is still pending (server recover / RTDN).
        if (existing && checked.platform === 'android' && delivery.storeFinish === 'pending'
          && delivery.pendingPlayToken !== checked.storeProof) {
          delivery = { ...delivery, pendingPlayToken: checked.storeProof, updatedAtMs: nowMs };
          write = true;
        }
        // The store already reports the purchase consumed: finish is proven.
        if (source.replayOnly && delivery.storeFinish === 'pending') {
          delivery = {
            ...delivery,
            storeFinish: 'done',
            deliveryState: deliveryStateFor(delivery.deliveryState, 'done'),
            lastStoreFinishReason: 'store_reports_consumed',
            updatedAtMs: nowMs,
            storeFinishedAtMs: nowMs,
            pendingPlayToken: null,
          };
          write = true;
        }
        // ---- writes (no read below this line)
        credit.apply();
        if (write) tx.set(deliveryRef, { ...delivery });
        return { created: credit.result.created, delivery };
      });
    } catch (error) {
      // Nothing was committed: no store finish runs.
      return ledgerFailure(error);
    }
    let finish: FinishResult = {
      storeFinish: delivered.delivery.storeFinish,
      reason: delivered.delivery.storeFinish === 'done' || delivered.delivery.storeFinish === 'not_required'
        ? null
        : delivered.delivery.lastStoreFinishReason,
    };
    if (checked.platform === 'android' && finish.storeFinish === 'pending') {
      finish = await this.finishPlay(source.identityKey, deliveryId, checked.productId, checked.storeProof);
    }
    return {
      status: 'delivered', created: delivered.created, lotId, amount: source.amount,
      storeFinish: finish.storeFinish, storeFinishReason: finish.reason,
    };
  }

  /**
   * Recovery without any credit path: re-verifies the presented purchase,
   * reads the delivery record and retries the Play consume while it is
   * `pending`. No lot, balance or alias is written here.
   */
  async recoverPendingStoreFinish(request: EnergyPackPurchaseRequest): Promise<EnergyPackRecoveryOutcome> {
    const checked = checkRequest(request);
    if ('rejected' in checked) return { status: 'rejected', reason: checked.rejected };
    const firestore = this.deps.firestore;
    if (!firestore) return { status: 'retry', reason: 'store_unavailable' };
    const verified = await this.verify(checked);
    if (!('ok' in verified)) {
      const o = verified.outcome;
      if (o.status === 'pending' || o.status === 'rejected' || o.status === 'retry') return o;
      return { status: 'retry', reason: o.status === 'error' ? o.reason : 'store_unavailable' };
    }
    const source = verified.ok;
    const lotId = lotIdFor('purchase', source.sourceRef);
    const deliveryId = energyPackDeliveryIdFor(lotId);
    let delivery: EnergyPackDeliveryDoc | null;
    try {
      delivery = await runLedgerTransaction(firestore, async (tx) => {
        if (await deletionBarrierExists(tx, firestore, source.identityKey)) return null;
        const snap = await tx.get(firestore.collection(ENERGY_STORE_DELIVERIES).doc(deliveryId));
        if (!snap.exists) return null;
        const lotSnap = await tx.get(firestore.collection(ENERGY_LOTS).doc(lotId));
        const parsed = parseEnergyPackDelivery(snap.data(), deliveryId);
        if (parsed.identityKey !== source.identityKey) throw new EnergyLedgerError('source_owned_by_other');
        if (!lotSnap.exists || storedLotOwner(lotSnap.data(), lotId) !== source.identityKey) {
          throw new EnergyLedgerError('corrupt_state');
        }
        return parsed;
      });
    } catch (error) {
      const failure = ledgerFailure(error);
      if (failure.status === 'rejected' || failure.status === 'retry') return failure;
      return { status: 'retry', reason: failure.status === 'error' ? failure.reason : 'store_unavailable' };
    }
    if (!delivery) return { status: 'not_found' };
    if (delivery.platform !== checked.platform || delivery.productId !== checked.productId) {
      return { status: 'rejected', reason: 'purchase_replay_mismatch' };
    }
    if (delivery.storeFinish !== 'pending' || checked.platform !== 'android') {
      return { status: 'recovered', storeFinish: delivery.storeFinish, storeFinishReason: null };
    }
    const finish = source.replayOnly
      ? await this.markStoreFinish(source.identityKey, deliveryId, { state: 'done', reason: 'store_reports_consumed' })
      : await this.finishPlay(source.identityKey, deliveryId, checked.productId, checked.storeProof);
    return { status: 'recovered', storeFinish: finish.storeFinish, storeFinishReason: finish.reason };
  }

  /**
   * Server-only Play consume retry (RTDN observe / local pending worker).
   * No credit path and no auth subject: the delivery lot is the hash of this
   * package + token. Missing delivery → `not_found` (caller may ignore).
   */
  async retryPendingPlayConsume(input: {
    productId: string;
    purchaseToken: string;
    playPackageName?: string | null;
  }): Promise<EnergyPackRecoveryOutcome> {
    const productId = exact(input?.productId, MAX_SOURCE_REF_LENGTH);
    const purchaseToken = exact(input?.purchaseToken, 4096);
    const packageName = exact(input?.playPackageName ?? this.deps.playPackageName, MAX_SOURCE_REF_LENGTH);
    if (!productId || !purchaseToken || !packageName) return { status: 'rejected', reason: 'invalid_request' };
    const firestore = this.deps.firestore;
    if (!firestore) return { status: 'retry', reason: 'store_unavailable' };
    // Same canonical ref the purchase adapter / refund path mint (avoid import cycle).
    const lotId = lotIdFor('purchase', `play\0${packageName}\0${purchaseToken}`);
    const deliveryId = energyPackDeliveryIdFor(lotId);
    let delivery: EnergyPackDeliveryDoc | null;
    try {
      const snap = await firestore.collection(ENERGY_STORE_DELIVERIES).doc(deliveryId).get();
      if (!snap.exists) return { status: 'not_found' };
      delivery = parseEnergyPackDelivery(snap.data(), deliveryId);
    } catch (error) {
      const failure = ledgerFailure(error);
      if (failure.status === 'rejected' || failure.status === 'retry') return failure;
      return { status: 'retry', reason: failure.status === 'error' ? failure.reason : 'store_unavailable' };
    }
    if (delivery.platform !== 'android' || delivery.productId !== productId || delivery.lotId !== lotId) {
      return { status: 'rejected', reason: 'purchase_replay_mismatch' };
    }
    if (delivery.storeFinish !== 'pending') {
      return { status: 'recovered', storeFinish: delivery.storeFinish, storeFinishReason: null };
    }
    const finish = await this.finishPlay(delivery.identityKey, deliveryId, productId, purchaseToken);
    return { status: 'recovered', storeFinish: finish.storeFinish, storeFinishReason: finish.reason };
  }

  private async verify(
    checked: CheckedRequest,
  ): Promise<{ ok: VerifiedEnergySource } | { outcome: EnergyPackOutcome }> {
    let decision: EnergySourceDecision;
    try {
      decision = checked.platform === 'android'
        ? (await this.deps.verifiers.play.verify({
          identityKey: checked.identityKey,
          authSubject: checked.authSubject,
          productId: checked.productId,
          purchaseToken: checked.storeProof,
        })).decision
        : (await this.deps.verifiers.apple.verify({
          identityKey: checked.identityKey,
          productId: checked.productId,
          signedTransaction: checked.storeProof,
        })).decision;
    } catch {
      return { outcome: { status: 'retry', reason: 'provider_unavailable' } };
    }
    if (!decision || typeof decision !== 'object') return { outcome: { status: 'retry', reason: 'provider_unavailable' } };
    if ('pending' in decision) return { outcome: { status: 'pending', reason: decision.reason } };
    if ('unavailable' in decision) return { outcome: { status: 'retry', reason: decision.reason } };
    if ('rejected' in decision) return { outcome: { status: 'rejected', reason: rejectReason(decision.reason) } };
    const source = decision.ok;
    // Defense in depth: the minted source must describe THIS request.
    const kind = checked.platform === 'android' ? 'play_purchase' : 'apple_purchase';
    if (!isIssuedEnergySource(source) || source.kind !== kind || source.ledgerSource !== 'purchase') {
      return { outcome: { status: 'rejected', reason: 'invalid_source' } };
    }
    if (source.identityKey !== checked.identityKey) return { outcome: { status: 'rejected', reason: 'invalid_identity' } };
    if (source.catalogKey !== checked.productId) return { outcome: { status: 'rejected', reason: 'product_mismatch' } };
    return { ok: source };
  }

  /** Play consume strictly AFTER the delivery commit; never for a deleted owner. */
  private async finishPlay(
    identityKey: string,
    deliveryId: string,
    productId: string,
    purchaseToken: string,
  ): Promise<FinishResult> {
    const firestore = this.deps.firestore;
    if (!firestore) return { storeFinish: 'pending', reason: 'store_unavailable' };
    try {
      if (await hasDeletionBarrier(firestore, identityKey)) return { storeFinish: 'pending', reason: 'owner_deleted' };
    } catch {
      return { storeFinish: 'pending', reason: 'barrier_check_failed' };
    }
    let result: PlayEnergyConsumeResult | null;
    try {
      result = await this.deps.playFinisher.consume({ productId, purchaseToken });
    } catch {
      result = null;
    }
    return this.markStoreFinish(identityKey, deliveryId, classifyPlayConsume(result));
  }

  /**
   * Records the consume outcome (state + reason + attempt count, explicitly).
   * Never recreates a deleted record, never writes for a deleted owner, never
   * downgrades a finished state. A failed record write is reported as
   * `record_write_failed` (never as success).
   */
  private async markStoreFinish(
    identityKey: string,
    deliveryId: string,
    next: ConsumeClassification,
  ): Promise<FinishResult> {
    const firestore = this.deps.firestore;
    if (!firestore) return { storeFinish: 'pending', reason: 'store_unavailable' };
    const ref: FirestoreDocRefLike = firestore.collection(ENERGY_STORE_DELIVERIES).doc(deliveryId);
    try {
      return await runLedgerTransaction(firestore, async (tx): Promise<FinishResult> => {
        if (await deletionBarrierExists(tx, firestore, identityKey)) return { storeFinish: 'pending', reason: 'owner_deleted' };
        const snap = await tx.get(ref);
        if (!snap.exists) return { storeFinish: 'pending', reason: 'delivery_record_missing' };
        const current = parseEnergyPackDelivery(snap.data(), deliveryId);
        if (current.identityKey !== identityKey) return { storeFinish: 'pending', reason: 'owner_mismatch' };
        if (current.storeFinish !== 'pending') return { storeFinish: current.storeFinish, reason: null };
        const nowMs = toEpochMs(this.deps.clock.now());
        tx.set(ref, {
          ...current,
          storeFinish: next.state,
          deliveryState: deliveryStateFor(current.deliveryState, next.state),
          storeFinishAttempts: current.storeFinishAttempts + 1,
          lastStoreFinishReason: next.reason,
          updatedAtMs: nowMs,
          storeFinishedAtMs: next.state === 'pending' ? null : nowMs,
          // Token stays only while consume is still outstanding.
          pendingPlayToken: next.state === 'pending' ? current.pendingPlayToken : null,
        });
        return { storeFinish: next.state, reason: next.state === 'done' ? null : next.reason };
      });
    } catch {
      return { storeFinish: 'pending', reason: 'record_write_failed' };
    }
  }
}

type FinishResult = { storeFinish: StoreFinishState; reason: string | null };

export function createEnergyPackService(deps: EnergyPackServiceDeps): EnergyPackService {
  return new EnergyPackService(deps);
}
