/**
 * Closes leftover fortune-notice store keys after an older deletion removed
 * the owner index. Candidates are supplied by the caller. A notice is
 * anonymized only when its purchase document is already a deletion tombstone.
 * A purchase that still has an owner is left untouched. Nothing here lists a
 * collection or talks to production.
 */
import { createHash } from 'node:crypto';

type NoticeDoc = {
  ref: unknown;
  data(): Record<string, unknown> | undefined;
};

type ReconcileStore = {
  collection(name: string): {
    doc(id: string): { get(): Promise<{ exists: boolean; data(): Record<string, unknown> | undefined }> };
    where(field: string, op: string, value: unknown): { get(): Promise<{ docs: NoticeDoc[] }> };
  };
  runTransaction<T>(fn: (tx: { set(ref: unknown, data: Record<string, unknown>): unknown }) => Promise<T>): Promise<T>;
};

export type NoticeReconcileResult = {
  redacted: number;
  alreadyClean: number;
  skippedOwned: number;
  skippedNoEvidence: number;
};

export async function reconcileDeletedAccountNotices(
  firestore: ReconcileStore,
  storeKeys: readonly string[],
  atMs: number,
): Promise<NoticeReconcileResult> {
  const result: NoticeReconcileResult = { redacted: 0, alreadyClean: 0, skippedOwned: 0, skippedNoEvidence: 0 };
  const seen = new Set<string>();
  for (const raw of storeKeys) {
    const storeKey = raw.trim();
    if (!storeKey || seen.has(storeKey)) continue;
    seen.add(storeKey);
    const purchase = await firestore.collection('readingCreditPurchases').doc(purchaseDocId(storeKey)).get();
    const purchaseData = purchase.exists ? purchase.data() : undefined;
    if (hasOwner(purchaseData)) {
      result.skippedOwned += 1;
      continue;
    }
    if (!isDeletionTombstone(purchaseData)) {
      result.skippedNoEvidence += 1;
      continue;
    }
    const auditRef = firestore.collection('readingCreditNoticeReconciliations').doc(auditDocId(storeKey));
    const prior = await auditRef.get();
    const notices = await firestore.collection('readingCreditNotices').where('storeKey', '==', storeKey).get();
    const pending = notices.docs.filter((doc) => doc.data()?.storeKey === storeKey);
    if (pending.length === 0 || prior.data()?.outcome === 'redacted' || prior.data()?.outcome === 'already_clean') {
      if (prior.data()?.outcome !== 'already_clean' && prior.data()?.outcome !== 'redacted') {
        await firestore.runTransaction(async (tx) => { tx.set(auditRef, auditRecord(storeKey, 'already_clean', 0, atMs)); });
      }
      result.alreadyClean += 1;
      continue;
    }
    for (const doc of pending) {
      const data = doc.data() ?? {};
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
    await firestore.runTransaction(async (tx) => { tx.set(auditRef, auditRecord(storeKey, 'redacted', pending.length, atMs)); });
    result.redacted += pending.length;
  }
  return result;
}

function hasOwner(data: Record<string, unknown> | undefined): boolean {
  return typeof data?.ownerUserId === 'string' && data.ownerUserId.length > 0;
}

function isDeletionTombstone(data: Record<string, unknown> | undefined): boolean {
  return data?.revokedBeforeGrant === true && typeof data.ownerHash === 'string' && data.ownerHash.length > 0 && !hasOwner(data);
}

function purchaseDocId(storeKey: string): string {
  return createHash('sha256').update(`purchase\0${storeKey}`).digest('hex');
}

function auditDocId(storeKey: string): string {
  return createHash('sha256').update(`notice-reconcile\0${storeKey}`).digest('hex');
}

function auditRecord(storeKey: string, outcome: 'redacted' | 'already_clean', noticeCount: number, atMs: number) {
  return {
    schemaVersion: 1,
    storeKeyHash: createHash('sha256').update(storeKey).digest('hex'),
    outcome,
    noticeCount,
    evidence: 'deletion_tombstone',
    atMs,
  };
}
