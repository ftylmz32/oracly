import { createHash } from 'node:crypto';
import { FieldValue, Timestamp, type Firestore } from '@google-cloud/firestore';
import type { Storage } from '@google-cloud/storage';
import type { AppConfig } from '../config.js';
import { durableFirestoreFor } from '../firestore-client-factory.js';
import { stagingStorageFor } from '../cloud-target-clients.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from './deletion-barrier.js';
import { isOwnedSpeechObject, speechOwnerPrefix } from '../reading/speech-retention.js';
import { sweepOwnerCommerceRecords, type CommerceSweepStore } from './owner-commerce-sweep.js';
import { sweepOwnerEnergyRecords } from '../energy/energy-owner-sweep.js';
import { sweepOwnerSpendRecords } from '../energy/orchestrator/spend-owner-sweep.js';
import { sweepOwnerEnergyAdRecords } from '../energy/ssv/energy-ad-sweep.js';
import { ACCOUNT_DELETION_CODES, deletionCodeTombstone } from './deletion-code.js';
import {
  APPLE_DENIED_REQUESTERS_FIELD,
  APPLE_REVIEW_ADMITTED_FIELD,
  APPLE_SUBSCRIPTION_OWNERS_COLLECTION,
  PREMIUM_ACK_OUTBOX_COLLECTION,
  VERIFIED_SUB_IDENTITY,
} from '../billing/entitlement-repository.js';

export type DeletionReceipt = {
  receiptId: string;
  status: 'accepted';
  completedAt: string;
  deletedDocuments: number;
  deletedObjects: number;
  anonymizedPurchaseBindings: number;
  /** v12 — store-transaction / reviewer-claim records that lost their owner link. */
  anonymizedCommerceRecords?: number;
};

export interface AccountDeletionRepository {
  deleteForIdentity(identityKey: string): Promise<DeletionReceipt>;
}

/** What one owner-data sweep removed. */
export type DeletionSweep = {
  deletedDocuments: number;
  deletedObjects: number;
  anonymizedPurchaseBindings: number;
  anonymizedCommerceRecords?: number;
};

export type ReconcileResult =
  | ({ status: 'reconciled' } & DeletionSweep)
  | { status: 'skipped'; reason: 'no_receipt' | 'not_accepted' };

export const DELETE_COLLECTIONS = [
  'userProfiles', 'orMemory', 'lunaMemory', 'personalization',
  'readingOperations', 'readingOperationKeys', 'readingOperationResults', 'readingOperationActive',
  'gemBalances', 'gemTransactions', 'gemTransactionKeys',
  'readingOperationStagedImages', 'readingOperationInputs', 'readingNotificationTokens',
  'readingNotificationTokenOwners',
  'readingProviderStages',
  'aiContentReports',
  // SMD1 — Soulmate portrait metadata; the GCS object itself is deleted
  // below (mirrors the staged-image GCS cleanup right above it).
  'readingSoulmatePortraits',
  // Legacy Coffee / Palm direct-AI one-reading pins (request key + phases;
  // no reading content). Written only behind the deletion barrier check.
  'readingLegacyDirectAi',
] as const;

/** Free-quota records owned by an `identity` field: the attempts keep the
 * delivered response `body`; the day counters keep the charge rows. Their
 * writers check the deletion barrier, so nothing reappears after the sweep. */
export const IDENTITY_COLLECTIONS = [
  'ritualDailyQuota', 'ritualDailyQuotaAttempts',
  'freeTextQuota', 'freeTextQuotaAttempts',
] as const;

/** Aşama 4C — OR/Luna reply audio records, owned by an `identity` field:
 * `speechGrants` keep the reply text; `speechPreviewDay` the daily preview
 * cap. Their writers check the deletion barrier (`luna-speech-gate.ts`,
 * `luna-speech-settle.ts`). The clips live under `speech-clips/<owner>/`. */
export const SPEECH_COLLECTIONS = ['speechGrants', 'speechPreviewDay'] as const;

/** Q-27 / E-06 — owner links added after the v12 sweep, reached by an exact
 * owner-field query: the third-party AI consent record (document id = the
 * identity key, field `ownerUid`) and the Play account tag (field
 * `identityKey`; the row also holds the raw auth subject). Neither is a
 * store-transaction record, so the retention rule in `owner-commerce-sweep.ts`
 * does not apply; another account's rows never match the query. */
export const OWNER_LINK_COLLECTIONS = [
  { collection: 'aiConsentRecords', field: 'ownerUid' },
  { collection: 'billingAccountTags', field: 'identityKey' },
] as const;

/** Production deletion is retry-safe: every delete is idempotent and the receipt
 * becomes `accepted` only after content cleanup and purchase-binding
 * anonymization finish. WAVE 3.2 — the SAME receipt document is first written
 * as a `deleting` barrier (no TTL) before any destructive operation, so a
 * worker still in flight for this identity can never re-create owner-scoped
 * state during or after the sweep (see `deletion-barrier.ts`). */
export class FirestoreAccountDeletionRepository implements AccountDeletionRepository {
  constructor(
    private readonly firestore: Firestore,
    private readonly storage: Storage | null,
    private readonly bucket: string | null,
  ) {}

  async deleteForIdentity(identityKey: string): Promise<DeletionReceipt> {
    const receiptId = accountDeletionReceiptId(identityKey);
    const receiptRef = this.firestore.collection(ACCOUNT_DELETION_RECEIPTS).doc(receiptId);
    const existing = await receiptRef.get();
    if (existing.exists && existing.data()?.status === 'accepted') {
      // Aşama 4K — an `accepted` receipt does not prove the data is gone: an
      // older revision may have accepted without sweeping every collection,
      // and a late writer may have added a record afterwards. Re-run the same
      // idempotent, owner-scoped sweep (the barrier is already in place) and
      // answer with the original receipt. A failure propagates.
      await this.reconcileAccepted(receiptRef, identityKey);
      return existing.data() as DeletionReceipt;
    }
    // Barrier first: committed before the first destructive operation and
    // never removed by the sweep. A retry after a partial run finds the
    // `deleting` barrier already in place and simply resumes the sweep.
    if (!existing.exists) {
      await receiptRef.set({
        receiptId,
        status: 'deleting',
        deletionStartedAt: new Date().toISOString(),
      });
    }

    const { deletedDocuments, deletedObjects, anonymizedPurchaseBindings, anonymizedCommerceRecords } =
      await this.sweepOwnedData(identityKey);

    const receipt: DeletionReceipt = {
      receiptId,
      status: 'accepted',
      completedAt: new Date().toISOString(),
      deletedDocuments,
      deletedObjects,
      anonymizedPurchaseBindings,
      anonymizedCommerceRecords,
    };
    // v13 — the receipt turns `accepted` in the SAME batch that turns every
    // deletion code of this account into an owner-less `completed`
    // tombstone: a code can never say "completed" while the receipt is
    // still `deleting`, and an accepted receipt never leaves a code holding
    // the owner or the Firebase UID.
    const codes = await this.firestore.collection(ACCOUNT_DELETION_CODES)
      .where('ownerUserId', '==', identityKey).get();
    const accepted = {
      ...receipt,
      expiresAt: Timestamp.fromMillis(Date.parse(receipt.completedAt) + 30 * 86_400_000),
    };
    if (codes.empty) {
      await receiptRef.set(accepted); // unchanged v12 write
      return receipt;
    }
    const finalize = this.firestore.batch();
    finalize.set(receiptRef, accepted);
    for (const code of codes.docs) {
      finalize.set(code.ref, deletionCodeTombstone(identityKey, Date.parse(receipt.completedAt)));
    }
    await finalize.commit();
    return receipt;
  }

  /** Aşama 4K — for the one-off reconciliation tool: re-sweeps the data of
   * an identity whose deletion was already ACCEPTED (exact match: the receipt
   * id is derived from the identity key). Never creates a receipt, never
   * touches an identity without an accepted one. */
  async reconcileDeletedIdentity(identityKey: string): Promise<ReconcileResult> {
    const receiptRef = this.firestore.collection(ACCOUNT_DELETION_RECEIPTS)
      .doc(accountDeletionReceiptId(identityKey));
    const existing = await receiptRef.get();
    if (!existing.exists) return { status: 'skipped', reason: 'no_receipt' };
    if (existing.data()?.status !== 'accepted') return { status: 'skipped', reason: 'not_accepted' };
    return { status: 'reconciled', ...(await this.reconcileAccepted(receiptRef, identityKey)) };
  }

  /** Re-sweep under an accepted receipt; records what it removed on the
   * receipt (its TTL `expiresAt` is left unchanged). */
  private async reconcileAccepted(
    receiptRef: ReturnType<ReturnType<Firestore['collection']>['doc']>,
    identityKey: string,
  ): Promise<DeletionSweep> {
    const swept = await this.sweepOwnedData(identityKey);
    // v13 — a code left holding the owner (issued by an older revision race,
    // or a web request that stopped half way) is closed the same way.
    const codes = await this.firestore.collection(ACCOUNT_DELETION_CODES)
      .where('ownerUserId', '==', identityKey).get();
    if (!codes.empty) {
      const batch = this.firestore.batch();
      for (const code of codes.docs) batch.set(code.ref, deletionCodeTombstone(identityKey, Date.now()));
      await batch.commit();
    }
    const removed = swept.deletedDocuments + swept.deletedObjects + swept.anonymizedPurchaseBindings
      + (swept.anonymizedCommerceRecords ?? 0);
    if (removed > 0) {
      const current = (await receiptRef.get()).data() ?? {};
      const prior = (key: string) => (typeof current[key] === 'number' ? (current[key] as number) : 0);
      await receiptRef.update({
        reconciledAt: new Date().toISOString(),
        reconciledDocuments: prior('reconciledDocuments') + swept.deletedDocuments,
        reconciledObjects: prior('reconciledObjects') + swept.deletedObjects,
        reconciledPurchaseBindings: prior('reconciledPurchaseBindings') + swept.anonymizedPurchaseBindings,
        reconciledCommerceRecords: prior('reconciledCommerceRecords') + (swept.anonymizedCommerceRecords ?? 0),
      });
    }
    return swept;
  }

  /** The owner-scoped, idempotent sweep (unchanged from the deletion path):
   * objects first, then documents, then purchase-binding anonymization. Any
   * failure propagates, so nothing is ever reported as cleaned when it is not. */
  private async sweepOwnedData(identityKey: string): Promise<DeletionSweep> {
    let deletedDocuments = 0;
    let deletedObjects = 0;
    const staged = await this.firestore.collection('readingOperationStagedImages')
      .where('ownerUserId', '==', identityKey).get();
    // SMD1 — durably-generated Soulmate portraits, same GCS bucket, own
    // path prefix (soulmate-portraits/) and metadata collection.
    const portraits = await this.firestore.collection('readingSoulmatePortraits')
      .where('ownerUserId', '==', identityKey).get();
    if (this.storage && this.bucket) {
      for (const doc of staged.docs) {
        const path = doc.data().objectPath;
        if (typeof path === 'string' && path.startsWith('reading-staging/')) {
          await this.storage.bucket(this.bucket).file(path).delete({ ignoreNotFound: true });
          deletedObjects++;
        }
      }
      for (const doc of portraits.docs) {
        const path = doc.data().objectPath;
        if (typeof path === 'string' && path.startsWith('soulmate-portraits/')) {
          await this.storage.bucket(this.bucket).file(path).delete({ ignoreNotFound: true });
          deletedObjects++;
        }
      }
    } else if (!staged.empty || !portraits.empty) {
      throw new Error('account_deletion_object_store_unavailable');
    }

    // Aşama 4C — every clip and probe under this owner's own prefix, including
    // orphans no record points at. Listed only AFTER the barrier committed:
    // a render finishing later sees the barrier in its finish transaction and
    // deletes its own clip. Objects go first and documents after, so a failed
    // object delete leaves the records (and the `deleting` receipt) in place
    // and the retry lists the prefix again.
    deletedObjects += await this.deleteSpeechObjects(identityKey);

    const sweeps = [
      ...DELETE_COLLECTIONS.map((collection) => ({ collection, field: 'ownerUserId' })),
      ...IDENTITY_COLLECTIONS.map((collection) => ({ collection, field: 'identity' })),
      ...SPEECH_COLLECTIONS.map((collection) => ({ collection, field: 'identity' })),
      ...OWNER_LINK_COLLECTIONS,
    ];
    for (const { collection, field } of sweeps) {
      const snapshot = await this.firestore.collection(collection)
        .where(field, '==', identityKey).get();
      for (let offset = 0; offset < snapshot.docs.length; offset += 400) {
        const batch = this.firestore.batch();
        for (const doc of snapshot.docs.slice(offset, offset + 400)) batch.delete(doc.ref);
        await batch.commit();
      }
      deletedDocuments += snapshot.docs.length;
    }

    // v12 — fortune-pack credits, older reading entitlements, Tarot holds,
    // Deep Tarot passes, reviewer access and per-owner counters.
    const commerce = await sweepOwnerCommerceRecords(
      this.firestore as unknown as CommerceSweepStore, identityKey);
    deletedDocuments += commerce.deletedDocuments;

    // D-206 — energy ledger: events / reservations / balance deleted, lots
    // become owner-less shells (replay guard only). Any failure propagates.
    const energy = await sweepOwnerEnergyRecords(
      this.firestore as unknown as CommerceSweepStore, identityKey);
    deletedDocuments += energy.deletedDocuments;

    // D-207 — spend decisions / events / recoveries and the first-free and
    // weekly free-right documents: deleted, no tombstone. Any failure propagates.
    const spend = await sweepOwnerSpendRecords(
      this.firestore as unknown as CommerceSweepStore, identityKey);
    deletedDocuments += spend.deletedDocuments;

    // D-209 — rewarded-ad energy attempts and personal day counters: deleted
    // (the global day counter holds no identity). Any failure propagates.
    const energyAd = await sweepOwnerEnergyAdRecords(
      this.firestore as unknown as CommerceSweepStore, identityKey);
    deletedDocuments += energyAd.deletedDocuments;

    const bindings = await this.firestore.collection('purchaseBindings')
      .where('identityKey', '==', identityKey).get();
    for (const binding of bindings.docs) {
      await this.firestore.runTransaction(async tx => {
        const current = await tx.get(binding.ref);
        if (!current.exists || current.data()?.identityKey !== identityKey) return;
        tx.update(binding.ref, {
          identityKey: null,
          rebindEligible: true,
          previousOwnerHash: digest(identityKey),
          ownerHistoryHashes: FieldValue.arrayUnion(digest(identityKey)),
          ownershipRemovedAt: FieldValue.serverTimestamp(),
          updatedAt: FieldValue.serverTimestamp(),
        });
      });
    }
    const appleOwnerRecords = await this.anonymizeAppleOwnerIndex(identityKey);
    // D-216 — Premium acknowledge jobs of this owner (both schemas).
    const ackJobs = await this.sweepPremiumAckJobs(identityKey);
    deletedDocuments += ackJobs.deleted;
    return {
      deletedDocuments,
      deletedObjects,
      anonymizedPurchaseBindings: bindings.size,
      anonymizedCommerceRecords: commerce.anonymizedRecords + energy.anonymizedRecords + appleOwnerRecords + ackJobs.anonymized,
    };
  }

  /** D-216 (P-5 A) — Premium acknowledge jobs (`billingAckOutbox`) of the
   * deleted account, found by an exact query on either schema (legacy
   * `identityKey`, new `ownerHash = sha256(identityKey)`), re-checked inside
   * one transaction per document:
   *  - definitive (done / closed recoverable:false) → deleted;
   *  - open (pending / closed recoverable:true / unknown) → `identityKey`
   *    removed, `ownerHash` kept / written (verified `sub:` identity only,
   *    P-6) and `ownerDeleted: true`; token, lease, attempts and budget are
   *    NOT touched, so an acknowledge of a purchase delivered before the
   *    barrier can still finish (delivery gate on the anonymized binding).
   * Never writes an entitlement, binding, profile or user document. Runs
   * after the barrier (no new job can be created). Idempotent; any failure
   * propagates and the receipt stays `deleting`. */
  private async sweepPremiumAckJobs(identityKey: string): Promise<{ deleted: number; anonymized: number }> {
    const outbox = this.firestore.collection(PREMIUM_ACK_OUTBOX_COLLECTION);
    const ownerHash = digest(identityKey);
    const writeHash = VERIFIED_SUB_IDENTITY.test(identityKey);
    const legacy = await outbox.where('identityKey', '==', identityKey).get();
    const hashed = await outbox.where('ownerHash', '==', ownerHash).get();
    const refs = new Map<string, (typeof legacy.docs)[number]['ref']>();
    for (const doc of [...legacy.docs, ...hashed.docs]) refs.set(doc.ref.path, doc.ref);
    let deleted = 0;
    let anonymized = 0;
    for (const ref of refs.values()) {
      const change = await this.firestore.runTransaction(async tx => {
        const current = await tx.get(ref);
        const data = current.exists ? current.data() : undefined;
        if (!data) return 'none' as const;
        const owned = data.identityKey === identityKey || data.ownerHash === ownerHash;
        if (!owned) return 'none' as const;
        const definitive = data.status === 'done' || (data.status === 'closed' && data.recoverable !== true);
        if (definitive) {
          tx.delete(ref);
          return 'deleted' as const;
        }
        if (!('identityKey' in data) && data.ownerDeleted === true && (!writeHash || data.ownerHash === ownerHash)) {
          return 'none' as const;
        }
        const next: Record<string, unknown> = { ...data };
        delete next.identityKey;
        if (writeHash) next.ownerHash = ownerHash;
        next.ownerDeleted = true;
        tx.set(ref, next);
        return 'anonymized' as const;
      });
      if (change === 'deleted') deleted += 1;
      else if (change === 'anonymized') anonymized += 1;
    }
    return { deleted, anonymized };
  }

  /** D-187 (D-186 P1-B) — iOS subscription ownership documents
   * (`appleSubscriptionOwners`). The document is kept (it blocks a
   * first-come transfer of the subscription), but it no longer names the
   * deleted account: the owner becomes `identityKey: null` with
   * `ownerDeleted` / `ownerDeletedAtMs`, `proof` (token / legacy kind, not an
   * identity) stays; the account's requester hash leaves every review list
   * and (D-189) every operator-denied list (`deniedRequesterHashes`); an
   * operator-admitted `reviewAdmittedHash` naming it becomes null (the admit
   * lock is kept).
   * Nothing new is written (no hash, salt, token or transaction id). Reached
   * only by exact queries, re-checked inside one transaction per document,
   * so another account's owner or requester entry is never touched. Runs
   * after the barrier: a later claim of this identity sees the barrier and
   * writes nothing. A repeat finds nothing (idempotent); any failure
   * propagates and the receipt stays `deleting`. */
  private async anonymizeAppleOwnerIndex(identityKey: string): Promise<number> {
    const owners = this.firestore.collection(APPLE_SUBSCRIPTION_OWNERS_COLLECTION);
    const requesterHash = digest(identityKey);
    const owned = await owners.where('identityKey', '==', identityKey).get();
    const requested = await owners.where('reviewRequesterHashes', 'array-contains', requesterHash).get();
    // D-189 — operator-denied requesters (flat SHA-256(identityKey) strings).
    const denied = await owners.where(APPLE_DENIED_REQUESTERS_FIELD, 'array-contains', requesterHash).get();
    // D-189 P1-ADMIT — operator-admitted requester (single SHA-256 string).
    const admitted = await owners.where(APPLE_REVIEW_ADMITTED_FIELD, '==', requesterHash).get();
    const refs = new Map<string, (typeof owned.docs)[number]['ref']>();
    for (const doc of [...owned.docs, ...requested.docs, ...denied.docs, ...admitted.docs]) refs.set(doc.ref.path, doc.ref);
    let changed = 0;
    for (const ref of refs.values()) {
      changed += await this.firestore.runTransaction(async tx => {
        const current = await tx.get(ref);
        const data = current.exists ? current.data() : undefined;
        if (!data) return 0;
        const patch: Record<string, unknown> = {};
        if (data.identityKey === identityKey) {
          patch.identityKey = null;
          patch.ownerDeleted = true;
          patch.ownerDeletedAtMs = Date.now();
        }
        const hashes = data.reviewRequesterHashes;
        if (Array.isArray(hashes) && hashes.includes(requesterHash)) {
          patch.reviewRequesterHashes = hashes.filter(value => value !== requesterHash);
        }
        const deniedHashes = data[APPLE_DENIED_REQUESTERS_FIELD];
        if (Array.isArray(deniedHashes) && deniedHashes.includes(requesterHash)) {
          patch[APPLE_DENIED_REQUESTERS_FIELD] = deniedHashes.filter(value => value !== requesterHash);
        }
        // The admit lock (reviewLockedUntilMs) is intentionally left as is.
        if (data[APPLE_REVIEW_ADMITTED_FIELD] === requesterHash) patch[APPLE_REVIEW_ADMITTED_FIELD] = null;
        if (Object.keys(patch).length === 0) return 0;
        tx.update(ref, { ...patch, updatedAt: Timestamp.now() });
        return 1;
      });
    }
    return changed;
  }

  /** Deletes `speech-clips/<owner>/` objects of exactly this identity.
   * Idempotent (missing objects are fine); any other failure propagates so
   * the receipt is never accepted. Without object storage it fails closed
   * when speech records exist, as for staged images above. */
  private async deleteSpeechObjects(identityKey: string): Promise<number> {
    if (!this.storage || !this.bucket) {
      for (const collection of SPEECH_COLLECTIONS) {
        const owned = await this.firestore.collection(collection)
          .where('identity', '==', identityKey).get();
        if (!owned.empty) throw new Error('account_deletion_object_store_unavailable');
      }
      return 0;
    }
    const prefix = speechOwnerPrefix(identityKey);
    const bucket = this.storage.bucket(this.bucket);
    const [files] = await bucket.getFiles({ prefix });
    let deleted = 0;
    for (const file of files) {
      // Defense in depth: never trust the listing beyond the exact shape.
      if (!file.name.startsWith(prefix) || !isOwnedSpeechObject(file.name, identityKey)) continue;
      await bucket.file(file.name).delete({ ignoreNotFound: true });
      deleted++;
    }
    return deleted;
  }
}

export class FailClosedAccountDeletionRepository implements AccountDeletionRepository {
  async deleteForIdentity(): Promise<DeletionReceipt> {
    throw new Error('account_deletion_storage_unavailable');
  }
}

/**
 * WP4 (D-198) — destructive path: durable storage is required (never a
 * project-only real client, W09-DESTRUCTIVE-BYPASS-DURABLE); Firestore comes
 * from the WP3 factory (gate-registered target only) and object storage from
 * the WP5 policy (registered live target, the environment's own bucket).
 * Any refusal → fail closed (the route answers 503; nothing is deleted).
 */
export function createAccountDeletionRepository(config: AppConfig): AccountDeletionRepository {
  if (!config.firebaseProjectId || !config.entitlementDurableRequired) return new FailClosedAccountDeletionRepository();
  try {
    const firestore = durableFirestoreFor(config);
    const objects = config.readingStagingBucket ? stagingStorageFor(config) : null;
    return new FirestoreAccountDeletionRepository(
      firestore,
      objects ? objects.storage : null,
      objects ? objects.bucket : null,
    );
  } catch {
    return new FailClosedAccountDeletionRepository();
  }
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
