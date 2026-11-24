/**
 * Durable personal-fortune credit ledger.
 *
 * `grant` stays unrouted and is for tests. Verified store purchases use
 * `grantPurchasedPack`, whose idempotency key is the store transaction,
 * not the caller. Pack size is a unit count, never a price.
 *
 * States: available → reserved → consumed, or reserved → held_unknown.
 * held_unknown is not spendable and does not start another provider call.
 * Refund returns the same credit to available. A consumed credit stays spent.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { assertNoDeletionBarrier } from '../account/deletion-barrier.js';
import { parseStoredRecord, toStoredDocument, type ReadingOperationRecord } from './operation-model.js';
import {
  DEFAULT_READING_ADMISSION_LIMITS,
  readingAdmissionRefs,
  releaseActiveReadingInTx,
} from './reading-admission.js';
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';
import type { ServerClock } from './clock.js';
import { toEpochMs } from './clock.js';
import type { ReadingCreditGate } from './reading-credit-gate.js';
import {
  failClosedReadingCreditGate,
  disabledReadingCreditGate,
} from './reading-credit-gate.js';
import {
  PERSONAL_FORTUNE_SCOPE,
  ReadingCreditRequiredError,
  ReadingCreditUnavailableError,
  isFortunePackSize,
  type CreditReadingType,
  type CreditState,
  type FortunePackSize,
} from './reading-credit-policy.js';

const POOLS = 'readingCreditPools';
const CREDITS = 'readingCredits';
const BINDS = 'readingCreditBinds';
const GRANTS = 'readingCreditGrants';
const BY_OP = 'readingCreditByOperation';
const EVENTS = 'readingCreditEvents';
const PURCHASES = 'readingCreditPurchases';
const NOTICES = 'readingCreditNotices';
const OWNER_INDEX = 'readingCreditOwnerIndexes';
const ACCOUNT_TAGS = 'readingCreditAccountTags';
const RECOVERIES = 'readingCreditRecoveries';

const OPERATION_ID = /^[a-f0-9]{32}$/;

type CreditDoc = {
  schemaVersion: 1;
  creditId: string;
  ownerUserId: string;
  scope: typeof PERSONAL_FORTUNE_SCOPE;
  state: CreditState;
  packSize: FortunePackSize;
  operationId: string | null;
  readingType: CreditReadingType | null;
  bindId: string | null;
  pendingRevocation: boolean;
  createdAtMs: number;
  updatedAtMs: number;
  /** Set only on store-reviewer credits; purchased credits never carry it. */
  origin?: 'review_access';
};

export type CreditView = {
  creditId: string;
  ownerUserId: string;
  state: CreditState;
  packSize: FortunePackSize;
  operationId: string | null;
  readingType: CreditReadingType | null;
};

export type FortunePurchaseView = {
  ownerUserId: string;
  platform: 'android' | 'ios';
  productId: string;
  units: FortunePackSize;
  creditIds: string[];
  storeFinish: 'pending' | 'finished';
};

export class ReadingCreditPurchaseError extends Error {
  constructor(readonly code: 'owned_by_other' | 'replay_mismatch' | 'missing' | 'revoked') {
    super(code);
    this.name = 'ReadingCreditPurchaseError';
  }
}

export function createReadingCreditGate(
  enabled: boolean,
  firestore: FirestoreLike | null,
  clock: ServerClock,
): ReadingCreditGate {
  if (!enabled) return disabledReadingCreditGate;
  if (!firestore) return failClosedReadingCreditGate;
  return new FirestoreReadingCreditLedger(firestore, clock);
}

export class FirestoreReadingCreditLedger implements ReadingCreditGate {
  readonly enabled = true;
  readonly mode = 'enforced' as const;

  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
  ) {}

  async grant(input: {
    ownerUserId: string;
    units: FortunePackSize;
    grantKey: string;
    /** Audit label of who issued the credit (store reviewer access, tests). */
    source?: 'unrouted_grant' | 'review_access';
  }): Promise<{ creditIds: string[]; created: boolean }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const grantKey = input.grantKey.trim();
    if (!grantKey || !isFortunePackSize(input.units)) {
      throw new ReadingCreditUnavailableError();
    }
    const units = input.units;
    const now = toEpochMs(this.clock.now());
    return this.firestore.runTransaction(async (tx) => {
      const grantRef = this.firestore.collection(GRANTS).doc(docId(`grant\0${ownerUserId}\0${grantKey}`));
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const grantSnap = await tx.get(grantRef);
      if (grantSnap.exists) {
        const ids = stringList(grantSnap.data()?.creditIds);
        return { creditIds: ids, created: false };
      }
      const poolSnap = await tx.get(poolRef);
      const indexRef = this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${ownerUserId}`));
      const indexSnap = await tx.get(indexRef);
      const available = stringList(poolSnap.data()?.availableIds);
      const creditIds: string[] = [];
      for (let i = 0; i < units; i += 1) {
        const creditId = randomBytes(16).toString('hex');
        creditIds.push(creditId);
        const credit: CreditDoc = {
          schemaVersion: 1,
          creditId,
          ownerUserId,
          scope: PERSONAL_FORTUNE_SCOPE,
          state: 'available',
          packSize: units,
          operationId: null,
          readingType: null,
          bindId: null,
          pendingRevocation: false,
          createdAtMs: now,
          updatedAtMs: now,
          ...(input.source === 'review_access' ? { origin: 'review_access' as const } : {}),
        };
        tx.set(this.firestore.collection(CREDITS).doc(creditId), credit);
        tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
          schemaVersion: 1,
          ownerUserId,
          creditId,
          action: 'grant',
          operationId: null,
          atMs: now,
        });
      }
      tx.set(indexRef, mergeOwnerIndex(indexSnap.data(), ownerUserId, [], creditIds, now));
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: [...available, ...creditIds],
        updatedAtMs: now,
      });
      tx.set(grantRef, {
        schemaVersion: 1,
        ownerUserId,
        units,
        packSize: units,
        creditIds,
        source: input.source ?? 'unrouted_grant',
        createdAtMs: now,
      });
      return { creditIds, created: true };
    });
  }

  async reserveForCreate(input: {
    ownerUserId: string;
    readingType: CreditReadingType;
    idempotencyKey: string;
    proposedOperationId: string;
  }): Promise<{ operationId: string; creditId: string; replayed: boolean }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    if (!OPERATION_ID.test(input.proposedOperationId) || !input.idempotencyKey) {
      throw new ReadingCreditUnavailableError();
    }
    const now = toEpochMs(this.clock.now());
    const bindId = docId(`bind\0${input.idempotencyKey}`);
    return this.firestore.runTransaction(async (tx) => {
      const bindRef = this.firestore.collection(BINDS).doc(bindId);
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const bindSnap = await tx.get(bindRef);
      if (bindSnap.exists) {
        const bound = bindSnap.data() ?? {};
        const creditId = asString(bound.creditId);
        const operationId = asString(bound.operationId);
        if (bound.ownerUserId !== ownerUserId || !creditId || !operationId) {
          throw new ReadingCreditUnavailableError();
        }
        const credit = parseCredit((await tx.get(this.firestore.collection(CREDITS).doc(creditId))).data());
        if (!credit || credit.ownerUserId !== ownerUserId || credit.state === 'available') {
          throw new ReadingCreditUnavailableError();
        }
        return { operationId, creditId, replayed: true };
      }
      const poolSnap = await tx.get(poolRef);
      const available = stringList(poolSnap.data()?.availableIds);
      const creditId = available.pop();
      if (!creditId) throw new ReadingCreditRequiredError();
      const creditRef = this.firestore.collection(CREDITS).doc(creditId);
      const credit = parseCredit((await tx.get(creditRef)).data());
      if (!credit || credit.ownerUserId !== ownerUserId || credit.state !== 'available') {
        throw new ReadingCreditUnavailableError();
      }
      const operationId = input.proposedOperationId;
      const next: CreditDoc = {
        ...credit,
        state: 'reserved',
        operationId,
        readingType: input.readingType,
        bindId,
        updatedAtMs: now,
      };
      tx.set(creditRef, next);
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: available,
        updatedAtMs: now,
      });
      tx.set(bindRef, {
        schemaVersion: 1,
        ownerUserId,
        creditId,
        operationId,
        readingType: input.readingType,
        createdAtMs: now,
      });
      tx.set(this.firestore.collection(BY_OP).doc(operationId), {
        schemaVersion: 1,
        ownerUserId,
        creditId,
        operationId,
        bindId,
      });
      this.audit(tx, { ownerUserId, creditId, action: 'reserve', operationId, atMs: now });
      return { operationId, creditId, replayed: false };
    });
  }

  async releaseReservation(input: {
    ownerUserId: string;
    operationId: string;
    idempotencyKey: string;
  }): Promise<void> {
    await this.returnReserved(input.ownerUserId, input.operationId, 'abandon');
  }

  async authorizeProviderCall(input: {
    ownerUserId: string;
    operationId: string;
    readingType: CreditReadingType;
  }): Promise<{ ok: true; creditId: string } | { ok: false; reason: string }> {
    const snap = await this.firestore.collection(BY_OP).doc(input.operationId).get();
    if (!snap.exists) return { ok: false, reason: 'missing' };
    const creditId = asString(snap.data()?.creditId);
    if (!creditId || snap.data()?.ownerUserId !== input.ownerUserId) {
      return { ok: false, reason: 'foreign' };
    }
    const creditSnap = await this.firestore.collection(CREDITS).doc(creditId).get();
    const credit = parseCredit(creditSnap.data());
    if (!credit || credit.ownerUserId !== input.ownerUserId) {
      return { ok: false, reason: 'foreign' };
    }
    if (credit.state === 'reserved' && credit.operationId === input.operationId && credit.readingType === input.readingType) {
      return { ok: true, creditId };
    }
    return { ok: false, reason: credit.state };
  }

  /** One transaction commits the reading outcome and the existing bound credit.
   * No client field or product price can select a paid operation. */
  async settleOperation(
    input: { ownerUserId: string; operationId: string },
    apply: (current: ReadingOperationRecord) => ReadingOperationRecord,
    disposition: 'consume' | 'refund' | 'hold',
  ): Promise<ReadingOperationRecord | null> {
    const now = toEpochMs(this.clock.now());
    return this.firestore.runTransaction(async (tx) => {
      await assertNoDeletionBarrier(tx, this.firestore, input.ownerUserId);
      const opRef = this.firestore.collection('readingOperations').doc(input.operationId);
      const opSnap = await tx.get(opRef);
      const current = parseStoredRecord(opSnap.data());
      if (!current || current.ownerUserId !== input.ownerUserId) throw new ReadingCreditUnavailableError();
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded) return null; // Free, or an already-refunded failed operation.
      const next = apply(current); // Validates the SAME operation version as the credit write.
      const result = (await tx.get(this.firestore.collection('readingOperationResults').doc(input.operationId))).data();
      if (disposition === 'consume' && (!result || result.ownerUserId !== input.ownerUserId ||
          result.operationId !== input.operationId || result.readingType !== current.readingType ||
          result.resultId !== next.resultId)) throw new ReadingCreditUnavailableError();
      // A delayed failure/cancel cannot refund a result that was already persisted.
      if (disposition === 'refund' && result) throw new ReadingCreditUnavailableError();
      // A paid operation that leaves waiting/processing gives back its active
      // reading slot, exactly like the unpaid path (operation-repository
      // mutate). Without this every settled paid reading kept its slot and
      // the account hit the active cap after six paid readings. Read here,
      // before any write (Firestore transaction rule).
      const leavesActive = isActiveStatus(current.status) && !isActiveStatus(next.status);
      const admission = leavesActive
        ? readingAdmissionRefs(this.firestore, input.ownerUserId, DEFAULT_READING_ADMISSION_LIMITS.createRateWindowMs, now).admission
        : null;
      const admissionSnap = admission ? await tx.get(admission) : null;
      const state = loaded.credit.state;
      if (disposition === 'refund') {
        if (state !== 'reserved') throw new ReadingCreditUnavailableError();
        await this.writeAvailable(tx, loaded, input.ownerUserId, now, 'refund');
      } else if (disposition === 'hold') {
        if (state !== 'reserved' && state !== 'held_unknown') throw new ReadingCreditUnavailableError();
        if (state === 'reserved') {
          tx.set(loaded.creditRef, { ...loaded.credit, state: 'held_unknown', updatedAtMs: now });
          this.audit(tx, { ...input, creditId: loaded.credit.creditId, action: 'hold_unknown', atMs: now });
        }
      } else {
        if (state !== 'reserved' && state !== 'consumed') throw new ReadingCreditUnavailableError();
        if (state === 'reserved') {
          tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', updatedAtMs: now });
          this.audit(tx, { ...input, creditId: loaded.credit.creditId, action: 'consume', atMs: now });
        }
      }
      if (admission && admissionSnap) releaseActiveReadingInTx(tx, now, admissionSnap, admission);
      tx.set(opRef, { ...opSnap.data(), ...toStoredDocument(next) });
      return next;
    });
  }

  async consume(input: { ownerUserId: string; operationId: string }): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await this.firestore.runTransaction(async (tx) => {
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded) throw new ReadingCreditUnavailableError();
      if (loaded.credit.state === 'consumed' && loaded.credit.operationId === input.operationId) return;
      if (loaded.credit.state !== 'reserved') throw new ReadingCreditUnavailableError();
      tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', updatedAtMs: now });
      this.audit(tx, {
        ownerUserId: input.ownerUserId,
        creditId: loaded.credit.creditId,
        action: 'consume',
        operationId: input.operationId,
        atMs: now,
      });
    });
  }

  async refund(input: { ownerUserId: string; operationId: string }): Promise<void> {
    await this.returnReserved(input.ownerUserId, input.operationId, 'refund');
  }

  async holdUnknown(input: { ownerUserId: string; operationId: string }): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await this.firestore.runTransaction(async (tx) => {
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded) return;
      if (loaded.credit.state !== 'reserved') return;
      tx.set(loaded.creditRef, { ...loaded.credit, state: 'held_unknown', updatedAtMs: now });
      this.audit(tx, {
        ownerUserId: input.ownerUserId,
        creditId: loaded.credit.creditId,
        action: 'hold_unknown',
        operationId: input.operationId,
        atMs: now,
      });
    });
  }

  /**
   * Settles a held credit after the provider outcome is known.
   * Not an HTTP route. Refund returns the same credit; consume keeps it spent
   * without a second provider call.
   */
  async resolveHeld(input: {
    ownerUserId: string;
    operationId: string;
    decision: 'refund' | 'consume';
  }): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await this.firestore.runTransaction(async (tx) => {
      const loaded = await this.loadBound(tx, input.ownerUserId, input.operationId);
      if (!loaded || loaded.credit.state !== 'held_unknown') {
        throw new ReadingCreditUnavailableError();
      }
      if (input.decision === 'consume') {
        tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', updatedAtMs: now });
        this.audit(tx, {
          ownerUserId: input.ownerUserId,
          creditId: loaded.credit.creditId,
          action: 'resolve_consume',
          operationId: input.operationId,
          atMs: now,
        });
        return;
      }
      await this.writeAvailable(tx, loaded, input.ownerUserId, now, 'resolve_refund');
    });
  }

  /**
   * Applies one recovery decision for a held credit. A previous consume or
   * refund is returned unchanged. Unknown evidence writes nothing, so a
   * timeout cannot become a refund and a second call cannot flip the result.
   */
  async settleHeldFromEvidence(input: {
    ownerUserId: string;
    operationId: string;
    decision: 'consume' | 'refund' | 'unknown';
  }): Promise<{ disposition: 'consumed' | 'refunded' | 'revoked' | 'still_unknown'; changed: boolean }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const operationId = input.operationId.trim();
    if (!OPERATION_ID.test(operationId)) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const recoveryRef = this.firestore.collection(RECOVERIES).doc(operationId);
    return this.firestore.runTransaction(async (tx) => {
      const prior = parseRecovery((await tx.get(recoveryRef)).data());
      if (prior) {
        if (prior.ownerUserId !== ownerUserId) throw new ReadingCreditUnavailableError();
        return { disposition: prior.disposition, changed: false };
      }
      const loaded = await this.loadBound(tx, ownerUserId, operationId);
      if (!loaded || loaded.credit.state !== 'held_unknown' || input.decision === 'unknown') {
        return { disposition: 'still_unknown' as const, changed: false };
      }
      if (input.decision === 'consume') {
        tx.set(loaded.creditRef, { ...loaded.credit, state: 'consumed', updatedAtMs: now });
        this.audit(tx, {
          ownerUserId,
          creditId: loaded.credit.creditId,
          action: 'resolve_consume',
          operationId,
          atMs: now,
        });
        tx.set(recoveryRef, recoveryRecord(ownerUserId, operationId, 'consumed', now));
        return { disposition: 'consumed' as const, changed: true };
      }
      const disposition = loaded.credit.pendingRevocation ? 'revoked' : 'refunded';
      await this.writeAvailable(tx, loaded, ownerUserId, now, 'resolve_refund');
      tx.set(recoveryRef, recoveryRecord(ownerUserId, operationId, disposition, now));
      return { disposition, changed: true };
    });
  }

  /**
   * Writes a verified pack once for a store transaction. A second call with
   * the same store key returns the original credits. A different owner cannot
   * claim that key. The client does not choose the unit count.
   */
  async grantPurchasedPack(input: {
    ownerUserId: string;
    platform: 'android' | 'ios';
    productId: string;
    units: FortunePackSize;
    storeKey: string;
  }): Promise<{ creditIds: string[]; created: boolean; storeFinish: 'pending' | 'finished' }> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const storeKey = input.storeKey.trim();
    if (!storeKey || !input.productId.trim() || !isFortunePackSize(input.units)) {
      throw new ReadingCreditUnavailableError();
    }
    if (input.platform !== 'android' && input.platform !== 'ios') {
      throw new ReadingCreditUnavailableError();
    }
    const units = input.units;
    const now = toEpochMs(this.clock.now());
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return this.firestore.runTransaction(async (tx) => {
      const existingSnap = await tx.get(purchaseRef);
      if (existingSnap.exists) {
        if (existingSnap.data()?.revokedBeforeGrant === true) {
          throw new ReadingCreditPurchaseError('revoked');
        }
        const existing = parsePurchase(existingSnap.data());
        if (!existing) throw new ReadingCreditUnavailableError();
        if (existing.ownerUserId !== ownerUserId) throw new ReadingCreditPurchaseError('owned_by_other');
        if (
          existing.platform !== input.platform ||
          existing.productId !== input.productId ||
          existing.units !== units
        ) {
          throw new ReadingCreditPurchaseError('replay_mismatch');
        }
        return { creditIds: existing.creditIds, created: false, storeFinish: existing.storeFinish };
      }
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const indexRef = this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const indexSnap = await tx.get(indexRef);
      const available = stringList(poolSnap.data()?.availableIds);
      const creditIds: string[] = [];
      for (let i = 0; i < units; i += 1) {
        const creditId = randomBytes(16).toString('hex');
        creditIds.push(creditId);
        const credit: CreditDoc = {
          schemaVersion: 1,
          creditId,
          ownerUserId,
          scope: PERSONAL_FORTUNE_SCOPE,
          state: 'available',
          packSize: units,
        operationId: null,
        readingType: null,
        bindId: null,
        pendingRevocation: false,
        createdAtMs: now,
        updatedAtMs: now,
      };
      tx.set(this.firestore.collection(CREDITS).doc(creditId), credit);
      tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
        schemaVersion: 1,
        ownerUserId,
        creditId,
        action: 'grant',
        operationId: null,
        atMs: now,
        via: 'verified_store_purchase',
      });
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: [...available, ...creditIds],
        updatedAtMs: now,
      });
      tx.set(purchaseRef, {
        schemaVersion: 1,
        ownerUserId,
        platform: input.platform,
        productId: input.productId,
        units,
        creditIds,
        storeFinish: 'pending',
        source: 'verified_store_purchase',
        createdAtMs: now,
        updatedAtMs: now,
      });
      tx.set(indexRef, mergeOwnerIndex(indexSnap.data(), ownerUserId, [storeKey], creditIds, now));
      return { creditIds, created: true, storeFinish: 'pending' as const };
    });
  }

  async ensureAppleAccountToken(ownerUserId: string): Promise<string> {
    const owner = requireOwner(ownerUserId);
    const now = toEpochMs(this.clock.now());
    const ref = this.firestore.collection(ACCOUNT_TAGS).doc(docId(`apple-account\0${owner}`));
    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const existing = asString(snap.data()?.appleAccountToken);
      if (existing && isStoredAppleToken(existing)) return existing.toLowerCase();
      const created = randomUUID();
      tx.set(ref, {
        schemaVersion: 1,
        ownerUserId: owner,
        appleAccountToken: created,
        createdAtMs: now,
        updatedAtMs: now,
      });
      return created;
    });
  }

  async inspectPurchase(storeKey: string): Promise<FortunePurchaseView | null> {
    const key = storeKey.trim();
    if (!key) return null;
    const snap = await this.firestore.collection(PURCHASES).doc(docId(`purchase\0${key}`)).get();
    return parsePurchase(snap.data());
  }

  async markStoreFinished(input: { ownerUserId: string; storeKey: string }): Promise<void> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const storeKey = input.storeKey.trim();
    if (!storeKey) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(purchaseRef);
      const existing = parsePurchase(snap.data());
      if (!existing) throw new ReadingCreditPurchaseError('missing');
      if (existing.ownerUserId !== ownerUserId) throw new ReadingCreditPurchaseError('owned_by_other');
      if (existing.storeFinish === 'finished') return;
      tx.set(purchaseRef, { ...snap.data(), storeFinish: 'finished', updatedAtMs: now });
    });
  }

  /**
   * Removes only unused credits from this purchase. Reserved, consumed, and
   * held credits stay. The pool is never driven below the credits that remain.
   * No debt balance is written.
   */
  async revokeUnusedFromPurchase(input: {
    ownerUserId: string;
    storeKey: string;
  }): Promise<{ revoked: number; retained: number } | null> {
    const ownerUserId = requireOwner(input.ownerUserId);
    const storeKey = input.storeKey.trim();
    if (!storeKey) throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return this.firestore.runTransaction(async (tx) => {
      const purchaseSnap = await tx.get(purchaseRef);
      const purchase = parsePurchase(purchaseSnap.data());
      if (!purchase) return null;
      if (purchase.ownerUserId !== ownerUserId) throw new ReadingCreditPurchaseError('owned_by_other');
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const loaded = [];
      for (const creditId of purchase.creditIds) {
        const creditRef = this.firestore.collection(CREDITS).doc(creditId);
        const credit = parseCredit((await tx.get(creditRef)).data());
        loaded.push({ creditId, creditRef, credit });
      }
      let available = stringList(poolSnap.data()?.availableIds);
      let revoked = 0;
      let retained = 0;
      for (const item of loaded) {
        if (!item.credit || item.credit.ownerUserId !== ownerUserId) {
          retained += 1;
          continue;
        }
        if (item.credit.state !== 'available') {
          if (item.credit.state === 'reserved' || item.credit.state === 'held_unknown') {
            tx.set(item.creditRef, { ...item.credit, pendingRevocation: true, updatedAtMs: now });
          }
          if (item.credit.state !== 'revoked') retained += 1;
          continue;
        }
        available = available.filter((id) => id !== item.creditId);
        tx.set(item.creditRef, { ...item.credit, state: 'revoked', updatedAtMs: now });
        tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
          schemaVersion: 1,
          ownerUserId,
          creditId: item.creditId,
          action: 'revoke_unused',
          operationId: null,
          atMs: now,
          via: 'verified_store_purchase',
        });
        revoked += 1;
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId,
        availableIds: available,
        updatedAtMs: now,
      });
      tx.set(purchaseRef, { ...purchaseSnap.data(), revokedAtMs: now, updatedAtMs: now });
      return { revoked, retained };
    });
  }

  /**
   * Applies one verified store revocation. The same notification id is a no-op.
   * A token that has not been granted yet is tombstoned so a later grant cannot
   * mint credits. Other purchases are not read.
   */
  async applyStoreRevocation(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    eventAtMs: number;
  }): Promise<{ disposition: 'replayed' | 'revoked' | 'tombstoned'; revoked: number; retained: number }> {
    const notificationId = input.notificationId.trim();
    const storeKey = input.storeKey.trim();
    const productId = input.productId.trim();
    if (!notificationId || !storeKey || !productId) throw new ReadingCreditUnavailableError();
    if (input.platform !== 'android' && input.platform !== 'ios') throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${notificationId}`));
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return this.firestore.runTransaction(async (tx) => {
      const noticeSnap = await tx.get(noticeRef);
      if (noticeSnap.data()?.status === 'applied') {
        return { disposition: 'replayed' as const, revoked: 0, retained: 0 };
      }
      const purchaseSnap = await tx.get(purchaseRef);
      const purchase = parsePurchase(purchaseSnap.data());
      if (!purchase) {
        if (purchaseSnap.data()?.revokedBeforeGrant === true) {
          tx.set(noticeRef, noticeRecord(input, storeKey, 'applied', now));
          return { disposition: 'replayed' as const, revoked: 0, retained: 0 };
        }
        tx.set(purchaseRef, {
          schemaVersion: 1,
          revokedBeforeGrant: true,
          platform: input.platform,
          productId,
          creditIds: [],
          revokedAtMs: now,
          updatedAtMs: now,
        });
        tx.set(noticeRef, noticeRecord(input, storeKey, 'applied', now));
        return { disposition: 'tombstoned' as const, revoked: 0, retained: 0 };
      }
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${purchase.ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const loaded = [];
      for (const creditId of purchase.creditIds) {
        const creditRef = this.firestore.collection(CREDITS).doc(creditId);
        loaded.push({ creditId, creditRef, credit: parseCredit((await tx.get(creditRef)).data()) });
      }
      let available = stringList(poolSnap.data()?.availableIds);
      let revoked = 0;
      let retained = 0;
      for (const item of loaded) {
        if (!item.credit || item.credit.ownerUserId !== purchase.ownerUserId) {
          retained += 1;
          continue;
        }
        if (item.credit.state !== 'available') {
          if (item.credit.state === 'reserved' || item.credit.state === 'held_unknown') {
            tx.set(item.creditRef, { ...item.credit, pendingRevocation: true, updatedAtMs: now });
          }
          if (item.credit.state !== 'revoked') retained += 1;
          continue;
        }
        available = available.filter((id) => id !== item.creditId);
        tx.set(item.creditRef, { ...item.credit, state: 'revoked', updatedAtMs: now });
        revoked += 1;
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId: purchase.ownerUserId,
        availableIds: available,
        updatedAtMs: now,
      });
      tx.set(purchaseRef, { ...purchaseSnap.data(), revokedAtMs: now, updatedAtMs: now });
      tx.set(noticeRef, noticeRecord(input, storeKey, 'applied', now));
      return { disposition: 'revoked' as const, revoked, retained };
    });
  }

  /**
   * Returns unused credits of one purchase after the store confirms the refund
   * no longer stands. Consumed and held credits stay. A tombstone cannot mint
   * a new pack. The same notice does not restore twice.
   */
  async restoreRevokedFromPurchase(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    eventAtMs: number;
  }): Promise<{ disposition: 'replayed' | 'restored' | 'sealed' | 'unchanged'; restored: number }> {
    const notificationId = input.notificationId.trim();
    const storeKey = input.storeKey.trim();
    const productId = input.productId.trim();
    if (!notificationId || !storeKey || !productId) throw new ReadingCreditUnavailableError();
    if (input.platform !== 'android' && input.platform !== 'ios') throw new ReadingCreditUnavailableError();
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${notificationId}`));
    const purchaseRef = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
    return this.firestore.runTransaction(async (tx) => {
      const noticeSnap = await tx.get(noticeRef);
      if (noticeSnap.data()?.status === 'applied') {
        return { disposition: 'replayed' as const, restored: 0 };
      }
      const purchaseSnap = await tx.get(purchaseRef);
      const sealed = purchaseSnap.data()?.revokedBeforeGrant === true;
      const purchase = parsePurchase(purchaseSnap.data());
      const notice = {
        notificationId,
        platform: input.platform,
        productId,
        intent: 'restore' as const,
        eventAtMs: input.eventAtMs,
      };
      if (sealed || !purchase || purchase.platform !== input.platform || purchase.productId !== productId) {
        tx.set(noticeRef, noticeRecord(notice, storeKey, 'applied', now));
        return { disposition: sealed ? 'sealed' as const : 'unchanged' as const, restored: 0 };
      }
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${purchase.ownerUserId}`));
      const poolSnap = await tx.get(poolRef);
      const loaded = [];
      for (const creditId of purchase.creditIds) {
        const creditRef = this.firestore.collection(CREDITS).doc(creditId);
        loaded.push({ creditId, creditRef, credit: parseCredit((await tx.get(creditRef)).data()) });
      }
      let available = stringList(poolSnap.data()?.availableIds);
      let restored = 0;
      let changed = false;
      for (const item of loaded) {
        if (!item.credit || item.credit.ownerUserId !== purchase.ownerUserId) continue;
        if (item.credit.state === 'revoked') {
          if (!available.includes(item.creditId)) available.push(item.creditId);
          tx.set(item.creditRef, {
            ...item.credit,
            state: 'available',
            pendingRevocation: false,
            operationId: null,
            readingType: null,
            bindId: null,
            updatedAtMs: now,
          });
          this.audit(tx, {
            ownerUserId: purchase.ownerUserId,
            creditId: item.creditId,
            action: 'restore_unused',
            operationId: null,
            atMs: now,
          });
          restored += 1;
          changed = true;
          continue;
        }
        if (
          (item.credit.state === 'reserved' || item.credit.state === 'held_unknown')
          && item.credit.pendingRevocation
        ) {
          tx.set(item.creditRef, { ...item.credit, pendingRevocation: false, updatedAtMs: now });
          changed = true;
        }
      }
      if (restored > 0) {
        tx.set(poolRef, {
          schemaVersion: 1,
          ownerUserId: purchase.ownerUserId,
          availableIds: available,
          updatedAtMs: now,
        });
      }
      tx.set(purchaseRef, { ...purchaseSnap.data(), restoredAtMs: now, updatedAtMs: now });
      tx.set(noticeRef, noticeRecord(notice, storeKey, 'applied', now));
      return { disposition: changed ? 'restored' as const : 'unchanged' as const, restored };
    });
  }

  async savePendingNotice(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    intent: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  }): Promise<'pending' | 'applied'> {
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${input.notificationId.trim()}`));
    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(noticeRef);
      if (snap.data()?.status === 'applied') return 'applied' as const;
      tx.set(noticeRef, noticeRecord(input, input.storeKey, 'pending', now));
      return 'pending' as const;
    });
  }

  async markNoticeApplied(input: {
    notificationId: string;
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    intent: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  }): Promise<'applied' | 'replayed'> {
    const now = toEpochMs(this.clock.now());
    const noticeRef = this.firestore.collection(NOTICES).doc(docId(`notice\0${input.notificationId.trim()}`));
    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(noticeRef);
      if (snap.data()?.status === 'applied') return 'replayed' as const;
      tx.set(noticeRef, noticeRecord(input, input.storeKey, 'applied', now));
      return 'applied' as const;
    });
  }

  async readNotice(notificationId: string): Promise<{
    status: 'applied' | 'pending';
    storeKey: string;
    platform: 'android' | 'ios';
    productId: string;
    intent: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  } | null> {
    const snap = await this.firestore.collection(NOTICES).doc(docId(`notice\0${notificationId.trim()}`)).get();
    const data = snap.data();
    if (!data) return null;
    const status = data.status;
    const platform = data.platform;
    const intent = data.intent;
    const storeKey = asString(data.storeKey);
    const productId = asString(data.productId);
    if ((status !== 'applied' && status !== 'pending') || !storeKey || !productId) return null;
    if (platform !== 'android' && platform !== 'ios') return null;
    if (intent !== 'revoke' && intent !== 'observe' && intent !== 'restore') return null;
    return {
      status,
      storeKey,
      platform,
      productId,
      intent,
      eventAtMs: typeof data.eventAtMs === 'number' ? data.eventAtMs : 0,
    };
  }

  /**
   * Removes this owner's indexed credits and pool. The purchase doc stays as an
   * ownerless tombstone so the same store transaction cannot be granted again.
   * Account deletion uses the owner-query sweep, which also covers events and grants.
   */
  async purgeOwnerFortuneRecords(ownerUserId: string): Promise<{ credits: number; purchases: number }> {
    const owner = requireOwner(ownerUserId);
    const now = toEpochMs(this.clock.now());
    const indexRef = this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`));
    const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${owner}`));
    const tagRef = this.firestore.collection(ACCOUNT_TAGS).doc(docId(`apple-account\0${owner}`));
    return this.firestore.runTransaction(async (tx) => {
      const indexSnap = await tx.get(indexRef);
      const poolSnap = await tx.get(poolRef);
      const tagSnap = await tx.get(tagRef);
      const storeKeys = stringList(indexSnap.data()?.storeKeys);
      const creditIds = new Set(stringList(indexSnap.data()?.creditIds));
      const purchases = [];
      for (const storeKey of storeKeys) {
        const ref = this.firestore.collection(PURCHASES).doc(docId(`purchase\0${storeKey}`));
        const snap = await tx.get(ref);
        purchases.push({ ref, data: snap.data() });
        for (const creditId of stringList(snap.data()?.creditIds)) creditIds.add(creditId);
      }
      const credits = [];
      for (const creditId of creditIds) {
        const ref = this.firestore.collection(CREDITS).doc(creditId);
        credits.push({ ref, data: (await tx.get(ref)).data() });
      }
      let deletedCredits = 0;
      for (const item of credits) {
        if (item.data?.ownerUserId !== owner) continue;
        tx.delete(item.ref);
        const bindId = asString(item.data.bindId);
        const operationId = asString(item.data.operationId);
        if (bindId) tx.delete(this.firestore.collection(BINDS).doc(bindId));
        if (operationId) tx.delete(this.firestore.collection(BY_OP).doc(operationId));
        deletedCredits += 1;
      }
      let deletedPurchases = 0;
      for (const item of purchases) {
        if (item.data?.ownerUserId !== owner) continue;
        const platform = item.data.platform === 'ios' ? 'ios' : 'android';
        tx.set(item.ref, {
          schemaVersion: 1,
          revokedBeforeGrant: true,
          platform,
          productId: asString(item.data.productId),
          creditIds: [],
          purgedAtMs: now,
          updatedAtMs: now,
        });
        deletedPurchases += 1;
      }
      if (poolSnap.exists && poolSnap.data()?.ownerUserId === owner) tx.delete(poolRef);
      if (indexSnap.exists && indexSnap.data()?.ownerUserId === owner) tx.delete(indexRef);
      if (tagSnap.exists && tagSnap.data()?.ownerUserId === owner) tx.delete(tagRef);
      return { credits: deletedCredits, purchases: deletedPurchases };
    });
  }

  /**
   * Store-reviewer credits still AVAILABLE for this account become revoked
   * (out of the pool), so ended review access never leaves a free reading.
   * Purchased credits (no origin) and reserved / held / consumed credits are
   * never touched: an in-flight reading settles normally, and a refunded one
   * is swept on the next call. Returns how many were revoked.
   */
  async revokeUnusedReviewCredits(ownerUserId: string): Promise<number> {
    const owner = requireOwner(ownerUserId);
    const now = toEpochMs(this.clock.now());
    return this.firestore.runTransaction(async (tx) => {
      const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${owner}`));
      const available = stringList((await tx.get(poolRef)).data()?.availableIds);
      const loaded: Array<{ ref: FirestoreDocRefLike; credit: CreditDoc }> = [];
      for (const creditId of available) {
        const ref = this.firestore.collection(CREDITS).doc(creditId);
        const credit = parseCredit((await tx.get(ref)).data());
        if (credit) loaded.push({ ref, credit });
      }
      const review = loaded.filter(({ credit }) =>
        credit.origin === 'review_access' && credit.ownerUserId === owner && credit.state === 'available');
      if (review.length === 0) return 0;
      const revoked = new Set(review.map(({ credit }) => credit.creditId));
      for (const { ref, credit } of review) {
        tx.set(ref, { ...credit, state: 'revoked', updatedAtMs: now });
        this.audit(tx, { ownerUserId: owner, creditId: credit.creditId, action: 'revoke_review_unused', operationId: null, atMs: now });
      }
      tx.set(poolRef, {
        schemaVersion: 1,
        ownerUserId: owner,
        availableIds: available.filter((id) => !revoked.has(id)),
        updatedAtMs: now,
      });
      return revoked.size;
    });
  }

  async availableCount(ownerUserId: string): Promise<number> {
    const snap = await this.firestore.collection(POOLS).doc(docId(`pool\0${requireOwner(ownerUserId)}`)).get();
    return stringList(snap.data()?.availableIds).length;
  }

  /** Counts this account only. Held credits are not available and not refunded. */
  async accountSummary(ownerUserId: string): Promise<{ available: number; reserved: number; held: number }> {
    const owner = requireOwner(ownerUserId);
    const pool = await this.firestore.collection(POOLS).doc(docId(`pool\0${owner}`)).get();
    const index = await this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`)).get();
    let reserved = 0;
    let held = 0;
    for (const creditId of stringList(index.data()?.creditIds)) {
      const credit = parseCredit((await this.firestore.collection(CREDITS).doc(creditId).get()).data());
      if (!credit || credit.ownerUserId !== owner) continue;
      if (credit.state === 'reserved') reserved += 1;
      if (credit.state === 'held_unknown') held += 1;
    }
    return { available: stringList(pool.data()?.availableIds).length, reserved, held };
  }

  /**
   * Held credits for this account only. Revoked and consumed credits are omitted.
   * The caller cannot ask for another account.
   */
  async listHeldOperations(ownerUserId: string): Promise<Array<{ operationId: string; readingType: 'coffee' | 'palm' }>> {
    const owner = requireOwner(ownerUserId);
    const index = await this.firestore.collection(OWNER_INDEX).doc(docId(`fortune-owner\0${owner}`)).get();
    const found: Array<{ operationId: string; readingType: 'coffee' | 'palm' }> = [];
    for (const creditId of stringList(index.data()?.creditIds)) {
      const credit = parseCredit((await this.firestore.collection(CREDITS).doc(creditId).get()).data());
      if (!credit || credit.ownerUserId !== owner || credit.state !== 'held_unknown') continue;
      if (!credit.operationId || !OPERATION_ID.test(credit.operationId)) continue;
      if (credit.readingType !== 'coffee' && credit.readingType !== 'palm') continue;
      found.push({ operationId: credit.operationId, readingType: credit.readingType });
    }
    found.sort((a, b) => a.operationId.localeCompare(b.operationId));
    return found;
  }

  async inspectByOperation(operationId: string): Promise<CreditView | null> {
    const link = await this.firestore.collection(BY_OP).doc(operationId).get();
    const creditId = asString(link.data()?.creditId);
    if (!creditId) return null;
    const snap = await this.firestore.collection(CREDITS).doc(creditId).get();
    const credit = parseCredit(snap.data());
    if (!credit) return null;
    return {
      creditId: credit.creditId,
      ownerUserId: credit.ownerUserId,
      state: credit.state,
      packSize: credit.packSize,
      operationId: credit.operationId,
      readingType: credit.readingType,
    };
  }

  private async returnReserved(
    ownerUserId: string,
    operationId: string,
    action: 'refund' | 'abandon',
  ): Promise<void> {
    const now = toEpochMs(this.clock.now());
    await this.firestore.runTransaction(async (tx) => {
      const loaded = await this.loadBound(tx, ownerUserId, operationId);
      if (!loaded || loaded.credit.state !== 'reserved') return;
      await this.writeAvailable(tx, loaded, ownerUserId, now, action);
    });
  }

  private async writeAvailable(
    tx: FirestoreTransactionLike,
    loaded: BoundCredit,
    ownerUserId: string,
    now: number,
    action: string,
  ): Promise<void> {
    const poolRef = this.firestore.collection(POOLS).doc(docId(`pool\0${ownerUserId}`));
    const poolSnap = await tx.get(poolRef);
    const available = stringList(poolSnap.data()?.availableIds);
    if (loaded.credit.pendingRevocation) {
      const remaining = available.filter((id) => id !== loaded.credit.creditId);
      tx.set(loaded.creditRef, {
        ...loaded.credit,
        state: 'revoked',
        pendingRevocation: false,
        operationId: null,
        readingType: null,
        bindId: null,
        updatedAtMs: now,
      });
      tx.set(poolRef, { schemaVersion: 1, ownerUserId, availableIds: remaining, updatedAtMs: now });
      if (loaded.bindId) tx.delete(this.firestore.collection(BINDS).doc(loaded.bindId));
      tx.delete(this.firestore.collection(BY_OP).doc(loaded.credit.operationId ?? 'missing'));
      this.audit(tx, {
        ownerUserId,
        creditId: loaded.credit.creditId,
        action: 'revoke_unused',
        operationId: loaded.credit.operationId,
        atMs: now,
      });
      return;
    }
    if (!available.includes(loaded.credit.creditId)) available.push(loaded.credit.creditId);
    tx.set(loaded.creditRef, {
      ...loaded.credit,
      state: 'available',
      operationId: null,
      readingType: null,
      bindId: null,
      updatedAtMs: now,
    });
    tx.set(poolRef, { schemaVersion: 1, ownerUserId, availableIds: available, updatedAtMs: now });
    if (loaded.bindId) tx.delete(this.firestore.collection(BINDS).doc(loaded.bindId));
    tx.delete(this.firestore.collection(BY_OP).doc(loaded.credit.operationId ?? 'missing'));
    this.audit(tx, {
      ownerUserId,
      creditId: loaded.credit.creditId,
      action,
      operationId: loaded.credit.operationId,
      atMs: now,
    });
  }

  private async loadBound(
    tx: FirestoreTransactionLike,
    ownerUserId: string,
    operationId: string,
  ): Promise<BoundCredit | null> {
    const linkSnap = await tx.get(this.firestore.collection(BY_OP).doc(operationId));
    if (!linkSnap.exists || linkSnap.data()?.ownerUserId !== ownerUserId) return null;
    const creditId = asString(linkSnap.data()?.creditId);
    if (!creditId) return null;
    const creditRef = this.firestore.collection(CREDITS).doc(creditId);
    const credit = parseCredit((await tx.get(creditRef)).data());
    if (!credit || credit.ownerUserId !== ownerUserId || credit.operationId !== operationId) return null;
    return { credit, creditRef, bindId: asString(linkSnap.data()?.bindId) };
  }

  private audit(
    tx: FirestoreTransactionLike,
    event: { ownerUserId: string; creditId: string; action: string; operationId: string | null; atMs: number },
  ): void {
    tx.set(this.firestore.collection(EVENTS).doc(randomBytes(16).toString('hex')), {
      schemaVersion: 1,
      ...event,
    });
  }
}

type BoundCredit = {
  credit: CreditDoc;
  creditRef: FirestoreDocRefLike;
  bindId: string | null;
};

function requireOwner(ownerUserId: string): string {
  const owner = ownerUserId.trim();
  if (!owner) throw new ReadingCreditUnavailableError();
  return owner;
}

function docId(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function mergeOwnerIndex(
  existing: Record<string, unknown> | undefined,
  ownerUserId: string,
  storeKeys: string[],
  creditIds: string[],
  now: number,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    ownerUserId,
    storeKeys: [...new Set([...stringList(existing?.storeKeys), ...storeKeys])],
    creditIds: [...new Set([...stringList(existing?.creditIds), ...creditIds])],
    updatedAtMs: now,
  };
}

function noticeRecord(
  input: {
    notificationId: string;
    platform: 'android' | 'ios';
    productId: string;
    intent?: 'revoke' | 'observe' | 'restore';
    eventAtMs: number;
  },
  storeKey: string,
  status: 'applied' | 'pending',
  now: number,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    notificationId: input.notificationId.trim(),
    status,
    storeKey,
    platform: input.platform,
    productId: input.productId.trim(),
    intent: input.intent ?? 'revoke',
    eventAtMs: input.eventAtMs,
    updatedAtMs: now,
  };
}

function recoveryRecord(
  ownerUserId: string,
  operationId: string,
  disposition: 'consumed' | 'refunded' | 'revoked',
  atMs: number,
): Record<string, unknown> {
  return { schemaVersion: 1, ownerUserId, operationId, disposition, atMs };
}

function parseRecovery(value: Record<string, unknown> | undefined): {
  ownerUserId: string;
  disposition: 'consumed' | 'refunded' | 'revoked';
} | null {
  const ownerUserId = asString(value?.ownerUserId);
  const disposition = value?.disposition;
  if (!ownerUserId) return null;
  if (disposition !== 'consumed' && disposition !== 'refunded' && disposition !== 'revoked') return null;
  return { ownerUserId, disposition };
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isStoredAppleToken(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function stringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.length > 0);
}

function parsePurchase(value: Record<string, unknown> | undefined): FortunePurchaseView | null {
  if (!value) return null;
  const ownerUserId = asString(value.ownerUserId);
  const productId = asString(value.productId);
  const platform = value.platform;
  const units = typeof value.units === 'number' ? value.units : -1;
  const storeFinish = value.storeFinish;
  if (!ownerUserId || !productId) return null;
  if (platform !== 'android' && platform !== 'ios') return null;
  if (!isFortunePackSize(units)) return null;
  if (storeFinish !== 'pending' && storeFinish !== 'finished') return null;
  return {
    ownerUserId,
    platform,
    productId,
    units,
    creditIds: stringList(value.creditIds),
    storeFinish,
  };
}

function isActiveStatus(status: ReadingOperationRecord['status']): boolean {
  return status === 'waiting' || status === 'processing';
}

function parseCredit(value: Record<string, unknown> | undefined): CreditDoc | null {
  if (!value) return null;
  const creditId = asString(value.creditId);
  const ownerUserId = asString(value.ownerUserId);
  const state = value.state;
  const packSize = typeof value.packSize === 'number' ? value.packSize : -1;
  if (!creditId || !ownerUserId) return null;
  if (
    state !== 'available' &&
    state !== 'reserved' &&
    state !== 'consumed' &&
    state !== 'held_unknown' &&
    state !== 'revoked'
  ) {
    return null;
  }
  if (!isFortunePackSize(packSize)) return null;
  const readingType = value.readingType;
  return {
    schemaVersion: 1,
    creditId,
    ownerUserId,
    scope: PERSONAL_FORTUNE_SCOPE,
    state,
    packSize,
    operationId: asString(value.operationId),
    readingType: readingType === 'coffee' || readingType === 'palm' ? readingType : null,
    bindId: asString(value.bindId),
    pendingRevocation: value.pendingRevocation === true,
    createdAtMs: typeof value.createdAtMs === 'number' ? value.createdAtMs : 0,
    updatedAtMs: typeof value.updatedAtMs === 'number' ? value.updatedAtMs : 0,
    ...(value.origin === 'review_access' ? { origin: 'review_access' as const } : {}),
  };
}
