/**
 * Server record of third-party AI consent. A request header is not this record.
 */
export const AI_CONSENT_TEXT_VERSION = '2026-11-26';

export type AiConsentRecord = {
  ownerUid: string;
  allowed: boolean;
  textVersion: string;
  updatedAtMs: number;
};

export interface AiConsentRecords {
  get(ownerUid: string): Promise<AiConsentRecord | null>;
  save(record: AiConsentRecord): Promise<void>;
}

export function consentAllowsTransfer(record: AiConsentRecord | null, ownerUid: string): boolean {
  if (!record || record.ownerUid !== ownerUid) return false;
  if (record.textVersion !== AI_CONSENT_TEXT_VERSION) return false;
  return record.allowed === true;
}

import type { FirestoreLike } from '../billing/entitlement-repository.js';
import { assertNoDeletionBarrier } from '../account/deletion-barrier.js';

export function createAiConsentRecords(firestore: FirestoreLike | null): AiConsentRecords {
  if (!firestore) return new MemoryAiConsentRecords();
  const docs = firestore.collection('aiConsentRecords');
  return {
    async get(ownerUid) {
      const snap = await docs.doc(ownerUid).get();
      if (!snap.exists) return null;
      return snap.data() as AiConsentRecord;
    },
    async save(record) {
      const ref = docs.doc(record.ownerUid);
      await firestore.runTransaction(async (tx) => {
        // E-06 — a deleted account never gets a consent row back.
        await assertNoDeletionBarrier(tx, firestore, record.ownerUid);
        tx.set(ref, record);
      });
    },
  };
}

export class MemoryAiConsentRecords implements AiConsentRecords {
  private readonly rows = new Map<string, AiConsentRecord>();

  async get(ownerUid: string): Promise<AiConsentRecord | null> {
    return this.rows.get(ownerUid) ?? null;
  }

  async save(record: AiConsentRecord): Promise<void> {
    if (record.ownerUid.trim().length === 0) return;
    this.rows.set(record.ownerUid, record);
  }
}
