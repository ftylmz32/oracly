/**
 * D-208 — REAL `reading_commerce` adapter: the older server-owned Coffee
 * credits (`ReadingEntitlementLedger`) as a protected spend source of the
 * orchestrator. Coffee only (palm is outside the orchestrator scope).
 *
 * The ledger takes no external transaction, so this adapter does NOT call it.
 * It uses the ledger's own document model (exported collection names, balance
 * parser, lot helpers) and implements reserve / settle as read-only `prepare`
 * steps whose writes run in the orchestrator's single ledger transaction.
 * Every read happens before the first write (Firestore rule); the legacy
 * `bind` / `restoreHold` read-after-write order is NOT copied.
 *
 * reserve  == legacy `consume` + `bind` in one step: balance-1, oldest lot
 *             assigned, hold `held` with the operationId, BY_OPERATION
 *             pointer. NO `readingEntitlementOpen` item is written: the legacy
 *             `reconcile` would otherwise refund the hold after its lease
 *             because the operation is not a legacy one (free reading).
 * commit   == the hold stays `held` (the ledger has no consumed state) and a
 *             `reading_completed` event is written (legacy `noteCompleted`).
 * release  == legacy `restoreHold`: a store-refunded purchase lot forfeits the
 *             unit, otherwise the lot and balance get it back.
 *
 * Any existing hold or BY_OPERATION record for this operation means the
 * legacy route (or a corrupt state) already touched it → `corrupt_state`
 * (never a second charge). Hold documents carry `ownerUserId`, so the
 * existing owner-commerce sweep deletes them with the account.
 */
import type { FirestoreDocRefLike, FirestoreLike, FirestoreTransactionLike } from '../../../billing/entitlement-repository.js';
import {
  addReadingEntitlementBalance,
  READING_ENTITLEMENT_COLLECTIONS as C,
  readReadingEntitlementBalance,
} from '../../../reading/reading-entitlement-ledger.js';
import { readingDocId } from '../../../reading/reading-entitlement-ids.js';
import { giveLot, readLots, takeLot } from '../../../reading/reading-entitlement-lots.js';
import { spendCorrupt } from '../spend-decision-model.js';
import {
  issueAdapterHold,
  issueAdapterSettle,
  registerAdapterClass,
  type ProtectedHold,
  type ProtectedReserveInput,
  type ProtectedRightAdapter,
  type ProtectedSettle,
  type ProtectedSettleInput,
} from '../protected-right-adapter.js';

const FEATURE = 'coffee' as const;
const SUPPORTED_KIND = 'coffee';

/** Hold id of the orchestrator decision (own namespace of the ledger's hold id). */
export function readingCommerceHoldIdFor(identityKey: string, decisionId: string): string {
  return readingDocId(`${identityKey}\0spend-decision:${decisionId}`);
}

export class ReadingCommerceAdapter implements ProtectedRightAdapter {
  readonly adapterId = 'reading_commerce' as const;

  constructor(private readonly store: FirestoreLike) {
    if (!store || typeof store.collection !== 'function' || typeof store.runTransaction !== 'function') {
      throw spendCorrupt();
    }
  }

  supports(readingKind: string): boolean {
    return readingKind === SUPPORTED_KIND;
  }

  async prepareReserve(tx: FirestoreTransactionLike, input: ProtectedReserveInput): Promise<ProtectedHold | null> {
    if (!this.supports(input.readingKind)) return null;
    const owner = input.identityKey;
    const holdId = readingCommerceHoldIdFor(owner, input.decisionId);
    const refs = this.refs(owner, holdId, input.operationId);
    // Reads (all before any write).
    const byOperation = await tx.get(refs.byOperation);
    const hold = await tx.get(refs.hold);
    const balanceSnap = await tx.get(refs.balance);
    const lotsSnap = await tx.get(refs.lots);
    if (byOperation.exists || hold.exists) throw spendCorrupt();
    const balance = readReadingEntitlementBalance(balanceSnap.data());
    if (balance[FEATURE] < 1) return null;
    const assigned = takeLot(readLots(lotsSnap.data()), FEATURE);
    return issueAdapterHold(holdId, () => {
      tx.set(refs.balance, addReadingEntitlementBalance(balance, FEATURE, -1));
      tx.set(refs.lots, { items: assigned.lots });
      tx.set(refs.hold, {
        ownerUserId: owner,
        feature: FEATURE,
        sourceRequestId: `spend-decision:${input.decisionId}`,
        operationId: input.operationId,
        atMs: input.nowMs,
        state: 'held',
        purchaseId: assigned.purchaseId,
        spendDecisionId: input.decisionId,
      });
      tx.set(refs.byOperation, { holdId, ownerUserId: owner });
    }, this);
  }

  async prepareSettle(tx: FirestoreTransactionLike, input: ProtectedSettleInput): Promise<ProtectedSettle> {
    if (!this.supports(input.readingKind)) throw spendCorrupt();
    if (input.action !== 'commit' && input.action !== 'release') throw spendCorrupt();
    const owner = input.identityKey;
    const holdId = readingCommerceHoldIdFor(owner, input.decisionId);
    if (input.holdRef !== holdId) throw spendCorrupt();
    const refs = this.refs(owner, holdId, input.operationId);
    // Reads (all before any write).
    const holdSnap = await tx.get(refs.hold);
    const pointerSnap = await tx.get(refs.byOperation);
    const lotsSnap = await tx.get(refs.lots);
    const balanceSnap = await tx.get(refs.balance);
    const hold = holdSnap.data();
    const pointer = pointerSnap.data();
    if (!holdSnap.exists || !hold || !pointerSnap.exists || !pointer) throw spendCorrupt();
    if (hold.ownerUserId !== owner || hold.feature !== FEATURE || hold.operationId !== input.operationId
      || hold.spendDecisionId !== input.decisionId || hold.state !== 'held') {
      throw spendCorrupt();
    }
    if (pointer.holdId !== holdId || pointer.ownerUserId !== owner) throw spendCorrupt();

    if (input.action === 'commit') {
      return issueAdapterSettle(() => {
        tx.set(this.eventRef(`completed:${input.operationId}`), event('reading_completed', null, input.nowMs));
      }, this);
    }
    const lots = readLots(lotsSnap.data());
    const purchaseId = typeof hold.purchaseId === 'string' ? hold.purchaseId : '';
    const returned = purchaseId ? giveLot(lots, purchaseId) : { lots, refunded: false };
    if (returned.refunded) {
      return issueAdapterSettle(() => {
        tx.set(refs.hold, { ...hold, state: 'forfeited' });
      }, this);
    }
    const balance = readReadingEntitlementBalance(balanceSnap.data());
    return issueAdapterSettle(() => {
      tx.set(refs.lots, { items: returned.lots });
      tx.set(refs.balance, addReadingEntitlementBalance(balance, FEATURE, 1));
      tx.set(refs.hold, { ...hold, state: 'restored' });
      tx.set(this.eventRef(`restored:${holdId}:${input.decisionId}`), event('entitlement_restored', FEATURE, input.nowMs));
    }, this);
  }

  async getHolding(identityKey: string, readingKind: string): Promise<number> {
    if (!this.supports(readingKind)) return 0;
    const snap = await this.store.collection(C.balances).doc(readingDocId(identityKey)).get();
    return readReadingEntitlementBalance(snap.data())[FEATURE];
  }

  private refs(owner: string, holdId: string, operationId: string): {
    balance: FirestoreDocRefLike;
    lots: FirestoreDocRefLike;
    hold: FirestoreDocRefLike;
    byOperation: FirestoreDocRefLike;
  } {
    const rid = readingDocId(owner);
    return {
      balance: this.store.collection(C.balances).doc(rid),
      lots: this.store.collection(C.lots).doc(rid),
      hold: this.store.collection(C.holds).doc(holdId),
      byOperation: this.store.collection(C.byOperation).doc(operationId),
    };
  }

  private eventRef(key: string): FirestoreDocRefLike {
    return this.store.collection(C.events).doc(readingDocId(key));
  }
}

// D-211: the ONE real class allowed for `reading_commerce` (fortune-pack
// precedent, module top level, once). Registration opens no route: the
// production wiring stays behind the default-off flag of the reading layer.
registerAdapterClass('reading_commerce', ReadingCommerceAdapter);

/** Same event shape as the ledger's private `writeEvent`. */
function event(name: string, feature: typeof FEATURE | null, atMs: number): Record<string, unknown> {
  return {
    name,
    feature,
    productId: null,
    proposedTryMinor: null,
    storeCutKnown: false,
    storeCutMicros: null,
    aiCostMicros: null,
    atMs,
  };
}
