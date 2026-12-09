/**
 * v12 — account deletion for the commerce / access records the original sweep
 * never reached: fortune-pack credits, the older reading-entitlement ledger,
 * Tarot Gem holds, Deep Tarot passes, reviewer access and small per-owner
 * counters.
 *
 * Owner safety: every record is reached either by a document id DERIVED from
 * the identity or by an exact owner-field query, and every write re-reads the
 * record inside its transaction and re-checks the owner. Another account's
 * records are never touched.
 *
 * Retention: store-transaction records are NOT deleted. They lose the owner
 * link and keep only what blocks a second grant of the same store transaction
 * and supports refund / fraud handling (platform, product, store transaction
 * id). Records without any owner link (store notifications, global counters)
 * are outside this sweep.
 *
 * Every step is idempotent; any failure propagates so the deletion receipt is
 * never accepted while owner data remains (the caller retries from the start).
 */
import { createHash } from 'node:crypto';
import type {
  FirestoreCollectionLike,
  FirestoreDocSnapshotLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';
import { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';
import { readingDocId } from '../reading/reading-entitlement-ids.js';
import { passDocId } from '../reading/deep-tarot-passes.js';
import { reviewIdentityDocId as reviewDocId } from './review-identity-port.js'; // D-221 Z2: bound by the composition root

type QueryDoc = { ref: { path: string }; data(): Record<string, unknown> | undefined };
type QueryResult = { docs: QueryDoc[] };

/** The slice of `@google-cloud/firestore` this sweep uses (real client fits). */
type SweepCollection = FirestoreCollectionLike & {
  where(field: string, op: '==', value: unknown): { get(): Promise<QueryResult> };
};
export type CommerceSweepStore = {
  collection(name: string): SweepCollection;
  runTransaction: FirestoreLike['runTransaction'];
};

export type CommerceSweepResult = { deletedDocuments: number; anonymizedRecords: number };

/** Owner-field collections whose owner documents are deleted outright. */
export const COMMERCE_DELETE_BY_OWNER = [
  // Fortune-pack credits (leftovers the indexed purge could not reach) and
  // their per-credit history.
  { collection: 'readingCredits', field: 'ownerUserId' },
  { collection: 'readingCreditBinds', field: 'ownerUserId' },
  { collection: 'readingCreditByOperation', field: 'ownerUserId' },
  { collection: 'readingCreditEvents', field: 'ownerUserId' },
  { collection: 'readingCreditGrants', field: 'ownerUserId' },
  { collection: 'readingCreditRecoveries', field: 'ownerUserId' },
  // E-07 refund fences (no TTL; removed only with the account).
  { collection: 'readingCreditFences', field: 'ownerUserId' },
  { collection: 'readingCreditPools', field: 'ownerUserId' },
  { collection: 'readingCreditOwnerIndexes', field: 'ownerUserId' },
  { collection: 'readingCreditAccountTags', field: 'ownerUserId' },
  // Older reading-entitlement ledger: holds and operation pointers.
  { collection: 'readingEntitlementHolds', field: 'ownerUserId' },
  { collection: 'readingEntitlementByOperation', field: 'ownerUserId' },
  // Tarot Gem holds keep the delivered reading body.
  { collection: 'tarotHolds', field: 'ownerUserId' },
  // One free Tarot-context Luna message per identity.
  { collection: 'lunaFreeText', field: 'identity' },
  // Reviewer access grant (review access is off in production).
  { collection: 'reviewEntitlements', field: 'identityKey' },
] as const;

/** Per-owner documents whose id is derived from the identity (no owner field). */
export function derivedOwnerDocs(identityKey: string): Array<{ collection: string; id: string }> {
  const sha = (v: string) => createHash('sha256').update(v).digest('hex');
  const rid = readingDocId(identityKey);
  return [
    { collection: 'readingEntitlementBalances', id: rid },
    { collection: 'readingEntitlementTrials', id: rid },
    { collection: 'readingEntitlementOpen', id: rid },
    { collection: 'readingEntitlementLots', id: rid },
    { collection: 'readingAdmission', id: sha(`reading_admission\0${identityKey}`) },
    { collection: 'tarotHoldIndex', id: sha(`${identityKey}\0index`) },
    { collection: 'deepTarotPasses', id: passDocId(identityKey) },
    { collection: 'reviewAccessAttempts', id: reviewDocId(identityKey) },
  ];
}

export async function sweepOwnerCommerceRecords(
  store: CommerceSweepStore,
  identityKey: string,
  nowMs: () => number = Date.now,
): Promise<CommerceSweepResult> {
  const owner = identityKey.trim();
  if (!owner) throw new Error('commerce_sweep_owner_required');
  let deletedDocuments = 0;
  let anonymizedRecords = 0;

  // 1. Fortune packs: the ledger's own indexed purge (credits, binds, op
  //    pointers, pool, index, Apple account tag; purchases → tombstones).
  //    Plain reads first: an account without fortune history opens no
  //    transaction at all.
  const fortuneRoots = [
    store.collection('readingCreditOwnerIndexes').doc(digest(`fortune-owner\0${owner}`)),
    store.collection('readingCreditPools').doc(digest(`pool\0${owner}`)),
    store.collection('readingCreditAccountTags').doc(digest(`apple-account\0${owner}`)),
  ];
  let hasFortune = false;
  for (const ref of fortuneRoots) if ((await ref.get()).exists) hasFortune = true;
  if (hasFortune) {
    const ledger = new FirestoreReadingCreditLedger(store, { now: () => new Date(nowMs()) });
    const purged = await ledger.purgeOwnerFortuneRecords(owner);
    deletedDocuments += purged.credits;
    anonymizedRecords += purged.purchases;
  }

  // 2. Owner-field collections (also catches anything the index missed).
  for (const { collection, field } of COMMERCE_DELETE_BY_OWNER) {
    deletedDocuments += await deleteWhereOwner(store, collection, field, owner);
  }

  // 3. Fortune purchases still carrying this owner (not in its index) become
  //    the same ownerless tombstone the purge writes.
  for (const doc of (await store.collection('readingCreditPurchases').where('ownerUserId', '==', owner).get()).docs) {
    anonymizedRecords += await store.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref as never);
      const data = snap.data();
      if (!snap.exists || data?.ownerUserId !== owner) return 0;
      tx.set(doc.ref as never, {
        schemaVersion: 1,
        revokedBeforeGrant: true,
        platform: data.platform === 'ios' ? 'ios' : 'android',
        productId: typeof data.productId === 'string' ? data.productId : null,
        creditIds: [],
        purgedAtMs: nowMs(),
        updatedAtMs: nowMs(),
      });
      return 1;
    });
  }

  // 4. Older reading-entitlement purchases: drop the owner, keep the store
  //    transaction id and product (refund / replay integrity). A later replay
  //    of the same purchase is rejected as owned by another account.
  for (const doc of (await store.collection('readingEntitlementPurchases').where('ownerUserId', '==', owner).get()).docs) {
    anonymizedRecords += await store.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref as never);
      if (!snap.exists || snap.data()?.ownerUserId !== owner) return 0;
      tx.update(doc.ref as never, {
        ownerUserId: null,
        previousOwnerHash: digest(owner),
        ownerRemovedAtMs: nowMs(),
      });
      return 1;
    });
  }

  // 4b. D-210 — manual-review records of reading purchases: the same
  //     retention as the purchases above (drop the owner, keep token hash,
  //     product and store order id). Retention period is a PO / legal decision.
  for (const doc of (await store.collection('readingEntitlementPurchaseReviews').where('ownerUserId', '==', owner).get()).docs) {
    anonymizedRecords += await store.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref as never);
      if (!snap.exists || snap.data()?.ownerUserId !== owner) return 0;
      tx.update(doc.ref as never, {
        ownerUserId: null,
        previousOwnerHash: digest(owner),
        ownerRemovedAtMs: nowMs(),
      });
      return 1;
    });
  }

  // 5. Derived-id documents.
  for (const { collection, id } of derivedOwnerDocs(owner)) {
    const ref = store.collection(collection).doc(id);
    if (!(await ref.get()).exists) continue;
    deletedDocuments += await store.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return 0;
      tx.delete(ref);
      return 1;
    });
  }

  // 6. Deep Tarot pass history of this identity's pass document.
  deletedDocuments += await deleteWhereOwner(store, 'deepTarotPassEvents', 'ledgerDocId', passDocId(owner));

  // 7. Reviewer audit rows of this identity (pseudonymous id).
  deletedDocuments += await deleteWhereOwner(store, 'reviewAccessAudit', 'identityDocId', reviewDocId(owner));

  // 8. Reviewer code claims stay spent but lose the identity: the code can
  //    still never be claimed by anyone else.
  for (const doc of (await store.collection('reviewAccessCodeClaims').where('identityKey', '==', owner).get()).docs) {
    anonymizedRecords += await store.runTransaction(async (tx) => {
      const snap = await tx.get(doc.ref as never);
      if (!snap.exists || snap.data()?.identityKey !== owner) return 0;
      tx.update(doc.ref as never, { identityKey: `deleted:${digest(owner)}`, ownerRemovedAtMs: nowMs() });
      return 1;
    });
  }

  return { deletedDocuments, anonymizedRecords };
}

async function deleteWhereOwner(
  store: CommerceSweepStore,
  collection: string,
  field: string,
  value: string,
): Promise<number> {
  const docs = (await store.collection(collection).where(field, '==', value).get()).docs;
  let deleted = 0;
  for (let offset = 0; offset < docs.length; offset += 400) {
    deleted += await store.runTransaction(async (tx: FirestoreTransactionLike) => {
      // Firestore: every read before the first write.
      const chunk = docs.slice(offset, offset + 400);
      const snaps: FirestoreDocSnapshotLike[] = [];
      for (const doc of chunk) snaps.push(await tx.get(doc.ref as never));
      let n = 0;
      chunk.forEach((doc, i) => {
        const snap = snaps[i];
        if (!snap.exists || snap.data()?.[field] !== value) return; // owner re-check
        tx.delete(doc.ref as never);
        n += 1;
      });
      return n;
    });
  }
  return deleted;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
