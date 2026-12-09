/**
 * D-209 — rewarded-ad energy credit (LOCAL INFRASTRUCTURE ONLY; no route).
 *
 * Order of checks:
 *  1. SSV boundary (`verifiers/ssv-energy-verifier.ts`, injected as an
 *     `SsvEnergyVerifier`): AdMob signature with the Google verification key
 *     (`key_id`), signed `transaction_id` / `ad_unit`, the HMAC claim
 *     (`EnergyAdClaims`: purpose `energy`, owner, attempt, expiry), the
 *     attempt record (owner = claim owner, unconsumed) and the catalog amount
 *     for the signed ad unit. `reward_amount` / `reward_item` are never read.
 *     Signature / key / claim not verifiable → fail closed, nothing is read
 *     or written in Firestore.
 *  2. ONE `runLedgerTransaction` (all reads, then all writes):
 *       reads  — deletion barrier, attempt, personal day counter, global day
 *                counter, ledger `prepareCreditWithin` (barrier, lot,
 *                aliases, balance);
 *       checks — attempt exists, purpose energy, owner = verified identity,
 *                ad unit = signed ad unit and authorised, catalog version and
 *                ledger target = this process, not expired, not consumed,
 *                amount = this process' catalog, ceilings not reached, the
 *                ad event (`transaction_id`) did not fund another attempt;
 *       writes — attempt consumed (`consumedAtMs`, `lotId`), personal and
 *                global counters: reservation → count, ledger lot / alias /
 *                balance / event.
 *     Attempt consumption, the daily ceilings and the energy credit therefore
 *     commit or fail TOGETHER in one Firestore transaction. Any rejection or
 *     error before the commit writes nothing.
 *
 * D-210 — delayed callbacks. Time is the SERVER clock only (`nowMs` of the
 * transaction vs the attempt's server-issued `acceptUntilMs`); the provider
 * `timestamp` is never read. A signed callback arriving after the start
 * window but within the acceptance window is credited; after it →
 * `attempt_expired` (the claim `exp` equals `acceptUntilMs`, so the boundary
 * already answers `claim_unverified`). The counters used are those of the
 * attempt's server ISSUE day, so a callback after midnight counts for the
 * issue day and never consumes the next day's ceiling. The slot was reserved
 * at issue, so a delayed callback is not lost because the ceiling filled up
 * meanwhile; the ceiling itself is re-checked here (count + active
 * reservations <= cap) and is never exceeded.
 *
 * D-211 — two-stage slot: the slot is held by the START bucket until the
 * owner's start-ack moves it to the acceptance bucket. A started attempt is
 * credited from its held slot up to `acceptUntilMs` (no loss). An attempt
 * that was never started and whose start reservation lapsed is credited only
 * when one more unit still fits both ceilings; otherwise it is refused
 * (`daily_cap_reached` / `global_cap_reached`) and nothing is written.
 *
 * Replays: the same ad event with the same (already consumed) attempt →
 * `{ ok: true, alreadyCredited: true }` (idempotent; nothing written — the
 * provider may stop retrying); a different ad event on a consumed attempt →
 * `attempt_consumed`; the same ad event with another attempt of the same
 * identity → `duplicate_ad_event`; with another identity →
 * `source_owned_by_other` (ledger lot / alias). Nothing is written in any of
 * these cases.
 *
 * Logging: nothing here logs; the raw SSV URL, signature, claim and secret are
 * never stored (the ledger stores only hashes of the canonical reference).
 */
import { assertNoDeletionBarrier, findAccountDeletedError } from '../../account/deletion-barrier.js';
import type { FirestoreLike } from '../../billing/entitlement-repository.js';
import { toEpochMs, type ServerClock } from '../../reading/clock.js';
import { runLedgerTransaction } from '../../reading/reading-transaction.js';
import type { FirestoreEnergyLedger } from '../energy-ledger.js';
import { EnergyLedgerError } from '../energy-ledger-errors.js';
import { lotIdFor, MAX_SOURCE_REF_LENGTH } from '../energy-ledger-model.js';
import { isIssuedEnergySource, type EnergySourceDecision, type VerifiedEnergySource } from '../energy-source.js';
import type { SsvConsumedAttemptReplay, SsvEnergyRequest } from '../verifiers/ssv-energy-verifier.js';
import {
  activeReservations,
  attemptReservationBucket,
  catalogAmountFor,
  ENERGY_AD_DAILY,
  ENERGY_AD_DAILY_GLOBAL,
  EnergyAdError,
  energyAdDailyId,
  parseDailyCounter,
  reservationActive,
  resolveEnergyAdPolicy,
  serializeDailyCounter,
  type EnergyAdPolicy,
  type EnergyAdPolicyDisabledReason,
  type EnergyAdPolicyInput,
} from './energy-ad-caps.js';
import { ENERGY_AD_ATTEMPT_ID, ENERGY_AD_PURPOSE } from './energy-ad-claim.js';
import { ENERGY_AD_ATTEMPTS, EnergyAdAttemptStore, parseEnergyAdAttempt } from './energy-ad-attempts.js';

/**
 * The SSV boundary as seen here: a decision, plus (D-210) the verified
 * identifiers of a callback whose attempt is already consumed.
 */
export interface EnergyAdSsvBoundary {
  verify(request: SsvEnergyRequest): Promise<{ decision: EnergySourceDecision; consumedReplay?: SsvConsumedAttemptReplay }>;
}

/** The ledger slice used here (the tx must belong to the same Firestore client). */
export type EnergyAdLedger = Pick<FirestoreEnergyLedger, 'prepareCreditWithin'>;

export type EnergyAdCreditResult =
  | { ok: true; lotId: string; amount: number; attemptId: string }
  /** D-210: the same ad event already funded this attempt; nothing written (idempotent success). */
  | { ok: true; alreadyCredited: true; lotId: string; attemptId: string }
  | { ok: false; reason: string };

/**
 * Ledger lot id of the replayed ad event's source reference (null when
 * malformed). Bound: provider prefix + NUL + a cleaned transaction id.
 */
function adEventLotId(sourceRef: unknown): string | null {
  if (typeof sourceRef !== 'string' || sourceRef.length === 0 || sourceRef.length > MAX_SOURCE_REF_LENGTH + 16) return null;
  return lotIdFor('ad_reward', sourceRef);
}

export class EnergyAdCreditService {
  constructor(
    private readonly firestore: FirestoreLike,
    private readonly ledger: EnergyAdLedger,
    private readonly clock: ServerClock,
    private readonly policy: EnergyAdPolicy,
  ) {}

  /** Full path: SSV boundary decision, then the single credit transaction. */
  async creditFromSsv(boundary: EnergyAdSsvBoundary, request: SsvEnergyRequest): Promise<EnergyAdCreditResult> {
    let decision: EnergySourceDecision;
    let replay: SsvConsumedAttemptReplay | undefined;
    try {
      const verified = await boundary.verify(request);
      decision = verified.decision;
      replay = verified.consumedReplay;
    } catch {
      return { ok: false, reason: 'unavailable' };
    }
    if ('ok' in decision) return this.creditVerified(decision.ok);
    if ('rejected' in decision && decision.reason === 'attempt_consumed' && replay) return this.replayOutcome(replay);
    return { ok: false, reason: decision.reason };
  }

  /**
   * D-210 — a verified callback on a consumed attempt: READ ONLY. Idempotent
   * success when this exact ad event funded this attempt of this identity;
   * `attempt_consumed` otherwise. Never writes.
   */
  private async replayOutcome(replay: SsvConsumedAttemptReplay): Promise<EnergyAdCreditResult> {
    const attemptId = replay?.attemptId;
    const lotId = adEventLotId(replay?.sourceRef);
    if (typeof attemptId !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(attemptId) || !lotId) {
      return { ok: false, reason: 'attempt_consumed' };
    }
    let attempt: Awaited<ReturnType<EnergyAdAttemptStore['read']>>;
    try {
      attempt = await new EnergyAdAttemptStore(this.firestore, this.clock, this.policy).read(attemptId);
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
    if (attempt && attempt.identityKey === replay.identityKey && attempt.consumedAtMs !== null && attempt.lotId === lotId) {
      return { ok: true, alreadyCredited: true, lotId, attemptId };
    }
    return { ok: false, reason: 'attempt_consumed' };
  }

  /** One transaction: attempt consumption + ceilings + ledger credit. */
  async creditVerified(source: VerifiedEnergySource): Promise<EnergyAdCreditResult> {
    if (!isIssuedEnergySource(source) || source.kind !== 'ad_ssv' || source.ledgerSource !== 'ad_reward') {
      return { ok: false, reason: 'invalid_source' };
    }
    if (source.replayOnly !== false || source.aliasRefs.length !== 1) return { ok: false, reason: 'invalid_source' };
    const attemptId = source.aliasRefs[0];
    if (typeof attemptId !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(attemptId)) return { ok: false, reason: 'attempt_not_found' };
    const identityKey = source.identityKey;
    const adUnitId = source.catalogKey;
    const policy = this.policy;
    try {
      return await runLedgerTransaction(this.firestore, async (tx): Promise<EnergyAdCreditResult> => {
        // Server time only; the provider timestamp never enters this decision.
        const nowMs = toEpochMs(this.clock.now());
        const expectedLotId = lotIdFor('ad_reward', source.sourceRef);
        // ---- reads
        await assertNoDeletionBarrier(tx, this.firestore, identityKey);
        const attemptRef = this.firestore.collection(ENERGY_AD_ATTEMPTS).doc(attemptId);
        const attemptSnap = await tx.get(attemptRef);
        if (!attemptSnap.exists) throw new EnergyAdError('attempt_not_found');
        const attempt = parseEnergyAdAttempt(attemptSnap.data(), attemptId);
        if (attempt.purpose !== ENERGY_AD_PURPOSE) throw new EnergyAdError('corrupt_state');
        if (attempt.identityKey !== identityKey) throw new EnergyAdError('owner_mismatch');
        if (attempt.consumedAtMs !== null) {
          // Same ad event already funded this attempt: idempotent success, nothing written.
          if (attempt.lotId === expectedLotId) return { ok: true, alreadyCredited: true, lotId: expectedLotId, attemptId };
          throw new EnergyAdError('attempt_consumed');
        }
        if (nowMs > attempt.acceptUntilMs) throw new EnergyAdError('attempt_expired');
        if (attempt.adUnitId !== adUnitId || !policy.adUnitIds.has(adUnitId)) throw new EnergyAdError('unit_mismatch');
        if (attempt.ledgerTarget !== policy.ledgerTarget) throw new EnergyAdError('environment_mismatch');
        if (attempt.catalogVersion !== policy.catalogVersion) throw new EnergyAdError('catalog_mismatch');
        if (catalogAmountFor(policy.catalog, adUnitId) !== source.amount) throw new EnergyAdError('catalog_mismatch');
        // Counters of the attempt's server ISSUE day (not the callback day).
        const day = attempt.day;
        const personalRef = this.firestore.collection(ENERGY_AD_DAILY).doc(energyAdDailyId(identityKey, day));
        const globalRef = this.firestore.collection(ENERGY_AD_DAILY_GLOBAL).doc(day);
        const personalSnap = await tx.get(personalRef);
        const globalSnap = await tx.get(globalRef);
        const personal = parseDailyCounter(personalSnap.exists ? personalSnap.data() : null, { day, identityKey });
        const globalDay = parseDailyCounter(globalSnap.exists ? globalSnap.data() : null, { day });
        // D-211: started → acceptance bucket; not started → start bucket.
        // A cancelled attempt already released its reservation; treat as unheld.
        const bucket = attemptReservationBucket(attempt);
        const held = attempt.cancelledAtMs == null && reservationActive(bucket, nowMs);
        if (held) {
          // The attempt still holds its slot: it must be recorded in both counters.
          if ((personal.reservations.get(bucket) ?? 0) < 1 || (globalDay.reservations.get(bucket) ?? 0) < 1) {
            throw new EnergyAdError('corrupt_state');
          }
          // Authoritative ceiling: after moving this reservation to the count,
          // count + active reservations is unchanged and must stay <= cap.
          if (personal.count + activeReservations(personal, nowMs) > policy.caps.perUserDaily) throw new EnergyAdError('daily_cap_reached');
          if (globalDay.count + activeReservations(globalDay, nowMs) > policy.caps.globalDaily) throw new EnergyAdError('global_cap_reached');
        } else {
          // A started (non-cancelled) attempt keeps its slot until acceptUntilMs (checked above).
          if (attempt.startedAtMs !== null && attempt.cancelledAtMs == null) throw new EnergyAdError('corrupt_state');
          // D-211: never started (or cancelled) and reservation released →
          // credited only if one more unit still fits BOTH ceilings now.
          if (personal.count + activeReservations(personal, nowMs) + 1 > policy.caps.perUserDaily) throw new EnergyAdError('daily_cap_reached');
          if (globalDay.count + activeReservations(globalDay, nowMs) + 1 > policy.caps.globalDaily) throw new EnergyAdError('global_cap_reached');
        }
        const credit = await this.ledger.prepareCreditWithin(tx, source);
        // The ad event already funded a lot of this identity through another attempt.
        if (!credit.result.created) throw new EnergyAdError('duplicate_ad_event');
        const lotId = credit.result.lotId;
        if (lotId !== expectedLotId) throw new EnergyAdError('corrupt_state');
        const release = (counter: typeof personal) => {
          if (held) {
            const left = (counter.reservations.get(bucket) ?? 0) - 1;
            if (left > 0) counter.reservations.set(bucket, left);
            else counter.reservations.delete(bucket);
          }
          counter.count += 1;
        };
        release(personal);
        release(globalDay);
        // ---- writes (no read below this line)
        tx.set(attemptRef, { ...attempt, consumedAtMs: nowMs, lotId });
        tx.set(personalRef, serializeDailyCounter(personal, { day, identityKey, nowMs }));
        tx.set(globalRef, serializeDailyCounter(globalDay, { day, nowMs }));
        credit.apply();
        return { ok: true, lotId, amount: source.amount, attemptId };
      });
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
  }
}

function failureReason(error: unknown): string {
  if (error instanceof EnergyAdError) return error.code;
  if (error instanceof EnergyLedgerError) return error.code;
  if (findAccountDeletedError(error)) return 'account_deleted';
  return 'unavailable';
}

export type EnergyAdRewardsDeps = {
  /** The shared durable Firestore client (null → disabled). */
  firestore: FirestoreLike | null;
  /** Ledger built on that same client (null → disabled). */
  ledger: EnergyAdLedger | null;
  clock: ServerClock;
  policy: EnergyAdPolicyInput | null | undefined;
};

export type EnergyAdRewards =
  | Readonly<{ enabled: true; attempts: EnergyAdAttemptStore; credit: EnergyAdCreditService; policy: EnergyAdPolicy }>
  | Readonly<{ enabled: false; reason: EnergyAdPolicyDisabledReason | 'store_unconfigured' }>;

/**
 * Builds the attempt store + credit service only when EVERY mandatory
 * parameter is present (claim secret, authorised units, catalog amounts,
 * catalog version, ledger target, both ceilings, D-210 start and callback
 * acceptance windows) and a durable store exists.
 * Otherwise energy from ads stays disabled. Not called by any route / startup.
 */
export function createEnergyAdRewards(deps: EnergyAdRewardsDeps): EnergyAdRewards {
  if (!deps?.firestore || !deps.ledger) return Object.freeze({ enabled: false as const, reason: 'store_unconfigured' as const });
  const resolved = resolveEnergyAdPolicy(deps.policy);
  if (!resolved.enabled) return Object.freeze({ enabled: false as const, reason: resolved.reason });
  return Object.freeze({
    enabled: true as const,
    attempts: new EnergyAdAttemptStore(deps.firestore, deps.clock, resolved.policy),
    credit: new EnergyAdCreditService(deps.firestore, deps.ledger, deps.clock, resolved.policy),
    policy: resolved.policy,
  });
}
