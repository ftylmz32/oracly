/**
 * D-205 — central, server-authoritative energy ledger (internal module).
 *
 * Not routed and not wired to any economy flow yet. The production client is
 * only ever the shared `durableFirestoreFor(config)` instance, passed in by
 * the caller as `FirestoreLike`; this module never constructs an SDK client.
 *
 * Every mutation is ONE `runLedgerTransaction`:
 *   deletion barrier → all reads → all writes.
 * Every mutation reads AND rewrites the owner's balance document
 * (`version + 1`), so two concurrent spends of one owner always conflict on
 * that document and Firestore re-runs the loser against the committed state.
 * There is no write path that does not touch the balance document.
 *
 * Amounts are integer energy units, decided by trusted server code (a verified
 * purchase / verified ad reward / a reading cost table). A client can never
 * choose a credited amount: no HTTP surface exists, and future routes must
 * derive `amount` server-side.
 *
 * D-206 — `credit` takes only a `VerifiedEnergySource` minted by
 * `energy-source.ts` (run-time checked); the source reference and the amount
 * are derived from that object, never from caller fields. Secondary store /
 * SSV ids (`aliasRefs`) are pinned in `energySourceAliases` inside the same
 * transaction, so one store event can never fund two lots.
 */
import { assertNoDeletionBarrier, AccountDeletedError, hasDeletionBarrier } from '../account/deletion-barrier.js';
import type {
  FirestoreDocRefLike,
  FirestoreLike,
  FirestoreTransactionLike,
} from '../billing/entitlement-repository.js';
import { runLedgerTransaction } from '../reading/reading-transaction.js';
import { toEpochMs, type ServerClock } from '../reading/clock.js';
import { corrupt, EnergyLedgerError, toLedgerFailure } from './energy-ledger-errors.js';
import {
  aliasIdFor,
  balanceId,
  ENERGY_BALANCES,
  ENERGY_CONSUMPTION_PRIORITY,
  ENERGY_EVENTS,
  ENERGY_LOTS,
  ENERGY_RESERVATIONS,
  ENERGY_REVOKED_SOURCES,
  ENERGY_SOURCE_ALIASES,
  eventIdFor,
  lotIdFor,
  MAX_ALLOCATIONS_PER_RESERVATION,
  MAX_OPEN_LOTS,
  parseAlias,
  parseBalance,
  parseLot,
  parseReservation,
  requireAmount,
  requireCanonicalRef,
  requireIdentityKey,
  requireOperationId,
  requireReservationId,
  requireSource,
  reservationIdFor,
  reservationParamsHash,
  sourceRefHashFor,
  storedLotOwner,
  withOpenLot,
  openLotEntryOf,
  type Allocation,
  type BalanceDoc,
  type EnergyEventAction,
  type EnergySource,
  type LotDoc,
  type ReservationDoc,
  type ReservationState,
} from './energy-ledger-model.js';
import { verifyEnergyInvariants, type EnergyInvariantReport } from './energy-ledger-audit.js';
import { isIssuedEnergySource, type VerifiedEnergySource } from './energy-source.js';

export type ReserveEnergyInput = { identityKey: string; operationId: string; amount: number };
export type SettleEnergyInput = { identityKey: string; reservationId: string };

export type CreditResult = { lotId: string; created: boolean };
export type ReserveResult = { reservationId: string; state: ReservationState; replayed: boolean };
export type SettleResult = { reservationId: string; state: ReservationState; replayed: boolean };
export type EnergyBalanceView = { available: number; reserved: number; version: number };

/**
 * D-210 — revocation of UNUSED energy of one purchase lot (store refund).
 * `revocationId` is a 64-hex id chosen by the refund processor (event id).
 */
export type RevokeUnusedInput = { identityKey: string; lotId: string; revocationId: string };
/**
 * Lot counters AFTER the revocation: `revokedNow` = units taken from
 * `remaining` now; `reserved` = share held by in-flight spends (marked
 * `pendingRevocation`: released → revoked, committed → spent).
 */
export type RevokeUnusedResult = {
  lotId: string;
  revokedNow: number;
  remaining: number;
  reserved: number;
  committed: number;
  pendingRevocation: boolean;
};

const HEX64_ID = /^[a-f0-9]{64}$/;

/**
 * D-207 — a validated, not yet written ledger mutation: `result` is what the
 * public method would return, `apply()` performs its writes on the same
 * transaction (at most once; a second call is refused).
 */
export type PreparedEnergyMutation<T> = { readonly result: T; apply(): void };

type CheckedReserveInput = { identityKey: string; operationId: string; amount: number };
type CheckedCreditSource = {
  identityKey: string;
  source: EnergySource;
  sourceRef: string;
  amount: number;
  kind: VerifiedEnergySource['kind'];
  replayOnly: boolean;
  lotId: string;
  aliasIds: string[];
};

/** D-206 / D-209 — run-time proof of origin + field checks (before any transaction). */
function checkCreditSource(verified: VerifiedEnergySource): CheckedCreditSource {
  // Only objects minted by energy-source.ts pass.
  if (!isIssuedEnergySource(verified)) throw new EnergyLedgerError('invalid_source');
  const identityKey = requireIdentityKey(verified.identityKey);
  const source = requireSource(verified.ledgerSource);
  const sourceRef = requireCanonicalRef(verified.sourceRef);
  const amount = requireAmount(verified.amount);
  const kind = verified.kind;
  const replayOnly = verified.replayOnly === true;
  const lotId = lotIdFor(source, sourceRef);
  const aliasIds = [...new Set(verified.aliasRefs.map((ref) => aliasIdFor(kind, requireCanonicalRef(ref))))];
  return { identityKey, source, sourceRef, amount, kind, replayOnly, lotId, aliasIds };
}
type CheckedSettleInput = { identityKey: string; reservationId: string };

function checkReserveInput(input: ReserveEnergyInput): CheckedReserveInput {
  const identityKey = requireIdentityKey(input?.identityKey);
  const operationId = requireOperationId(input.operationId);
  const amount = requireAmount(input.amount);
  return { identityKey, operationId, amount };
}

function checkSettleInput(input: SettleEnergyInput): CheckedSettleInput {
  const identityKey = requireIdentityKey(input?.identityKey);
  const reservationId = requireReservationId(input.reservationId);
  return { identityKey, reservationId };
}

function prepared<T>(result: T, write: () => void): PreparedEnergyMutation<T> {
  let applied = false;
  return Object.freeze({
    result,
    apply(): void {
      if (applied) throw corrupt();
      applied = true;
      write();
    },
  });
}

export interface EnergyLedger {
  readonly mode: 'enforced' | 'fail_closed';
  /** D-206 — only a `VerifiedEnergySource` minted by `energy-source.ts` is accepted. */
  credit(source: VerifiedEnergySource): Promise<CreditResult>;
  reserve(input: ReserveEnergyInput): Promise<ReserveResult>;
  commit(input: SettleEnergyInput): Promise<SettleResult>;
  release(input: SettleEnergyInput): Promise<SettleResult>;
  getBalance(identityKey: string): Promise<EnergyBalanceView>;
  verifyInvariants(identityKey: string, known?: { lotIds?: string[]; reservationIds?: string[] }): Promise<EnergyInvariantReport>;
}

/** Used when no durable Firestore exists: every call fails closed. */
export const failClosedEnergyLedger: EnergyLedger = Object.freeze({
  mode: 'fail_closed' as const,
  async credit(): Promise<CreditResult> { throw new EnergyLedgerError('unavailable'); },
  async reserve(): Promise<ReserveResult> { throw new EnergyLedgerError('unavailable'); },
  async commit(): Promise<SettleResult> { throw new EnergyLedgerError('unavailable'); },
  async release(): Promise<SettleResult> { throw new EnergyLedgerError('unavailable'); },
  async getBalance(): Promise<EnergyBalanceView> { throw new EnergyLedgerError('unavailable'); },
  async verifyInvariants(): Promise<EnergyInvariantReport> { throw new EnergyLedgerError('unavailable'); },
});

/** `firestore` must be the shared `durableFirestoreFor(config)` client (or null). */
export function createEnergyLedger(firestore: FirestoreLike | null, clock: ServerClock): EnergyLedger {
  return firestore ? new FirestoreEnergyLedger(firestore, clock) : failClosedEnergyLedger;
}

export class FirestoreEnergyLedger implements EnergyLedger {
  readonly mode = 'enforced' as const;

  constructor(
    private readonly firestore: FirestoreLike,
    private readonly clock: ServerClock,
  ) {}

  async credit(verified: VerifiedEnergySource): Promise<CreditResult> {
    const checked = checkCreditSource(verified);
    return this.run(async (tx) => {
      const prepared = await this.prepareCreditChecked(tx, checked);
      prepared.apply();
      return prepared.result;
    });
  }

  /**
   * D-209 — the read phase of `credit` inside a caller-owned transaction (the
   * rewarded-ad energy credit). Same contract as `prepareReserveWithin`: it
   * only READS (deletion barrier, lot, aliases, balance) and validates; every
   * write is deferred into `apply()`. A replay of an existing lot of the same
   * owner returns `created: false` with a no-op `apply`. The source check runs
   * first (only `energy-source.ts`-minted objects pass).
   * `tx` must belong to the SAME Firestore client this ledger was built with.
   */
  async prepareCreditWithin(
    tx: FirestoreTransactionLike,
    verified: VerifiedEnergySource,
  ): Promise<PreparedEnergyMutation<CreditResult>> {
    return this.prepareCreditChecked(tx, checkCreditSource(verified));
  }

  private async prepareCreditChecked(
    tx: FirestoreTransactionLike,
    { identityKey, source, sourceRef, amount, kind, replayOnly, lotId, aliasIds }: CheckedCreditSource,
  ): Promise<PreparedEnergyMutation<CreditResult>> {
    await assertNoDeletionBarrier(tx, this.firestore, identityKey);
    const lotSnap = await tx.get(this.lotRef(lotId));
    const aliasTargets: Array<string | null> = [];
    for (const aliasId of aliasIds) {
      const snap = await tx.get(this.aliasRef(aliasId));
      aliasTargets.push(snap.exists ? parseAlias(snap.data()).lotId : null);
    }
    if (lotSnap.exists) {
      const raw = lotSnap.data();
      // An owner-less shell (deleted account) is never funded again.
      if (storedLotOwner(raw, lotId) !== identityKey) throw new EnergyLedgerError('source_owned_by_other');
      const lot = parseLot(raw, lotId, identityKey);
      if (lot.source !== source || lot.amount !== amount) throw new EnergyLedgerError('replay_mismatch');
      if (aliasTargets.some((target) => target !== null && target !== lotId)) {
        throw new EnergyLedgerError('source_alias_conflict');
      }
      return prepared({ lotId, created: false }, () => {});
    }
    // A pointer to this very lot without the lot itself cannot happen.
    if (aliasTargets.some((target) => target === lotId)) throw corrupt();
    if (aliasTargets.some((target) => target !== null)) throw new EnergyLedgerError('source_alias_conflict');
    if (replayOnly) throw new EnergyLedgerError('already_consumed');
    // D-210 (R-7): a purchase refunded BEFORE its delivery left an
    // identity-free tombstone; it is never funded afterwards.
    if (source === 'purchase' && (await tx.get(this.revokedSourceRef(lotId))).exists) {
      throw new EnergyLedgerError('source_revoked');
    }
    const balance = await this.readBalance(tx, identityKey);
    const now = this.now();
    const lot: LotDoc = {
      schemaVersion: 2, lotId, identityKey, ownerRemoved: false, source,
      sourceRefHash: sourceRefHashFor(source, sourceRef),
      amount, remaining: amount, reserved: 0, committed: 0, revoked: 0, forfeited: 0,
      createdAtMs: now, updatedAtMs: now, expiresAtMs: null, pendingRevocation: false,
    };
    const available = balance.available + amount;
    if (!Number.isSafeInteger(available + balance.reserved)) throw new EnergyLedgerError('capacity_exceeded');
    const openLots = withOpenLot(balance.openLots, openLotEntryOf(lot));
    if (openLots.length > MAX_OPEN_LOTS) throw new EnergyLedgerError('capacity_exceeded');
    // Validated before any write (no write may leave an invalid balance).
    const next = this.nextBalance(balance, { available, openLots }, now);
    return prepared({ lotId, created: true }, () => {
      tx.set(this.lotRef(lotId), { ...lot });
      for (const aliasId of aliasIds) {
        tx.set(this.aliasRef(aliasId), { schemaVersion: 1, lotId, kind, createdAtMs: now });
      }
      this.setBalance(tx, next);
      this.writeEvent(tx, lotId, 'credit', { identityKey, lotId, amount, source, balanceVersionAfter: next.version, atMs: now });
    });
  }

  async reserve(input: ReserveEnergyInput): Promise<ReserveResult> {
    const checked = checkReserveInput(input);
    return this.run(async (tx) => {
      const prepared = await this.prepareReserveChecked(tx, checked);
      prepared.apply();
      return prepared.result;
    });
  }

  commit(input: SettleEnergyInput): Promise<SettleResult> {
    return this.settle(input, 'commit');
  }

  release(input: SettleEnergyInput): Promise<SettleResult> {
    return this.settle(input, 'release');
  }

  /**
   * D-207 — the read phase of `reserve` inside a caller-owned transaction
   * (the spend orchestrator). It only READS (deletion barrier, reservation,
   * balance, lots) and validates; every write is deferred into `apply()`,
   * which the caller runs once, after all of its own reads, only if energy is
   * the chosen spend source. A replay returns a no-op `apply`. Errors are the
   * ledger's typed errors; the caller's transaction runner maps store errors.
   * `tx` must belong to the SAME Firestore client this ledger was built with.
   */
  async prepareReserveWithin(
    tx: FirestoreTransactionLike,
    input: ReserveEnergyInput,
  ): Promise<PreparedEnergyMutation<ReserveResult>> {
    return this.prepareReserveChecked(tx, checkReserveInput(input));
  }

  /** D-207 — the read phase of `commit` / `release` (same contract as `prepareReserveWithin`). */
  async prepareSettleWithin(
    tx: FirestoreTransactionLike,
    input: SettleEnergyInput,
    action: 'commit' | 'release',
  ): Promise<PreparedEnergyMutation<SettleResult>> {
    if (action !== 'commit' && action !== 'release') throw new EnergyLedgerError('invalid_input');
    return this.prepareSettleChecked(tx, checkSettleInput(input), action);
  }

  private async settle(input: SettleEnergyInput, action: 'commit' | 'release'): Promise<SettleResult> {
    const checked = checkSettleInput(input);
    return this.run(async (tx) => {
      const prepared = await this.prepareSettleChecked(tx, checked, action);
      prepared.apply();
      return prepared.result;
    });
  }

  private async prepareReserveChecked(
    tx: FirestoreTransactionLike,
    { identityKey, operationId, amount }: CheckedReserveInput,
  ): Promise<PreparedEnergyMutation<ReserveResult>> {
    const reservationId = reservationIdFor(identityKey, operationId);
    const paramsHash = reservationParamsHash(identityKey, operationId, amount);
    await assertNoDeletionBarrier(tx, this.firestore, identityKey);
    const resSnap = await tx.get(this.reservationRef(reservationId));
    if (resSnap.exists) {
      const existing = parseReservation(resSnap.data(), reservationId, identityKey);
      if (existing.paramsHash !== paramsHash) throw new EnergyLedgerError('replay_mismatch');
      return prepared({ reservationId, state: existing.state, replayed: true }, () => {});
    }
    const balance = await this.readBalance(tx, identityKey);
    if (balance.available < amount) throw new EnergyLedgerError('insufficient_energy');
    const allocations: Allocation[] = [];
    const touched: LotDoc[] = [];
    let needed = amount;
    for (const entry of balance.openLots) {
      if (needed === 0) break;
      const lot = parseLot((await tx.get(this.lotRef(entry.lotId))).data(), entry.lotId, identityKey);
      if (lot.source !== entry.source) throw corrupt();
      // D-210: a refunded lot whose reserved share is still in flight is never
      // reserved from again (it holds no `remaining`); the owner's other lots stay usable.
      if (lot.pendingRevocation || lot.remaining === 0) continue;
      if (allocations.length === MAX_ALLOCATIONS_PER_RESERVATION) throw new EnergyLedgerError('capacity_exceeded');
      const take = Math.min(lot.remaining, needed);
      allocations.push({ lotId: lot.lotId, amount: take });
      touched.push(lot);
      needed -= take;
    }
    // The balance claimed enough energy but its open lots do not hold it.
    if (needed !== 0) throw corrupt();
    const now = this.now();
    const reservation: ReservationDoc = {
      schemaVersion: 1, reservationId, identityKey, operationId, amount, allocations,
      state: 'reserved', paramsHash, reservedAtMs: now, settledAtMs: null,
    };
    // Validated before any write (no write may leave a negative balance).
    const next = this.nextBalance(balance, {
      available: balance.available - amount,
      reserved: balance.reserved + amount,
    }, now);
    return prepared({ reservationId, state: 'reserved', replayed: false }, () => {
      touched.forEach((lot, i) => {
        const take = allocations[i].amount;
        tx.set(this.lotRef(lot.lotId), { ...lot, remaining: lot.remaining - take, reserved: lot.reserved + take, updatedAtMs: now });
      });
      tx.set(this.reservationRef(reservationId), { ...reservation, allocations: allocations.map((a) => ({ ...a })) });
      this.setBalance(tx, next);
      this.writeEvent(tx, reservationId, 'reserve', {
        identityKey, reservationId, operationId, amount, balanceVersionAfter: next.version, atMs: now,
      });
    });
  }

  private async prepareSettleChecked(
    tx: FirestoreTransactionLike,
    { identityKey, reservationId }: CheckedSettleInput,
    action: 'commit' | 'release',
  ): Promise<PreparedEnergyMutation<SettleResult>> {
    const target: ReservationState = action === 'commit' ? 'committed' : 'released';
    await assertNoDeletionBarrier(tx, this.firestore, identityKey);
    const resSnap = await tx.get(this.reservationRef(reservationId));
    if (!resSnap.exists) throw new EnergyLedgerError('not_found');
    const raw = resSnap.data();
    // Another owner's reservation is indistinguishable from a missing one.
    if (raw?.identityKey !== identityKey) throw new EnergyLedgerError('not_found');
    const reservation = parseReservation(raw, reservationId, identityKey);
    if (reservation.state === target) return prepared({ reservationId, state: target, replayed: true }, () => {});
    if (reservation.state === 'committed') throw new EnergyLedgerError('reservation_committed');
    if (reservation.state === 'released') throw new EnergyLedgerError('reservation_released');

    const balance = await this.readBalance(tx, identityKey);
    if (balance.version < 1 || balance.reserved < reservation.amount) throw corrupt();
    const lots: LotDoc[] = [];
    for (const allocation of reservation.allocations) {
      const lot = parseLot((await tx.get(this.lotRef(allocation.lotId))).data(), allocation.lotId, identityKey);
      if (lot.reserved < allocation.amount) throw corrupt();
      lots.push(lot);
    }
    const now = this.now();
    let openLots = balance.openLots;
    // D-210: a released share of a refunded lot (`pendingRevocation`) goes to
    // `revoked`, never back to `remaining` / `available`.
    let returned = 0;
    let revokedOnRelease = 0;
    const nextLots = lots.map((lot, i) => {
      const n = reservation.allocations[i].amount;
      if (action === 'release') {
        if (lot.pendingRevocation) revokedOnRelease += n;
        else returned += n;
      }
      const next: LotDoc = action === 'commit'
        ? { ...lot, reserved: lot.reserved - n, committed: lot.committed + n, updatedAtMs: now }
        : lot.pendingRevocation
          ? { ...lot, reserved: lot.reserved - n, revoked: lot.revoked + n, updatedAtMs: now }
          : { ...lot, reserved: lot.reserved - n, remaining: lot.remaining + n, updatedAtMs: now };
      openLots = next.remaining > 0 || next.reserved > 0
        ? withOpenLot(openLots, openLotEntryOf(next))
        : openLots.filter((e) => e.lotId !== lot.lotId);
      return next;
    });
    if (openLots.length > MAX_OPEN_LOTS) throw new EnergyLedgerError('capacity_exceeded');
    const next = this.nextBalance(balance, {
      reserved: balance.reserved - reservation.amount,
      available: action === 'release' ? balance.available + returned : balance.available,
      openLots,
    }, now);
    return prepared({ reservationId, state: target, replayed: false }, () => {
      for (const lot of nextLots) tx.set(this.lotRef(lot.lotId), { ...lot });
      tx.set(this.reservationRef(reservationId), {
        ...reservation, allocations: reservation.allocations.map((a) => ({ ...a })), state: target, settledAtMs: now,
      });
      this.setBalance(tx, next);
      this.writeEvent(tx, reservationId, action, {
        identityKey, reservationId, operationId: reservation.operationId, amount: reservation.amount,
        ...(revokedOnRelease > 0 ? { revokedOnRelease } : {}),
        balanceVersionAfter: next.version, atMs: now,
      });
    });
  }

  /**
   * D-210 — the read phase of a refund revocation inside a caller-owned
   * transaction (same contract as `prepareCreditWithin`: reads only, writes
   * deferred into `apply()`). Only a `purchase` lot of `identityKey` is
   * accepted; ALL of `lot.remaining` moves to `revoked` and `available` drops
   * by the same amount, so the balance can never go negative. A reserved
   * share stays reserved and the lot is marked `pendingRevocation` (a later
   * release of it is revoked, a commit counts as spent). Committed energy is
   * never touched (no debt, no charge against other lots). Nothing to change
   * → no-op apply.
   * `tx` must belong to the SAME Firestore client this ledger was built with.
   */
  async prepareRevokeUnusedWithin(
    tx: FirestoreTransactionLike,
    input: RevokeUnusedInput,
  ): Promise<PreparedEnergyMutation<RevokeUnusedResult>> {
    const identityKey = requireIdentityKey(input?.identityKey);
    const lotId = input.lotId;
    const revocationId = input.revocationId;
    if (typeof lotId !== 'string' || !HEX64_ID.test(lotId)) throw new EnergyLedgerError('invalid_input');
    if (typeof revocationId !== 'string' || !HEX64_ID.test(revocationId)) throw new EnergyLedgerError('invalid_input');
    await assertNoDeletionBarrier(tx, this.firestore, identityKey);
    const lotSnap = await tx.get(this.lotRef(lotId));
    if (!lotSnap.exists) throw new EnergyLedgerError('not_found');
    const raw = lotSnap.data();
    if (storedLotOwner(raw, lotId) !== identityKey) throw new EnergyLedgerError('source_owned_by_other');
    const lot = parseLot(raw, lotId, identityKey);
    if (lot.source !== 'purchase') throw new EnergyLedgerError('invalid_source');
    const balance = await this.readBalance(tx, identityKey);
    const take = lot.remaining;
    const pendingRevocation = lot.pendingRevocation || lot.reserved > 0;
    const after = (l: LotDoc, n: number): RevokeUnusedResult => ({
      lotId, revokedNow: n, remaining: l.remaining, reserved: l.reserved, committed: l.committed,
      pendingRevocation: l.pendingRevocation,
    });
    if (take === 0 && pendingRevocation === lot.pendingRevocation) return prepared(after(lot, 0), () => {});
    const open = balance.openLots.some((e) => e.lotId === lotId);
    if ((lot.remaining > 0 || lot.reserved > 0) !== open || balance.available < take) throw corrupt();
    const now = this.now();
    const nextLot: LotDoc = {
      ...lot, remaining: 0, revoked: lot.revoked + take, pendingRevocation, updatedAtMs: now,
    };
    const openLots = nextLot.remaining > 0 || nextLot.reserved > 0
      ? balance.openLots
      : balance.openLots.filter((e) => e.lotId !== lotId);
    // Validated before any write (no write may leave a negative balance).
    const next = this.nextBalance(balance, { available: balance.available - take, openLots }, now);
    return prepared(after(nextLot, take), () => {
      tx.set(this.lotRef(lotId), { ...nextLot });
      this.setBalance(tx, next);
      this.writeEvent(tx, revocationId, 'revoke', {
        identityKey, lotId, amount: take, balanceVersionAfter: next.version, atMs: now,
      });
    });
  }

  async getBalance(identityKey: string): Promise<EnergyBalanceView> {
    const key = requireIdentityKey(identityKey);
    try {
      if (await hasDeletionBarrier(this.firestore, key)) throw new AccountDeletedError();
      const snap = await this.balanceRef(key).get();
      const balance = parseBalance(snap.exists ? snap.data() ?? {} : null, key);
      return { available: balance.available, reserved: balance.reserved, version: balance.version };
    } catch (error) {
      throw toLedgerFailure(error);
    }
  }

  async verifyInvariants(
    identityKey: string,
    known: { lotIds?: string[]; reservationIds?: string[] } = {},
  ): Promise<EnergyInvariantReport> {
    const key = requireIdentityKey(identityKey);
    try {
      return await verifyEnergyInvariants(this.firestore, key, known);
    } catch (error) {
      throw toLedgerFailure(error);
    }
  }

  // ---------------------------------------------------------------- helpers

  private async run<T>(fn: (tx: FirestoreTransactionLike) => Promise<T>): Promise<T> {
    try {
      return await runLedgerTransaction(this.firestore, fn);
    } catch (error) {
      throw toLedgerFailure(error);
    }
  }

  private now(): number {
    return toEpochMs(this.clock.now());
  }

  private async readBalance(tx: FirestoreTransactionLike, identityKey: string): Promise<BalanceDoc> {
    const snap = await tx.get(this.balanceRef(identityKey));
    return parseBalance(snap.exists ? snap.data() ?? {} : null, identityKey);
  }

  /** Next balance document, validated (throws before any write is made). */
  private nextBalance(
    balance: BalanceDoc,
    change: Partial<Pick<BalanceDoc, 'available' | 'reserved' | 'openLots'>>,
    now: number,
  ): BalanceDoc {
    const next: BalanceDoc = {
      ...balance,
      ...change,
      version: balance.version + 1,
      createdAtMs: balance.version === 0 ? now : balance.createdAtMs,
      updatedAtMs: now,
    };
    // Defense in depth: no write may leave a negative or non-integer balance.
    if (![next.available, next.reserved, next.version].every((v) => Number.isSafeInteger(v) && v >= 0)) throw corrupt();
    if (!Number.isSafeInteger(next.available + next.reserved)) throw new EnergyLedgerError('capacity_exceeded');
    return next;
  }

  private setBalance(tx: FirestoreTransactionLike, next: BalanceDoc): void {
    tx.set(this.balanceRef(next.identityKey), { ...next, openLots: next.openLots.map((e) => ({ ...e })) });
  }

  private writeEvent(
    tx: FirestoreTransactionLike,
    subjectId: string,
    action: EnergyEventAction,
    body: Record<string, unknown>,
  ): void {
    tx.set(this.firestore.collection(ENERGY_EVENTS).doc(eventIdFor(subjectId, action)), {
      schemaVersion: 1, action, ...body,
    });
  }

  private balanceRef(identityKey: string): FirestoreDocRefLike {
    return this.firestore.collection(ENERGY_BALANCES).doc(balanceId(identityKey));
  }

  private lotRef(lotId: string): FirestoreDocRefLike {
    return this.firestore.collection(ENERGY_LOTS).doc(lotId);
  }

  private reservationRef(reservationId: string): FirestoreDocRefLike {
    return this.firestore.collection(ENERGY_RESERVATIONS).doc(reservationId);
  }

  private aliasRef(aliasId: string): FirestoreDocRefLike {
    return this.firestore.collection(ENERGY_SOURCE_ALIASES).doc(aliasId);
  }

  private revokedSourceRef(lotId: string): FirestoreDocRefLike {
    return this.firestore.collection(ENERGY_REVOKED_SOURCES).doc(lotId);
  }
}

/** Exposed for tests / audits that need to read the priority table. */
export { ENERGY_CONSUMPTION_PRIORITY };
