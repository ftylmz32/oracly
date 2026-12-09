/**
 * D-210 — energy pack refund / revoke. No live store call here: the lookup is
 * injected. PO FIX 22: the Play QA composition (`routes/energy-wallet-wiring.ts`)
 * routes the existing Play RTDN / App Store notices here.
 *
 * Contract (PO D-210 §3 + economy contract R-1..R-8, S1):
 *  - R-1: a refund is applied ONLY when the injected server-side store lookup
 *    confirms it for the store transaction AND the evidence environment equals
 *    this process' ledger target. A notification is a trigger, never proof.
 *  - R-2: lookup unavailable / thrown / unconfirmed Play 404 → `retry`,
 *    NOTHING is written. A Play `410 Gone` is not refund evidence
 *    (`not_refunded`).
 *  - R-3: two-level idempotency — the notice record
 *    `energyStoreNotices/{sha256(notice id)}` (identity-free; a redelivered
 *    notice has no effect) AND the per-transaction refund record
 *    `energyPackRefunds/{sha256(refund + canonical ref)}` (terminal; the same
 *    refund under another notice id has one effect). The refund record is
 *    1:1 with the lot (`lotId` is derived from the same canonical reference).
 *  - R-4: only the lot of THAT purchase (`lotIdFor('purchase', ref)`):
 *    `remaining → revoked`, `available -= remaining`; a reserved share marks
 *    the lot `pendingRevocation` (released → revoked, committed → spent).
 *    Ad-reward lots and unrelated purchase lots are never read or written.
 *  - R-5: the balance never goes negative (ledger validation).
 *  - R-6: deletion barrier → no owner document is written (`owner_deleted`);
 *    owner-less shell → unchanged (`shell_noop`); the balance document is
 *    never (re)created here.
 *  - R-7: refund before delivery → identity-free tombstone
 *    `energyRevokedSources/{lotId}`; a later credit of that lot is refused
 *    by the ledger (`source_revoked`).
 *  - R-8: a refund reversal is RECORDED only (no automatic restore).
 *  - S1: spent energy (`committed`) is recorded only (`shortfall` on the
 *    identity-free refund record + lot counters): no debt, no charge against
 *    another lot / balance, no account penalty.
 * One `runLedgerTransaction` per call: all reads, then all writes.
 */
import { deletionBarrierExists, findAccountDeletedError } from '../account/deletion-barrier.js';
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { classifyPlayNotFound } from '../billing/google-play.js';
import { toEpochMs, type ServerClock } from '../reading/clock.js';
import { runLedgerTransaction } from '../reading/reading-transaction.js';
import { FirestoreEnergyLedger } from './energy-ledger.js';
import { EnergyLedgerError } from './energy-ledger-errors.js';
import {
  ENERGY_LOTS,
  ENERGY_STORE_DELIVERIES,
  ENERGY_STORE_REFUNDS,
  ENERGY_REVOKED_SOURCES,
  ENERGY_STORE_NOTICES,
  lotIdFor,
  MAX_SOURCE_REF_LENGTH,
  sha256,
  storedLotOwner,
} from './energy-ledger-model.js';
import { energyPackDeliveryIdFor, parseEnergyPackDelivery, type EnergyPackPlatform } from './energy-pack-service.js';
import type { EnergyLedgerTarget } from './verifiers/energy-ledger-target.js';

export type EnergyRefundLookupResult =
  | { status: 'refunded'; ledgerTarget: EnergyLedgerTarget }
  | { status: 'refund_reversed'; ledgerTarget: EnergyLedgerTarget }
  | { status: 'not_refunded' }
  | { status: 'not_found'; httpStatus?: number; reasons?: readonly string[] }
  | { status: 'unavailable'; reason: string };

/** Server-side store read of the refund state of ONE store transaction. */
export interface EnergyRefundLookup {
  check(input: {
    platform: EnergyPackPlatform;
    productId: string;
    /** Android purchase token / iOS (original) transaction id. */
    storeTransactionId: string;
  }): Promise<EnergyRefundLookupResult>;
}

/** Production placeholder: no store refund client is wired → always `retry`. */
export const UNWIRED_ENERGY_REFUND_LOOKUP: EnergyRefundLookup = Object.freeze({
  async check(): Promise<EnergyRefundLookupResult> {
    return { status: 'unavailable', reason: 'refund_lookup_unwired' };
  },
});

export type EnergyRefundRequest = {
  platform: EnergyPackPlatform;
  productId: string;
  storeTransactionId: string;
  /** Store notice id (RTDN message id / App Store notificationUUID), if any. */
  noticeId?: string;
};

export type EnergyRefundDeps = {
  firestore: FirestoreLike | null;
  clock: ServerClock;
  lookup: EnergyRefundLookup;
  /** Ledger target of this process (evidence must match). */
  ledgerTarget: EnergyLedgerTarget;
  /** Server configuration (same values the purchase boundary uses). */
  playPackageName: string | null;
  appleBundleId: string | null;
};

export type RefundRecordOutcome = 'revoked_after_delivery' | 'revoked_before_delivery' | 'shell_noop';
export type NoticeOutcome = RefundRecordOutcome | 'owner_deleted' | 'refund_replayed' | 'refund_reversed_recorded';

export type EnergyRefundOutcome =
  | {
    status: 'revoked';
    /** true: this refund was already applied (other notice / retry) — no effect now. */
    replayed: boolean;
    revokedNow: number;
    /** Spent energy of the refunded purchase at refund time: recorded only (no debt). */
    shortfall: number;
    /** Share held by an in-flight spend at refund time (lot marked pendingRevocation). */
    heldAtRefund: number;
  }
  | { status: 'revoked_before_delivery'; replayed: boolean }
  | { status: 'shell_noop'; replayed: boolean }
  | { status: 'owner_deleted' }
  | { status: 'refund_reversed_recorded' }
  | { status: 'notice_replayed'; outcome: NoticeOutcome }
  | { status: 'not_refunded'; reason: string }
  | { status: 'rejected'; reason: string }
  | { status: 'retry'; reason: string }
  | { status: 'error'; reason: string };

export type EnergyRefundDoc = {
  schemaVersion: 1;
  refundId: string;
  lotId: string;
  outcome: RefundRecordOutcome;
  revokedAtRefund: number;
  shortfall: number;
  heldAtRefund: number;
  createdAtMs: number;
};

export type EnergyStoreNoticeDoc = {
  schemaVersion: 1;
  noticeId: string;
  status: 'applied';
  outcome: NoticeOutcome;
  lotId: string;
  atMs: number;
};

const HEX64 = /^[a-f0-9]{64}$/;
const REFUND_OUTCOMES: ReadonlySet<string> = new Set(['revoked_after_delivery', 'revoked_before_delivery', 'shell_noop']);
const NOTICE_OUTCOMES: ReadonlySet<string> = new Set([
  'revoked_after_delivery', 'revoked_before_delivery', 'shell_noop', 'owner_deleted', 'refund_replayed', 'refund_reversed_recorded',
]);

export const energyRefundIdFor = (sourceRef: string) => sha256(`energy-pack-refund\0${sourceRef}`);
export const energyStoreNoticeIdFor = (platform: EnergyPackPlatform, noticeId: string) =>
  sha256(`energy-store-notice\0${platform}\0${noticeId}`);

const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Strict parser; refund records never carry an identity field. */
export function parseEnergyRefund(raw: Record<string, unknown> | undefined, refundId: string): EnergyRefundDoc {
  const bad = () => new EnergyLedgerError('corrupt_state');
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || raw.refundId !== refundId) throw bad();
  if ('identityKey' in raw) throw bad();
  if (typeof raw.lotId !== 'string' || !HEX64.test(raw.lotId)) throw bad();
  if (typeof raw.outcome !== 'string' || !REFUND_OUTCOMES.has(raw.outcome)) throw bad();
  if (!count(raw.revokedAtRefund) || !count(raw.shortfall) || !count(raw.heldAtRefund) || !count(raw.createdAtMs)) throw bad();
  return {
    schemaVersion: 1,
    refundId,
    lotId: raw.lotId,
    outcome: raw.outcome as RefundRecordOutcome,
    revokedAtRefund: raw.revokedAtRefund,
    shortfall: raw.shortfall,
    heldAtRefund: raw.heldAtRefund,
    createdAtMs: raw.createdAtMs,
  };
}

export function parseEnergyStoreNotice(raw: Record<string, unknown> | undefined, noticeId: string): EnergyStoreNoticeDoc {
  const bad = () => new EnergyLedgerError('corrupt_state');
  if (!raw || typeof raw !== 'object' || raw.schemaVersion !== 1 || raw.noticeId !== noticeId) throw bad();
  if ('identityKey' in raw || raw.status !== 'applied') throw bad();
  if (typeof raw.outcome !== 'string' || !NOTICE_OUTCOMES.has(raw.outcome)) throw bad();
  if (typeof raw.lotId !== 'string' || !HEX64.test(raw.lotId) || !count(raw.atMs)) throw bad();
  return { schemaVersion: 1, noticeId, status: 'applied', outcome: raw.outcome as NoticeOutcome, lotId: raw.lotId, atMs: raw.atMs };
}

function cleanToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_SOURCE_REF_LENGTH || trimmed.includes('\0')) return null;
  return trimmed;
}

function cleanKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SOURCE_REF_LENGTH) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

/** Same canonical reference the purchase adapter mints (play / apple namespace). */
export function energyPackSourceRef(platform: EnergyPackPlatform, appId: string, transaction: string): string {
  return platform === 'android' ? `play\0${appId}\0${transaction}` : `apple\0${appId}\0${transaction}`;
}

type Evidence = { kind: 'refunded' | 'refund_reversed' };

function classifyLookup(result: EnergyRefundLookupResult | null, target: EnergyLedgerTarget): Evidence | EnergyRefundOutcome {
  if (!result || typeof result !== 'object') return { status: 'retry', reason: 'provider_unavailable' };
  if (result.status === 'refunded' || result.status === 'refund_reversed') {
    if (result.ledgerTarget !== target) return { status: 'rejected', reason: 'environment_mismatch' };
    return { kind: result.status };
  }
  if (result.status === 'not_refunded') return { status: 'not_refunded', reason: 'store_not_refunded' };
  if (result.status === 'not_found') {
    const status = typeof result.httpStatus === 'number' ? result.httpStatus : 404;
    const reasons = Array.isArray(result.reasons) ? result.reasons.filter((r): r is string => typeof r === 'string') : [];
    const kind = classifyPlayNotFound(status, reasons);
    if (kind === 'definitive') return { status: 'not_refunded', reason: 'store_gone_not_refund_proof' };
    return { status: 'retry', reason: kind === 'config' ? 'play_application_not_found' : 'play_not_found_unconfirmed' };
  }
  return { status: 'retry', reason: 'provider_unavailable' };
}

export class EnergyPackRefundProcessor {
  private readonly ledger: FirestoreEnergyLedger | null;

  constructor(private readonly deps: EnergyRefundDeps) {
    this.ledger = deps.firestore ? new FirestoreEnergyLedger(deps.firestore, deps.clock) : null;
  }

  async process(request: EnergyRefundRequest): Promise<EnergyRefundOutcome> {
    const platform = request?.platform;
    if (platform !== 'android' && platform !== 'ios') return { status: 'rejected', reason: 'invalid_request' };
    const productId = cleanKey(request.productId);
    const transaction = cleanToken(request.storeTransactionId);
    if (!productId || !transaction) return { status: 'rejected', reason: 'invalid_request' };
    const notice = request.noticeId === undefined ? null : cleanToken(request.noticeId);
    if (request.noticeId !== undefined && !notice) return { status: 'rejected', reason: 'invalid_request' };
    const target = this.deps.ledgerTarget;
    if (target !== 'production' && target !== 'qa') return { status: 'retry', reason: 'ledger_target_unconfigured' };
    const appId = cleanKey(platform === 'android' ? this.deps.playPackageName : this.deps.appleBundleId);
    if (!appId) return { status: 'retry', reason: 'store_app_unconfigured' };
    const firestore = this.deps.firestore;
    const ledger = this.ledger;
    if (!firestore || !ledger) return { status: 'retry', reason: 'store_unavailable' };

    let lookup: EnergyRefundLookupResult | null;
    try {
      lookup = await this.deps.lookup.check({ platform, productId, storeTransactionId: transaction });
    } catch {
      lookup = null;
    }
    const evidence = classifyLookup(lookup, target);
    if (!('kind' in evidence)) return evidence; // R-2: nothing written

    const sourceRef = energyPackSourceRef(platform, appId, transaction);
    const lotId = lotIdFor('purchase', sourceRef);
    const refundId = energyRefundIdFor(sourceRef);
    const noticeDocId = notice ? energyStoreNoticeIdFor(platform, notice) : null;
    const refundRef = firestore.collection(ENERGY_STORE_REFUNDS).doc(refundId);
    const lotRef = firestore.collection(ENERGY_LOTS).doc(lotId);
    const tombstoneRef = firestore.collection(ENERGY_REVOKED_SOURCES).doc(lotId);
    const deliveryId = energyPackDeliveryIdFor(lotId);
    const deliveryRef = firestore.collection(ENERGY_STORE_DELIVERIES).doc(deliveryId);
    const noticeRef = noticeDocId ? firestore.collection(ENERGY_STORE_NOTICES).doc(noticeDocId) : null;

    try {
      return await runLedgerTransaction(firestore, async (tx): Promise<EnergyRefundOutcome> => {
        const nowMs = toEpochMs(this.deps.clock.now());
        // ---- reads
        if (noticeRef && noticeDocId) {
          const noticeSnap = await tx.get(noticeRef);
          if (noticeSnap.exists) {
            const seen = parseEnergyStoreNotice(noticeSnap.data(), noticeDocId);
            if (seen.lotId !== lotId) throw new EnergyLedgerError('corrupt_state');
            return { status: 'notice_replayed', outcome: seen.outcome };
          }
        }
        const refundSnap = await tx.get(refundRef);
        const marker = refundSnap.exists ? parseEnergyRefund(refundSnap.data(), refundId) : null;
        if (marker && marker.lotId !== lotId) throw new EnergyLedgerError('corrupt_state');
        const recordNotice = (outcome: NoticeOutcome) => {
          if (noticeRef && noticeDocId) {
            tx.set(noticeRef, { schemaVersion: 1, noticeId: noticeDocId, status: 'applied', outcome, lotId, atMs: nowMs });
          }
        };

        // R-8: a reversal is recorded only — never restores energy.
        if (evidence.kind === 'refund_reversed') {
          recordNotice('refund_reversed_recorded');
          return { status: 'refund_reversed_recorded' };
        }

        const lotSnap = await tx.get(lotRef);
        if (!lotSnap.exists) {
          // R-7: refund before delivery → identity-free tombstone.
          const tombSnap = await tx.get(tombstoneRef);
          if (marker && marker.outcome !== 'revoked_before_delivery') throw new EnergyLedgerError('corrupt_state');
          if (marker) {
            recordNotice('refund_replayed');
            return { status: 'revoked_before_delivery', replayed: true };
          }
          if (!tombSnap.exists) tx.set(tombstoneRef, { schemaVersion: 1, lotId, createdAtMs: nowMs });
          tx.set(refundRef, refundDoc(refundId, lotId, 'revoked_before_delivery', 0, 0, 0, nowMs));
          recordNotice('revoked_before_delivery');
          return { status: 'revoked_before_delivery', replayed: false };
        }
        const owner = storedLotOwner(lotSnap.data(), lotId);
        if (owner === null) {
          // R-6: owner-less shell stays unchanged; only identity-free records.
          if (marker) {
            recordNotice('refund_replayed');
            return { status: 'shell_noop', replayed: true };
          }
          tx.set(refundRef, refundDoc(refundId, lotId, 'shell_noop', 0, 0, 0, nowMs));
          recordNotice('shell_noop');
          return { status: 'shell_noop', replayed: false };
        }
        if (await deletionBarrierExists(tx, firestore, owner)) {
          // R-6: no owner document is written; the sweep makes the shell.
          recordNotice('owner_deleted');
          return { status: 'owner_deleted' };
        }
        if (marker) {
          // Same refund under another notice id / retry: one effect only.
          recordNotice('refund_replayed');
          return {
            status: 'revoked', replayed: true, revokedNow: 0, shortfall: marker.shortfall, heldAtRefund: marker.heldAtRefund,
          };
        }
        const deliverySnap = await tx.get(deliveryRef);
        const delivery = deliverySnap.exists ? parseEnergyPackDelivery(deliverySnap.data(), deliveryId) : null;
        if (delivery) {
          if (delivery.identityKey !== owner || delivery.lotId !== lotId) throw new EnergyLedgerError('corrupt_state');
          if (delivery.productId !== productId || delivery.platform !== platform) {
            return { status: 'rejected', reason: 'product_mismatch' };
          }
        }
        const revoke = await ledger.prepareRevokeUnusedWithin(tx, {
          identityKey: owner, lotId, revocationId: refundId,
        });
        const after = revoke.result;
        // ---- writes (no read below this line)
        revoke.apply();
        tx.set(refundRef, refundDoc(refundId, lotId, 'revoked_after_delivery', after.revokedNow, after.committed, after.reserved, nowMs));
        if (delivery) {
          tx.set(deliveryRef, { ...delivery, deliveryState: 'revoked_after_delivery', updatedAtMs: nowMs });
        }
        recordNotice('revoked_after_delivery');
        return {
          status: 'revoked', replayed: false, revokedNow: after.revokedNow, shortfall: after.committed, heldAtRefund: after.reserved,
        };
      });
    } catch (error) {
      if (findAccountDeletedError(error)) return { status: 'owner_deleted' };
      if (error instanceof EnergyLedgerError) {
        if (error.code === 'unavailable') return { status: 'retry', reason: 'store_unavailable' };
        if (error.code === 'invalid_source') return { status: 'rejected', reason: 'not_a_purchase_lot' };
        return { status: 'error', reason: error.code };
      }
      return { status: 'retry', reason: 'store_unavailable' };
    }
  }
}

function refundDoc(
  refundId: string,
  lotId: string,
  outcome: RefundRecordOutcome,
  revokedAtRefund: number,
  shortfall: number,
  heldAtRefund: number,
  nowMs: number,
): Record<string, unknown> {
  return { schemaVersion: 1, refundId, lotId, outcome, revokedAtRefund, shortfall, heldAtRefund, createdAtMs: nowMs };
}

export function createEnergyPackRefundProcessor(deps: EnergyRefundDeps): EnergyPackRefundProcessor {
  return new EnergyPackRefundProcessor(deps);
}
