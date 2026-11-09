/**
 * Removes one account's fortune-credit records during account deletion.
 * The store purchase document stays as an ownerless tombstone so the same
 * receipt cannot mint a second pack. Audit events keep the action and lose
 * the identity. Safe to run again after a partial sweep.
 */
import { createHash } from 'node:crypto';

const PERSONAL = [
  'readingCreditPools',
  'readingCredits',
  'readingCreditBinds',
  'readingCreditGrants',
  'readingCreditByOperation',
  'readingCreditOwnerIndexes',
  'readingCreditAccountTags',
  'readingCreditRecoveries',
] as const;

type SweepDoc = {
  ref: unknown;
  data(): Record<string, unknown> | undefined;
};

type SweepStore = {
  collection(name: string): {
    where(field: string, op: string, value: unknown): {
      get(): Promise<{ docs: SweepDoc[] }>;
    };
  };
  batch(): {
    delete(ref: unknown): void;
    commit(): Promise<void>;
  };
  runTransaction<T>(fn: (tx: {
    set(ref: unknown, data: Record<string, unknown>): unknown;
  }) => Promise<T>): Promise<T>;
};

export async function sweepFortuneAccountRecords(
  firestore: SweepStore,
  identityKey: string,
  atMs: number,
): Promise<number> {
  await scrubOwnerNotices(firestore, identityKey);
  await tombstonePurchases(firestore, identityKey, atMs);
  let deleted = 0;
  for (const collection of PERSONAL) {
    deleted += await deleteOwned(firestore, collection, identityKey);
  }
  await anonymizeEvents(firestore, identityKey);
  return deleted;
}

async function deleteOwned(firestore: SweepStore, collection: string, identityKey: string): Promise<number> {
  const snapshot = await firestore.collection(collection).where('ownerUserId', '==', identityKey).get();
  for (let offset = 0; offset < snapshot.docs.length; offset += 400) {
    const batch = firestore.batch();
    for (const doc of snapshot.docs.slice(offset, offset + 400)) batch.delete(doc.ref);
    if (snapshot.docs.slice(offset, offset + 400).length > 0) await batch.commit();
  }
  return snapshot.docs.length;
}

async function anonymizeEvents(firestore: SweepStore, identityKey: string): Promise<void> {
  const snapshot = await firestore.collection('readingCreditEvents').where('ownerUserId', '==', identityKey).get();
  const ownerHash = createHash('sha256').update(identityKey).digest('hex');
  for (const doc of snapshot.docs) {
    const data = doc.data() ?? {};
    await firestore.runTransaction(async (tx) => {
      tx.set(doc.ref, {
        schemaVersion: 1,
        ownerHash,
        creditId: typeof data.creditId === 'string' ? data.creditId : null,
        action: typeof data.action === 'string' ? data.action : 'unknown',
        operationId: typeof data.operationId === 'string' ? data.operationId : null,
        atMs: typeof data.atMs === 'number' ? data.atMs : null,
        personalDataRemoved: true,
      });
    });
  }
}

async function scrubOwnerNotices(firestore: SweepStore, identityKey: string): Promise<void> {
  const indexes = await firestore.collection('readingCreditOwnerIndexes').where('ownerUserId', '==', identityKey).get();
  const storeKeys = new Set<string>();
  for (const doc of indexes.docs) {
    const listed = doc.data()?.storeKeys;
    if (!Array.isArray(listed)) continue;
    for (const key of listed) if (typeof key === 'string' && key) storeKeys.add(key);
  }
  for (const storeKey of storeKeys) {
    const notices = await firestore.collection('readingCreditNotices').where('storeKey', '==', storeKey).get();
    for (const doc of notices.docs) {
      const data = doc.data() ?? {};
      if (data.storeKey !== storeKey) continue;
      await firestore.runTransaction(async (tx) => {
        tx.set(doc.ref, {
          schemaVersion: 1,
          notificationId: typeof data.notificationId === 'string' ? data.notificationId : null,
          status: data.status === 'pending' ? 'pending' : 'applied',
          platform: data.platform === 'ios' ? 'ios' : 'android',
          productId: typeof data.productId === 'string' ? data.productId : '',
          intent: typeof data.intent === 'string' ? data.intent : 'revoke',
          personalDataRemoved: true,
        });
      });
    }
  }
}

async function tombstonePurchases(firestore: SweepStore, identityKey: string, atMs: number): Promise<void> {
  const snapshot = await firestore.collection('readingCreditPurchases').where('ownerUserId', '==', identityKey).get();
  const ownerHash = createHash('sha256').update(identityKey).digest('hex');
  for (const doc of snapshot.docs) {
    const data = doc.data() ?? {};
    if (data.ownerUserId !== identityKey) continue;
    const platform = data.platform === 'ios' ? 'ios' : 'android';
    await firestore.runTransaction(async (tx) => {
      tx.set(doc.ref, {
        schemaVersion: 1,
        revokedBeforeGrant: true,
        platform,
        productId: typeof data.productId === 'string' ? data.productId : '',
        creditIds: [],
        ownerHash,
        purgedAtMs: atMs,
        updatedAtMs: atMs,
      });
    });
  }
}
