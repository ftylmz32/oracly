/**
 * D-209 — server-created rewarded-ad energy attempts (`energyAdAttempts`).
 * D-210 — separate start / callback-acceptance windows + ceiling reservation.
 *
 * LOCAL INFRASTRUCTURE ONLY: no route calls `issue` yet.
 *
 * Every attempt
 *  - belongs to the authenticated identity passed by the (future) route;
 *  - is created by the server: id = 128 random bits (base64url), never chosen
 *    by a client;
 *  - carries purpose `energy`, the authorised ad unit, the catalog version and
 *    the ledger target (production / qa) of this process;
 *  - carries its SERVER issue day (`day`) and server times only:
 *      `startExpiresAtMs` = createdAtMs + startWindowMs (ad start validity),
 *      `acceptUntilMs`    = createdAtMs + callbackAcceptWindowMs (last server
 *                           receive time of a signed callback);
 *    no default window exists (policy parameters, D-210);
 *  - is single-use: `consumedAtMs` turns non-null only inside the credit
 *    transaction (`energy-ad-credit.ts`).
 * The client never sends an amount: the amount is read from the server
 * catalog at credit time.
 *
 * Issuing runs ONE transaction after the deletion barrier check (a deleted
 * account gets no new attempt): it refuses when credited + open reservations
 * already reach a ceiling (person / global, issue day), then writes the
 * attempt and RESERVES one slot in both day counters. (D-210: the reservation
 * expired with the acceptance window. D-211: it expires with the START
 * window unless the owner's start-ack moves it to the acceptance window — see
 * below.) The credit transaction converts it into a credited count.
 * Therefore a STARTED attempt can never be refused later only because other
 * users filled the ceiling meanwhile, and the global ceiling is never
 * exceeded.
 *
 * `load` implements the SSV boundary's attempt reader: a plain read that
 * exposes `{ id, identityKey, consumed }` only. It is never trusted for the
 * credit — the credit transaction re-reads the attempt.
 *
 * D-211 — two-stage slot lifecycle (schemaVersion 3, `startedAtMs`):
 *  - `issue` reserves the slot in the bucket of `startExpiresAtMs` only
 *    (an attempt nobody starts frees its slot after the start window) and
 *    refuses when the identity already holds `maxOpenAttemptsPerUser` open
 *    slots (`open_attempt_limit`);
 *  - `start` (start-ack, owner only, inside the start window) sets
 *    `startedAtMs` and MOVES the reservation to the bucket of
 *    `acceptUntilMs` in the same transaction; idempotent for an already
 *    started attempt (nothing written). No route calls it yet: the caller
 *    gates (auth / anonymous / App Check / rate limit) live in
 *    `energy-ad-gates.ts`.
 * Moving a reservation never changes count + active reservations, so the
 * ceilings stay intact.
 */
import { randomBytes } from 'node:crypto';
import { assertNoDeletionBarrier } from '../../account/deletion-barrier.js';
import type { FirestoreDocRefLike, FirestoreLike } from '../../billing/entitlement-repository.js';
import { toEpochMs, type ServerClock } from '../../reading/clock.js';
import { runLedgerTransaction } from '../../reading/reading-transaction.js';
import { MAX_IDENTITY_KEY_LENGTH } from '../energy-ledger-model.js';
import type { EnergyLedgerTarget } from '../verifiers/energy-ledger-target.js';
import type { EnergyRewardAttemptReader } from '../verifiers/ssv-energy-verifier.js';
import {
  activeReservations,
  attemptReservationBucket,
  catalogAmountFor,
  ENERGY_AD_DAILY,
  ENERGY_AD_DAILY_GLOBAL,
  EnergyAdError,
  energyAdDailyId,
  MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS,
  parseDailyCounter,
  reservationActive,
  reservationBucket,
  serializeDailyCounter,
  serverDay,
  type EnergyAdDailyCounter,
  type EnergyAdPolicy,
} from './energy-ad-caps.js';
import { ENERGY_AD_ATTEMPT_ID, ENERGY_AD_PURPOSE } from './energy-ad-claim.js';

export const ENERGY_AD_ATTEMPTS = 'energyAdAttempts';

export type EnergyAdAttemptDoc = {
  schemaVersion: 3;
  attemptId: string;
  identityKey: string;
  purpose: typeof ENERGY_AD_PURPOSE;
  adUnitId: string;
  catalogVersion: string;
  ledgerTarget: EnergyLedgerTarget;
  /** Server UTC day of `createdAtMs`: the day counters this attempt counts in. */
  day: string;
  createdAtMs: number;
  startExpiresAtMs: number;
  acceptUntilMs: number;
  /** D-211: server time of the owner's start-ack (null: not started). */
  startedAtMs: number | null;
  /** Server time of client-reported abort/load-failure (null/absent: active). */
  cancelledAtMs?: number | null;
  consumedAtMs: number | null;
  /** Ledger lot the attempt funded (set together with `consumedAtMs`). */
  lotId: string | null;
};

export type CancelledEnergyAdAttempt = Readonly<{
  attemptId: string;
  released: boolean;
  alreadyCredited: boolean;
}>;

export type EnergyAdDailyStatusKind = 'available' | 'pending_verification' | 'daily_limit';

export type EnergyAdDailyStatus = Readonly<{
  status: EnergyAdDailyStatusKind;
  dailyCredited: boolean;
  pendingVerification: boolean;
  globalCapReached: boolean;
}>;

export type StartedEnergyAdAttempt = Readonly<{
  attemptId: string;
  startedAtMs: number;
  /** A signed callback received by the server after this time is refused. */
  acceptUntilMs: number;
  /** true when the attempt had already been started (nothing written). */
  alreadyStarted: boolean;
}>;

export type IssuedEnergyAdAttempt = Readonly<{
  attemptId: string;
  adUnitId: string;
  /** HMAC claim the client passes to the ad SDK as SSV `custom_data` (exp = acceptUntilMs). */
  customData: string;
  /** The client must not start the ad after this server time. */
  startExpiresAtMs: number;
  /** A signed callback received by the server after this time is refused. */
  acceptUntilMs: number;
}>;

const HEX64 = /^[a-f0-9]{64}$/;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

export function newEnergyAdAttemptId(): string {
  return randomBytes(16).toString('base64url');
}

/** Strict parse; anything malformed is corrupt (fail closed). */
export function parseEnergyAdAttempt(raw: Record<string, unknown> | undefined, attemptId: string): EnergyAdAttemptDoc {
  const bad = () => new EnergyAdError('corrupt_state');
  if (!raw || typeof raw !== 'object') throw bad();
  if (raw.schemaVersion !== 3 || raw.attemptId !== attemptId || raw.purpose !== ENERGY_AD_PURPOSE) throw bad();
  if (typeof raw.identityKey !== 'string' || raw.identityKey.length === 0) throw bad();
  if (typeof raw.adUnitId !== 'string' || raw.adUnitId.length === 0) throw bad();
  if (typeof raw.catalogVersion !== 'string' || raw.catalogVersion.length === 0) throw bad();
  if (raw.ledgerTarget !== 'production' && raw.ledgerTarget !== 'qa') throw bad();
  const { createdAtMs, startExpiresAtMs, acceptUntilMs } = raw;
  if (!isCount(createdAtMs) || !isCount(startExpiresAtMs) || !isCount(acceptUntilMs)) throw bad();
  if (startExpiresAtMs <= createdAtMs || acceptUntilMs < startExpiresAtMs) throw bad();
  if (acceptUntilMs - createdAtMs > MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS) throw bad();
  if (typeof raw.day !== 'string' || raw.day !== serverDay(new Date(createdAtMs))) throw bad();
  const started = raw.startedAtMs;
  if (started !== null && (!isCount(started) || started < createdAtMs || started > startExpiresAtMs)) throw bad();
  const cancelled = raw.cancelledAtMs ?? null;
  if (cancelled !== null && (!isCount(cancelled) || cancelled < createdAtMs)) throw bad();
  const consumed = raw.consumedAtMs;
  const lotId = raw.lotId;
  if (consumed === null) {
    if (lotId !== null) throw bad();
  } else if (!isCount(consumed) || typeof lotId !== 'string' || !HEX64.test(lotId)) {
    throw bad();
  }
  return {
    schemaVersion: 3,
    attemptId,
    identityKey: raw.identityKey,
    purpose: ENERGY_AD_PURPOSE,
    adUnitId: raw.adUnitId,
    catalogVersion: raw.catalogVersion,
    ledgerTarget: raw.ledgerTarget,
    day: raw.day,
    createdAtMs,
    startExpiresAtMs,
    acceptUntilMs,
    startedAtMs: started as number | null,
    cancelledAtMs: cancelled as number | null,
    consumedAtMs: consumed as number | null,
    lotId: lotId as string | null,
  };
}

export class EnergyAdAttemptStore implements EnergyRewardAttemptReader {
  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
    private readonly policy: EnergyAdPolicy,
  ) {}

  /** Creates a new single-use attempt for `identityKey` on an authorised energy ad unit (reserves one slot). */
  async issue(identityKey: string, adUnitId: string): Promise<IssuedEnergyAdAttempt> {
    if (typeof identityKey !== 'string' || identityKey.length === 0 || identityKey.length > MAX_IDENTITY_KEY_LENGTH
      || identityKey.trim() !== identityKey || identityKey.includes('\0')) {
      throw new EnergyAdError('invalid_input');
    }
    if (typeof adUnitId !== 'string' || !this.policy.adUnitIds.has(adUnitId)) throw new EnergyAdError('unit_not_allowed');
    if (catalogAmountFor(this.policy.catalog, adUnitId) === null) throw new EnergyAdError('unit_not_allowed');
    const now = this.clock.now();
    const nowMs = toEpochMs(now);
    const day = serverDay(now);
    const attemptId = newEnergyAdAttemptId();
    if (!ENERGY_AD_ATTEMPT_ID.test(attemptId)) throw new EnergyAdError('corrupt_state');
    const startExpiresAtMs = nowMs + this.policy.startWindowMs;
    const acceptUntilMs = nowMs + this.policy.callbackAcceptWindowMs;
    // D-211: an unstarted attempt holds its slot only until its start window ends.
    const bucket = reservationBucket(startExpiresAtMs);
    // Pure (no I/O) and before the transaction: no attempt without a claim.
    const customData = this.policy.claims.issue({ owner: identityKey, attempt: attemptId, adUnitId, expiresAtMs: acceptUntilMs }, nowMs);
    const doc: EnergyAdAttemptDoc = {
      schemaVersion: 3,
      attemptId,
      identityKey,
      purpose: ENERGY_AD_PURPOSE,
      adUnitId,
      catalogVersion: this.policy.catalogVersion,
      ledgerTarget: this.policy.ledgerTarget,
      day,
      createdAtMs: nowMs,
      startExpiresAtMs,
      acceptUntilMs,
      startedAtMs: null,
      consumedAtMs: null,
      lotId: null,
    };
    await runLedgerTransaction(this.firestore, async (tx) => {
      // ---- reads
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const ref = this.attemptRef(attemptId);
      const personalRef = this.firestore.collection(ENERGY_AD_DAILY).doc(energyAdDailyId(identityKey, day));
      const globalRef = this.firestore.collection(ENERGY_AD_DAILY_GLOBAL).doc(day);
      const existing = await tx.get(ref);
      const personalSnap = await tx.get(personalRef);
      const globalSnap = await tx.get(globalRef);
      // 128 random bits: a collision means a broken random source.
      if (existing.exists) throw new EnergyAdError('corrupt_state');
      const personal = parseDailyCounter(personalSnap.exists ? personalSnap.data() : null, { day, identityKey });
      const globalCounter = parseDailyCounter(globalSnap.exists ? globalSnap.data() : null, { day });
      if (personal.count >= this.policy.caps.perUserDaily) {
        throw new EnergyAdError('daily_cap_reached');
      }
      // D-211: simultaneous open slots of this identity (started or not) — pending verification, not daily cap.
      if (activeReservations(personal, nowMs) >= this.policy.maxOpenAttemptsPerUser
        || personal.count + activeReservations(personal, nowMs) >= this.policy.caps.perUserDaily) {
        throw new EnergyAdError('open_attempt_limit');
      }
      if (globalCounter.count + activeReservations(globalCounter, nowMs) >= this.policy.caps.globalDaily) {
        throw new EnergyAdError('global_cap_reached');
      }
      personal.reservations.set(bucket, (personal.reservations.get(bucket) ?? 0) + 1);
      globalCounter.reservations.set(bucket, (globalCounter.reservations.get(bucket) ?? 0) + 1);
      // ---- writes (no read below this line)
      tx.set(ref, { ...doc });
      tx.set(personalRef, serializeDailyCounter(personal, { day, identityKey, nowMs }));
      tx.set(globalRef, serializeDailyCounter(globalCounter, { day, nowMs }));
    });
    return Object.freeze({ attemptId, adUnitId, customData, startExpiresAtMs, acceptUntilMs });
  }

  /**
   * D-211 start-ack: the owner reports the ad start inside the start window.
   * One transaction: deletion barrier, attempt (owner, unconsumed, start
   * window), both issue-day counters; then `startedAtMs` is set and the
   * reservation moves from the start bucket to the acceptance bucket.
   * Already started → idempotent (nothing written). The server cannot observe
   * the real ad start: an ack only extends how long the slot stays held, it
   * never credits anything.
   */
  async start(identityKey: string, attemptId: string): Promise<StartedEnergyAdAttempt> {
    if (typeof identityKey !== 'string' || identityKey.length === 0 || identityKey.length > MAX_IDENTITY_KEY_LENGTH
      || identityKey.trim() !== identityKey || identityKey.includes('\0')) {
      throw new EnergyAdError('invalid_input');
    }
    if (typeof attemptId !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(attemptId)) throw new EnergyAdError('attempt_not_found');
    const policy = this.policy;
    return runLedgerTransaction(this.firestore, async (tx): Promise<StartedEnergyAdAttempt> => {
      const nowMs = toEpochMs(this.clock.now());
      // ---- reads
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const ref = this.attemptRef(attemptId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw new EnergyAdError('attempt_not_found');
      const attempt = parseEnergyAdAttempt(snap.data(), attemptId);
      if (attempt.identityKey !== identityKey) throw new EnergyAdError('owner_mismatch');
      if (attempt.consumedAtMs !== null) throw new EnergyAdError('attempt_consumed');
      if (attempt.ledgerTarget !== policy.ledgerTarget) throw new EnergyAdError('environment_mismatch');
      if (attempt.startedAtMs !== null) {
        return Object.freeze({ attemptId, startedAtMs: attempt.startedAtMs, acceptUntilMs: attempt.acceptUntilMs, alreadyStarted: true });
      }
      if (nowMs > attempt.startExpiresAtMs) throw new EnergyAdError('attempt_expired');
      const day = attempt.day;
      const personalRef = this.firestore.collection(ENERGY_AD_DAILY).doc(energyAdDailyId(identityKey, day));
      const globalRef = this.firestore.collection(ENERGY_AD_DAILY_GLOBAL).doc(day);
      const personalSnap = await tx.get(personalRef);
      const globalSnap = await tx.get(globalRef);
      const personal = parseDailyCounter(personalSnap.exists ? personalSnap.data() : null, { day, identityKey });
      const globalCounter = parseDailyCounter(globalSnap.exists ? globalSnap.data() : null, { day });
      const from =reservationBucket(attempt.startExpiresAtMs);
      const to = reservationBucket(attempt.acceptUntilMs);
      // Inside the start window the start bucket is active and must hold this slot.
      if (!reservationActive(from, nowMs)) throw new EnergyAdError('attempt_expired');
      if ((personal.reservations.get(from) ?? 0) < 1 || (globalCounter.reservations.get(from) ?? 0) < 1) {
        throw new EnergyAdError('corrupt_state');
      }
      const move = (counter: EnergyAdDailyCounter) => {
        const left = (counter.reservations.get(from) ?? 0) - 1;
        if (left > 0) counter.reservations.set(from, left);
        else counter.reservations.delete(from);
        counter.reservations.set(to, (counter.reservations.get(to) ?? 0) + 1);
      };
      move(personal);
      move(globalCounter);
      // Moving a reservation keeps count + active reservations unchanged (defensive re-check).
      if (personal.count + activeReservations(personal, nowMs) > policy.caps.perUserDaily) throw new EnergyAdError('daily_cap_reached');
      if (globalCounter.count + activeReservations(globalCounter, nowMs) > policy.caps.globalDaily) throw new EnergyAdError('global_cap_reached');
      const started: EnergyAdAttemptDoc = { ...attempt, startedAtMs: nowMs };
      if (attemptReservationBucket(started) !== to) throw new EnergyAdError('corrupt_state');
      // ---- writes (no read below this line)
      tx.set(ref, { ...started });
      tx.set(personalRef, serializeDailyCounter(personal, { day, identityKey, nowMs }));
      tx.set(globalRef, serializeDailyCounter(globalCounter, { day, nowMs }));
      return Object.freeze({ attemptId, startedAtMs: nowMs, acceptUntilMs: attempt.acceptUntilMs, alreadyStarted: false });
    });
  }

  /**
   * Releases an uncredited attempt's reserved slot when the ad failed to load,
   * was blocked, or was dismissed before reward. Never releases a credited slot
   * and never increases any cap.
   */
  async cancel(identityKey: string, attemptId: string): Promise<CancelledEnergyAdAttempt> {
    if (typeof identityKey !== 'string' || identityKey.length === 0 || identityKey.length > MAX_IDENTITY_KEY_LENGTH
      || identityKey.trim() !== identityKey || identityKey.includes('\0')) {
      throw new EnergyAdError('invalid_input');
    }
    if (typeof attemptId !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(attemptId)) throw new EnergyAdError('attempt_not_found');
    const policy = this.policy;
    return runLedgerTransaction(this.firestore, async (tx): Promise<CancelledEnergyAdAttempt> => {
      const nowMs = toEpochMs(this.clock.now());
      await assertNoDeletionBarrier(tx, this.firestore, identityKey);
      const ref = this.attemptRef(attemptId);
      const snap = await tx.get(ref);
      if (!snap.exists) throw new EnergyAdError('attempt_not_found');
      const attempt = parseEnergyAdAttempt(snap.data(), attemptId);
      if (attempt.identityKey !== identityKey) throw new EnergyAdError('owner_mismatch');
      if (attempt.ledgerTarget !== policy.ledgerTarget) throw new EnergyAdError('environment_mismatch');
      if (attempt.consumedAtMs !== null) {
        return Object.freeze({ attemptId, released: false, alreadyCredited: true });
      }
      if (attempt.cancelledAtMs != null) {
        return Object.freeze({ attemptId, released: true, alreadyCredited: false });
      }
      const day = attempt.day;
      const personalRef = this.firestore.collection(ENERGY_AD_DAILY).doc(energyAdDailyId(identityKey, day));
      const globalRef = this.firestore.collection(ENERGY_AD_DAILY_GLOBAL).doc(day);
      const personalSnap = await tx.get(personalRef);
      const globalSnap = await tx.get(globalRef);
      const personal = parseDailyCounter(personalSnap.exists ? personalSnap.data() : null, { day, identityKey });
      const globalCounter = parseDailyCounter(globalSnap.exists ? globalSnap.data() : null, { day });
      const bucket = attemptReservationBucket(attempt);
      if (reservationActive(bucket, nowMs)) {
        const release = (counter: EnergyAdDailyCounter) => {
          const left = (counter.reservations.get(bucket) ?? 0) - 1;
          if (left > 0) counter.reservations.set(bucket, left);
          else counter.reservations.delete(bucket);
        };
        release(personal);
        release(globalCounter);
      }
      tx.set(ref, { ...attempt, cancelledAtMs: nowMs });
      tx.set(personalRef, serializeDailyCounter(personal, { day, identityKey, nowMs }));
      tx.set(globalRef, serializeDailyCounter(globalCounter, { day, nowMs }));
      return Object.freeze({ attemptId, released: true, alreadyCredited: false });
    });
  }

  /** Read-only server daily ad status for `identityKey` (credited vs pending vs available). */
  async dailyStatus(identityKey: string): Promise<EnergyAdDailyStatus> {
    const now = this.clock.now();
    const nowMs = toEpochMs(now);
    const day = serverDay(now);
    const [personalSnap, globalSnap] = await Promise.all([
      this.firestore.collection(ENERGY_AD_DAILY).doc(energyAdDailyId(identityKey, day)).get(),
      this.firestore.collection(ENERGY_AD_DAILY_GLOBAL).doc(day).get(),
    ]);
    const personal = parseDailyCounter(personalSnap.exists ? personalSnap.data() : null, { day, identityKey });
    const globalCounter = parseDailyCounter(globalSnap.exists ? globalSnap.data() : null, { day });
    const dailyCredited = personal.count >= this.policy.caps.perUserDaily;
    const pendingVerification = !dailyCredited && activeReservations(personal, nowMs) > 0;
    const globalCapReached = globalCounter.count + activeReservations(globalCounter, nowMs) >= this.policy.caps.globalDaily;
    const status: EnergyAdDailyStatusKind = dailyCredited
      ? 'daily_limit'
      : pendingVerification
      ? 'pending_verification'
      : globalCapReached
      ? 'daily_limit'
      : 'available';
    return Object.freeze({ status, dailyCredited, pendingVerification, globalCapReached });
  }

  /** SSV boundary reader: `{ id, identityKey, consumed }` or null (never trusted for the credit). */
  async load(attemptId: string): Promise<{ id: string; identityKey: string; consumed: boolean } | null> {
    if (typeof attemptId !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(attemptId)) return null;
    const snap = await this.attemptRef(attemptId).get();
    if (!snap.exists) return null;
    let doc: EnergyAdAttemptDoc;
    try {
      doc = parseEnergyAdAttempt(snap.data(), attemptId);
    } catch {
      return null;
    }
    return { id: doc.attemptId, identityKey: doc.identityKey, consumed: doc.consumedAtMs !== null };
  }

  /** Plain read of a parsed attempt (null when absent); corrupt → throws `corrupt_state`. */
  async read(attemptId: string): Promise<EnergyAdAttemptDoc | null> {
    if (typeof attemptId !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(attemptId)) return null;
    const snap = await this.attemptRef(attemptId).get();
    return snap.exists ? parseEnergyAdAttempt(snap.data(), attemptId) : null;
  }

  private attemptRef(attemptId: string): FirestoreDocRefLike {
    return this.firestore.collection(ENERGY_AD_ATTEMPTS).doc(attemptId);
  }
}
