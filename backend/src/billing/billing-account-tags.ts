/**
 * Maps a Play account tag to the Firebase user who asked for it.
 * The tag is SHA-256 of the auth subject and cannot be reversed alone.
 */
import type { FirestoreLike } from './entitlement-repository.js';
import { androidAccountTag } from './fortune-account-tag.js';
import { assertNoDeletionBarrier } from '../account/deletion-barrier.js';

export type BillingAccountTagRow = {
  tag: string;
  subject: string;
  identityKey: string;
  atMs: number;
};

export interface BillingAccountTagStore {
  remember(row: BillingAccountTagRow): Promise<void>;
  lookup(tag: string): Promise<BillingAccountTagRow | null>;
}

export class MemoryBillingAccountTagStore implements BillingAccountTagStore {
  private readonly rows = new Map<string, BillingAccountTagRow>();

  async remember(row: BillingAccountTagRow): Promise<void> {
    if (!trusted(row)) return;
    this.rows.set(row.tag, row);
  }

  async lookup(tag: string): Promise<BillingAccountTagRow | null> {
    const row = this.rows.get(tag.trim().toLowerCase()) ?? null;
    return row && trusted(row) ? row : null;
  }
}

type TagDocument = {
  get(id: string): Promise<BillingAccountTagRow | null>;
  set(id: string, row: BillingAccountTagRow): Promise<void>;
};

export class FirestoreBillingAccountTagStore implements BillingAccountTagStore {
  constructor(private readonly docs: TagDocument) {}

  async remember(row: BillingAccountTagRow): Promise<void> {
    if (!trusted(row)) return;
    await this.docs.set(row.tag, row);
  }

  async lookup(tag: string): Promise<BillingAccountTagRow | null> {
    const row = await this.docs.get(tag.trim().toLowerCase());
    return row && trusted(row) ? row : null;
  }
}

export function createBillingAccountTagStore(firestore: FirestoreLike | null): BillingAccountTagStore {
  if (!firestore) return new MemoryBillingAccountTagStore();
  const docs = firestore.collection('billingAccountTags');
  return new FirestoreBillingAccountTagStore({
    async get(id) {
      const snap = await docs.doc(id).get();
      if (!snap.exists) return null;
      return snap.data() as BillingAccountTagRow;
    },
    async set(id, row) {
      const ref = docs.doc(id);
      await firestore.runTransaction(async (tx) => {
        // E-06 — a deleted account never gets its account tag back.
        await assertNoDeletionBarrier(tx, firestore, row.identityKey);
        tx.set(ref, row);
      });
    },
  });
}

function trusted(row: BillingAccountTagRow): boolean {
  return androidAccountTag(row.subject) === row.tag && row.identityKey.trim().length > 0;
}
