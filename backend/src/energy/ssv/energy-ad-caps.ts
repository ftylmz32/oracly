/**
 * D-209 — rewarded-ad energy policy: authorised ad units, catalog binding,
 * ledger target, attempt windows and the daily ceilings (per person / global).
 *
 * LOCAL INFRASTRUCTURE ONLY. Nothing is enabled by default: there is NO
 * default ceiling, NO default ad unit, NO default catalog version, NO
 * default ledger target and (D-210) NO default attempt window.
 * `resolveEnergyAdPolicy` returns `disabled` when any mandatory parameter is
 * missing or invalid, so energy from ads stays OFF until the PO approves real
 * values in a later wiring round.
 *
 * D-210 — two separate windows, both measured on the SERVER clock from the
 * attempt's server issue time (`createdAtMs`); provider timestamps never
 * enter a decision:
 *  - `startWindowMs`          — how long the attempt may be used to START an
 *    ad (client-facing `startExpiresAtMs`). The server cannot observe the ad
 *    start itself; this window is the client contract (and the bound for a
 *    later start-ack route).
 *  - `callbackAcceptWindowMs` — how long a SIGNED provider callback is still
 *    accepted, judged by the server receive time (`acceptUntilMs`).
 *    `startWindowMs <= callbackAcceptWindowMs <= MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS`.
 * A user who completed a valid ad therefore does not lose the reward because
 * the provider callback arrives after the start window.
 *
 * Counter documents (schemaVersion 2), keyed by the attempt's SERVER ISSUE
 * day (not the callback day):
 *  - `energyAdDaily/{sha256(identity, day)}`  — PERSONAL (identityKey field),
 *    deleted by the account-deletion sweep (`energy-ad-sweep.ts`);
 *  - `energyAdDailyGlobal/{day}`               — no identity at all.
 * Each holds `count` (credited) and `reservations` (minute bucket of an
 * attempt's `acceptUntilMs` → number of open attempts). Issuing reserves one
 * slot in both; the credit moves it from `reservations` to `count`; a bucket
 * whose end lies in the past is expired and pruned on the next write.
 * Invariant (checked at issue AND at credit): count + active reservations <= cap.
 * No sharding (single global document per day; no measured scale need).
 *
 * D-211 — two-stage reservation (slot lifecycle, PO D-211 §7):
 *  - issue reserves the slot only until the attempt's START window ends
 *    (bucket of `startExpiresAtMs`); an attempt nobody starts frees its slot
 *    after that short window instead of after the whole acceptance window;
 *  - the authenticated start-ack (`EnergyAdAttemptStore.start`, inside the
 *    start window) MOVES the reservation to the acceptance bucket
 *    (`acceptUntilMs`): a started ad keeps its slot until the callback
 *    deadline, so a delayed signed callback of a started ad is never lost;
 *  - a signed callback of an attempt that was NOT started and whose start
 *    reservation has lapsed is credited only when count + active
 *    reservations + 1 still fits both ceilings (otherwise refused, nothing
 *    written) — the ceilings are never exceeded;
 *  - optional `maxOpenAttemptsPerUser` bounds how many slots one identity
 *    may hold open at the same time (absent → bound = per-user ceiling,
 *    i.e. no additional restriction; no product value is introduced).
 */
import { createHash } from 'node:crypto';
import { ritualRewardUnitAllowed } from '../../ads/ritual-reward-units.js';
import type { EnergyCatalog } from '../energy-catalog.js';
import type { EnergyLedgerTarget } from '../verifiers/energy-ledger-target.js';
import { EnergyAdClaims } from './energy-ad-claim.js';

export const ENERGY_AD_DAILY = 'energyAdDaily';
export const ENERGY_AD_DAILY_GLOBAL = 'energyAdDailyGlobal';

/**
 * Technical bounds of the parameters (NOT product values; the PO sets the
 * real windows). D-210: there is no default window.
 */
export const MIN_ENERGY_AD_WINDOW_MS = 1000;
export const MAX_ENERGY_AD_START_WINDOW_MS = 30 * 60_000;
export const MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS = 6 * 60 * 60_000;
export const MAX_ENERGY_AD_DAILY_CAP = 1_000_000_000;
/** Reservation bucket width (expiry rounded UP: a slot is never released early). */
export const ENERGY_AD_RESERVATION_BUCKET_MS = 60_000;
const MAX_UNITS = 32;
const MAX_KEY_LENGTH = 512;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

export const ENERGY_AD_ERROR_CODES = Object.freeze([
  'disabled',
  'invalid_input',
  'unit_not_allowed',
  'attempt_not_found',
  'attempt_expired',
  'attempt_consumed',
  'owner_mismatch',
  'unit_mismatch',
  'environment_mismatch',
  'catalog_mismatch',
  'daily_cap_reached',
  'global_cap_reached',
  'duplicate_ad_event',
  /** D-211: the identity already holds `maxOpenAttemptsPerUser` open slots. */
  'open_attempt_limit',
  'corrupt_state',
] as const);
export type EnergyAdErrorCode = (typeof ENERGY_AD_ERROR_CODES)[number];

export class EnergyAdError extends Error {
  constructor(readonly code: EnergyAdErrorCode) {
    super(`energy_ad_${code}`);
    this.name = 'EnergyAdError';
  }
}

export type EnergyAdCaps = Readonly<{ perUserDaily: number; globalDaily: number }>;

export type EnergyAdPolicyInput = {
  /** Server secret of the energy claim (≥ 32 chars). Absent → disabled. */
  claimSecret?: string | null;
  /** Authorised energy ad units (disjoint from ritual / gem units). */
  adUnitIds?: readonly string[] | null;
  /** Server energy catalog; every unit must resolve to a positive amount. */
  catalog?: EnergyCatalog | null;
  /** Version label of that catalog (bound into each attempt). */
  catalogVersion?: string | null;
  /** Ledger this process writes into (D-208 `energyLedgerTarget`). */
  ledgerTarget?: EnergyLedgerTarget | null;
  perUserDailyCap?: number | null;
  globalDailyCap?: number | null;
  /** D-210: ad-start validity of an attempt (server ms from issue). Mandatory, no default. */
  startWindowMs?: number | null;
  /** D-210: signed-callback acceptance (server receive time, ms from issue). Mandatory, no default. */
  callbackAcceptWindowMs?: number | null;
  /**
   * D-211 (optional tightening): simultaneous open slots per identity,
   * 1..perUserDailyCap. Absent → the per-user ceiling (no extra limit).
   * Present but invalid → disabled (`caps_unconfigured`).
   */
  maxOpenAttemptsPerUser?: number | null;
  /** Extra ritual units configured on the server (overlap check). */
  ritualExtraUnitIds?: readonly string[];
  /**
   * Other rewarded units (the gem unit list is module-private in
   * `ads/ritual-reward-units.ts`, as in `EnergyCatalogDisjointness`) — overlap check.
   */
  otherAdUnitIds?: readonly string[];
};

export type EnergyAdPolicy = Readonly<{
  claims: EnergyAdClaims;
  adUnitIds: ReadonlySet<string>;
  catalog: EnergyCatalog;
  catalogVersion: string;
  ledgerTarget: EnergyLedgerTarget;
  caps: EnergyAdCaps;
  startWindowMs: number;
  callbackAcceptWindowMs: number;
  /** D-211: simultaneous open slots per identity (<= caps.perUserDaily). */
  maxOpenAttemptsPerUser: number;
}>;

export type EnergyAdPolicyDisabledReason =
  | 'claim_secret_unconfigured'
  | 'ad_units_unconfigured'
  | 'ad_unit_overlap'
  | 'catalog_unconfigured'
  | 'catalog_version_unconfigured'
  | 'ledger_target_unconfigured'
  | 'caps_unconfigured'
  | 'attempt_window_unconfigured';

export type EnergyAdPolicyResult =
  | { enabled: true; policy: EnergyAdPolicy }
  | { enabled: false; reason: EnergyAdPolicyDisabledReason };

const off = (reason: EnergyAdPolicyDisabledReason): EnergyAdPolicyResult => ({ enabled: false, reason });

function cleanKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_LENGTH) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

function cap(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= MAX_ENERGY_AD_DAILY_CAP
    ? value
    : null;
}

/** Positive integer amount of an ad unit in the catalog, or null. */
export function catalogAmountFor(catalog: EnergyCatalog, adUnitId: string): number | null {
  let amount: unknown;
  try {
    amount = catalog.resolve('ad_ssv', adUnitId);
  } catch {
    return null;
  }
  return typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 1 ? amount : null;
}

/** Every mandatory parameter present and valid → enabled; anything else → disabled (fail closed). */
export function resolveEnergyAdPolicy(input: EnergyAdPolicyInput | null | undefined): EnergyAdPolicyResult {
  const secret = input?.claimSecret ?? null;
  // Secret probe only (the real claim verifier is bound to the accept window below).
  if (!new EnergyAdClaims(secret, MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS).configured) return off('claim_secret_unconfigured');
  const rawUnits = input?.adUnitIds;
  if (!Array.isArray(rawUnits) || rawUnits.length === 0 || rawUnits.length > MAX_UNITS) return off('ad_units_unconfigured');
  const units = new Set<string>();
  const otherUnits = new Set((input?.otherAdUnitIds ?? []).map((id) => (typeof id === 'string' ? id.trim() : '')));
  for (const raw of rawUnits) {
    const unit = cleanKey(raw);
    if (!unit) return off('ad_units_unconfigured');
    if (ritualRewardUnitAllowed(unit, input?.ritualExtraUnitIds ?? []) || otherUnits.has(unit)) return off('ad_unit_overlap');
    units.add(unit);
  }
  const catalog = input?.catalog;
  if (!catalog || typeof catalog.resolve !== 'function') return off('catalog_unconfigured');
  for (const unit of units) {
    if (catalogAmountFor(catalog, unit) === null) return off('catalog_unconfigured');
  }
  const catalogVersion = cleanKey(input?.catalogVersion);
  if (!catalogVersion || catalogVersion.length > 128) return off('catalog_version_unconfigured');
  const ledgerTarget = input?.ledgerTarget;
  if (ledgerTarget !== 'production' && ledgerTarget !== 'qa') return off('ledger_target_unconfigured');
  const perUserDaily = cap(input?.perUserDailyCap);
  const globalDaily = cap(input?.globalDailyCap);
  if (perUserDaily === null || globalDaily === null || perUserDaily > globalDaily) return off('caps_unconfigured');
  const rawOpen = input?.maxOpenAttemptsPerUser;
  let maxOpenAttemptsPerUser = perUserDaily;
  if (rawOpen !== undefined && rawOpen !== null) {
    const open = cap(rawOpen);
    if (open === null || open > perUserDaily) return off('caps_unconfigured');
    maxOpenAttemptsPerUser = open;
  }
  const startWindowMs = windowMs(input?.startWindowMs, MAX_ENERGY_AD_START_WINDOW_MS);
  const callbackAcceptWindowMs = windowMs(input?.callbackAcceptWindowMs, MAX_ENERGY_AD_CALLBACK_ACCEPT_WINDOW_MS);
  if (startWindowMs === null || callbackAcceptWindowMs === null || callbackAcceptWindowMs < startWindowMs) {
    return off('attempt_window_unconfigured');
  }
  const claims = new EnergyAdClaims(secret, callbackAcceptWindowMs);
  if (!claims.configured) return off('claim_secret_unconfigured');
  return {
    enabled: true,
    policy: Object.freeze({
      claims,
      adUnitIds: units,
      catalog,
      catalogVersion,
      ledgerTarget,
      caps: Object.freeze({ perUserDaily, globalDaily }),
      startWindowMs,
      callbackAcceptWindowMs,
      maxOpenAttemptsPerUser,
    }),
  };
}

function windowMs(value: unknown, max: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= MIN_ENERGY_AD_WINDOW_MS && value <= max
    ? value
    : null;
}

export function serverDay(date: Date): string {
  const day = date.toISOString().slice(0, 10);
  if (!DAY.test(day)) throw new EnergyAdError('invalid_input');
  return day;
}

export const energyAdDailyId = (identityKey: string, day: string) =>
  createHash('sha256').update(`energy-ad-daily\0${identityKey}\0${day}`).digest('hex');

/** D-210 daily counter: credited `count` + open reservations by expiry bucket. */
export type EnergyAdDailyCounter = {
  count: number;
  /** bucket (minutes since epoch, rounded up from `acceptUntilMs`) → open attempts. */
  reservations: Map<number, number>;
};

const BUCKET_KEY = /^[1-9]\d{0,11}$/;
const MAX_RESERVATION_BUCKETS = 4096;
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/** Reservation bucket of an attempt: its `acceptUntilMs` rounded UP to the bucket width. */
export function reservationBucket(acceptUntilMs: number): number {
  if (!Number.isSafeInteger(acceptUntilMs) || acceptUntilMs <= 0) throw new EnergyAdError('corrupt_state');
  return Math.ceil(acceptUntilMs / ENERGY_AD_RESERVATION_BUCKET_MS);
}

/** A bucket is active while its END has not passed on the server clock. */
const bucketActive = (bucket: number, nowMs: number) => bucket * ENERGY_AD_RESERVATION_BUCKET_MS >= nowMs;

/** D-211: whether a reservation in `bucket` still holds its slot at server time `nowMs`. */
export function reservationActive(bucket: number, nowMs: number): boolean {
  return bucketActive(bucket, nowMs);
}

/**
 * D-211: bucket currently holding an attempt's slot — the acceptance bucket
 * once started (start-ack), otherwise the start bucket.
 */
export function attemptReservationBucket(attempt: { startedAtMs: number | null; startExpiresAtMs: number; acceptUntilMs: number }): number {
  return reservationBucket(attempt.startedAtMs !== null ? attempt.acceptUntilMs : attempt.startExpiresAtMs);
}

/** Strict counter parse: missing → empty; anything malformed → corrupt (fail closed). */
export function parseDailyCounter(
  raw: Record<string, unknown> | undefined | null,
  expect: { day: string; identityKey?: string },
): EnergyAdDailyCounter {
  const bad = () => new EnergyAdError('corrupt_state');
  if (raw == null) return { count: 0, reservations: new Map() };
  if (raw.schemaVersion !== 2 || raw.day !== expect.day) throw bad();
  if (expect.identityKey !== undefined) {
    if (raw.identityKey !== expect.identityKey) throw bad();
  } else if ('identityKey' in raw) {
    throw bad();
  }
  if (!isCount(raw.count)) throw bad();
  const rawReservations = raw.reservations;
  if (typeof rawReservations !== 'object' || rawReservations === null || Array.isArray(rawReservations)) throw bad();
  const entries = Object.entries(rawReservations as Record<string, unknown>);
  if (entries.length > MAX_RESERVATION_BUCKETS) throw bad();
  const reservations = new Map<number, number>();
  for (const [key, value] of entries) {
    if (!BUCKET_KEY.test(key) || !isCount(value) || value === 0) throw bad();
    reservations.set(Number(key), value);
  }
  return { count: raw.count, reservations };
}

/** Open (not yet expired) reservations at server time `nowMs`. */
export function activeReservations(counter: EnergyAdDailyCounter, nowMs: number): number {
  let total = 0;
  for (const [bucket, n] of counter.reservations) if (bucketActive(bucket, nowMs)) total += n;
  return total;
}

/** Firestore shape of a counter; expired buckets are dropped (the slot is released). */
export function serializeDailyCounter(
  counter: EnergyAdDailyCounter,
  meta: { day: string; identityKey?: string; nowMs: number },
): Record<string, unknown> {
  const reservations: Record<string, number> = {};
  for (const [bucket, n] of [...counter.reservations].sort((a, b) => a[0] - b[0])) {
    if (n > 0 && bucketActive(bucket, meta.nowMs)) reservations[String(bucket)] = n;
  }
  return {
    schemaVersion: 2,
    ...(meta.identityKey !== undefined ? { identityKey: meta.identityKey } : {}),
    day: meta.day,
    count: counter.count,
    reservations,
    updatedAtMs: meta.nowMs,
  };
}
