/**
 * D-211 — caller gates of the rewarded-ad energy attempt services
 * (LOCAL INFRASTRUCTURE ONLY: no route exists; nothing calls this at startup).
 *
 * A future route must call `EnergyAdAttemptService.issue` / `.start` — never
 * `EnergyAdAttemptStore.issue` / `.start` directly. Because there is no route
 * yet, every precondition a route would enforce with a preHandler is a
 * MANDATORY service input here; anything missing or unknown → refused
 * (fail closed). Order mirrors the existing preHandler chain
 * (`requireAuth` → `requireAppCheck` → identity rate limit), see
 * `routes/ritual-reward-ssv.ts`:
 *  1. disabled: rewards or gate configuration missing → `disabled`
 *     (checked first, so no rate-limit window is consumed);
 *  2. authenticated identity: `identityKey` from `requireAuth`
 *     (`request.identityKey`, `middleware/auth.ts`), and it must be a
 *     JWT-verified subject key (`sub:` + 24 hex, `auth/identity.ts`
 *     `identityKeyFromSubject`). Dev-bypass (`ip:`) and opaque-dev (`tok:`)
 *     identities are refused → `unauthenticated`;
 *  3. anonymous: `signInProvider` (Firebase ID token claim
 *     `firebase.sign_in_provider`). The current auth model does NOT carry it
 *     (`auth/types.ts` exposes only `subject` / `identityKey`), so the future
 *     route wiring must extract it; absent / non-string / `anonymous` →
 *     `anonymous_not_allowed`;
 *  4. App Check: `appCheckVerified === true` only. `requireAppCheck` does not
 *     set a request flag and returns early in `bypass` mode
 *     (`middleware/app-check.ts`), so the route must compute it as
 *     `verifier.mode === 'verify' && result.ok`. Anything else →
 *     `app_check_required` (bypass mode is NOT accepted here);
 *  5. rate limit: the existing `SharedWindowStore.consume(scope, key, max,
 *     windowMs)` (`rate-limit/shared-window-store.ts`) per account and, when
 *     configured, per device key. Exhausted → `rate_limited`; store error →
 *     `unavailable`. No default limit value exists (no product value); no new
 *     sharding / storage is introduced.
 * The device key is NOT verified by anything in the repository today (no
 * attested device identity exists); a device limit is therefore only an
 * additional throttle, never an identity.
 */
import { findAccountDeletedError } from '../../account/deletion-barrier.js';
import type { SharedWindowStore } from '../../rate-limit/shared-window-store.js';
import { EnergyAdError, type EnergyAdErrorCode } from './energy-ad-caps.js';
import type { CancelledEnergyAdAttempt, IssuedEnergyAdAttempt, StartedEnergyAdAttempt } from './energy-ad-attempts.js';
import type { EnergyAdRewards } from './energy-ad-credit.js';

/** JWT-verified subject identity key (`identityKeyFromSubject`). */
export const VERIFIED_SUBJECT_IDENTITY_KEY = /^sub:[a-f0-9]{24}$/;
export const ANONYMOUS_SIGN_IN_PROVIDER = 'anonymous';

/** Technical bounds only (NOT product values; the PO sets real limits). */
export const MIN_ENERGY_AD_RATE_WINDOW_MS = 1000;
export const MAX_ENERGY_AD_RATE_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_ENERGY_AD_RATE_MAX = 10_000;
const MAX_KEY_LENGTH = 512;

export type EnergyAdRateLimiter = Pick<SharedWindowStore, 'consume'>;

export type EnergyAdGateInput = {
  /** Existing shared window store (Firestore / memory / fail-closed). Absent → disabled. */
  rateLimiter?: EnergyAdRateLimiter | null;
  /** Requests per account per window. Mandatory, no default. */
  accountMaxPerWindow?: number | null;
  /** Optional: requests per device key per window (then a device key is required). */
  deviceMaxPerWindow?: number | null;
  /** Window length. Mandatory, no default. */
  rateWindowMs?: number | null;
};

export type EnergyAdGates = Readonly<{
  rateLimiter: EnergyAdRateLimiter;
  accountMax: number;
  deviceMax: number | null;
  windowMs: number;
}>;

export type EnergyAdGatesResult =
  | { enabled: true; gates: EnergyAdGates }
  | { enabled: false; reason: 'rate_limit_unconfigured' };

/**
 * What the (future) route knows about the caller after its preHandlers.
 * Every field is mandatory input; nothing is inferred.
 */
export type EnergyAdCaller = Readonly<{
  identityKey: unknown;
  signInProvider: unknown;
  appCheckVerified: unknown;
  deviceKey?: unknown;
}>;

export type EnergyAdGateRejection =
  | 'disabled'
  | 'unauthenticated'
  | 'anonymous_not_allowed'
  | 'app_check_required'
  | 'device_required'
  | 'rate_limited'
  | 'unavailable';

export type EnergyAdServiceFailure = { ok: false; reason: EnergyAdGateRejection | EnergyAdErrorCode | 'account_deleted' };
export type EnergyAdIssueResult = { ok: true; attempt: IssuedEnergyAdAttempt } | EnergyAdServiceFailure;
export type EnergyAdStartResult = { ok: true; started: StartedEnergyAdAttempt } | EnergyAdServiceFailure;
export type EnergyAdCancelResult = { ok: true; cancelled: CancelledEnergyAdAttempt } | EnergyAdServiceFailure;

const bounded = (value: unknown, min: number, max: number): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : null;

function cleanKey(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_LENGTH) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}

/** All mandatory gate parameters present and valid → enabled; otherwise disabled. */
export function resolveEnergyAdGates(input: EnergyAdGateInput | null | undefined): EnergyAdGatesResult {
  const off = { enabled: false as const, reason: 'rate_limit_unconfigured' as const };
  const limiter = input?.rateLimiter;
  if (!limiter || typeof limiter.consume !== 'function') return off;
  const accountMax = bounded(input?.accountMaxPerWindow, 1, MAX_ENERGY_AD_RATE_MAX);
  const windowMs = bounded(input?.rateWindowMs, MIN_ENERGY_AD_RATE_WINDOW_MS, MAX_ENERGY_AD_RATE_WINDOW_MS);
  if (accountMax === null || windowMs === null) return off;
  let deviceMax: number | null = null;
  if (input?.deviceMaxPerWindow !== undefined && input?.deviceMaxPerWindow !== null) {
    deviceMax = bounded(input.deviceMaxPerWindow, 1, MAX_ENERGY_AD_RATE_MAX);
    if (deviceMax === null) return off;
  }
  return { enabled: true, gates: Object.freeze({ rateLimiter: limiter, accountMax, deviceMax, windowMs }) };
}

type Operation = 'issue' | 'start' | 'cancel';

export class EnergyAdAttemptService {
  constructor(
    private readonly rewards: EnergyAdRewards,
    private readonly gates: EnergyAdGatesResult,
  ) {}

  /** Gated attempt issue (one reserved slot; see `EnergyAdAttemptStore.issue`). */
  async issue(caller: EnergyAdCaller, adUnitId: unknown): Promise<EnergyAdIssueResult> {
    const admitted = await this.admit(caller, 'issue');
    if (typeof admitted !== 'string') return admitted;
    if (!this.rewards.enabled) return { ok: false, reason: 'disabled' };
    try {
      return { ok: true, attempt: await this.rewards.attempts.issue(admitted, adUnitId as string) };
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
  }

  /** Gated start-ack (moves the slot to the acceptance window; see `EnergyAdAttemptStore.start`). */
  async start(caller: EnergyAdCaller, attemptId: unknown): Promise<EnergyAdStartResult> {
    const admitted = await this.admit(caller, 'start');
    if (typeof admitted !== 'string') return admitted;
    if (!this.rewards.enabled) return { ok: false, reason: 'disabled' };
    try {
      return { ok: true, started: await this.rewards.attempts.start(admitted, attemptId as string) };
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
  }

  /** Gated cancel (releases an uncredited slot on load failure / dismiss). */
  async cancel(caller: EnergyAdCaller, attemptId: unknown): Promise<EnergyAdCancelResult> {
    const admitted = await this.admit(caller, 'cancel');
    if (typeof admitted !== 'string') return admitted;
    if (!this.rewards.enabled) return { ok: false, reason: 'disabled' };
    try {
      return { ok: true, cancelled: await this.rewards.attempts.cancel(admitted, attemptId as string) };
    } catch (error) {
      return { ok: false, reason: failureReason(error) };
    }
  }

  /** identityKey when every gate passes, else the refusal (fail closed). */
  private async admit(caller: EnergyAdCaller, op: Operation): Promise<string | EnergyAdServiceFailure> {
    const refuse = (reason: EnergyAdGateRejection): EnergyAdServiceFailure => ({ ok: false, reason });
    if (!this.rewards?.enabled || !this.gates?.enabled) return refuse('disabled');
    const gates = this.gates.gates;
    const identityKey = caller?.identityKey;
    if (typeof identityKey !== 'string' || !VERIFIED_SUBJECT_IDENTITY_KEY.test(identityKey)) return refuse('unauthenticated');
    const provider = caller.signInProvider;
    if (typeof provider !== 'string' || provider.trim().length === 0 || provider.trim() === ANONYMOUS_SIGN_IN_PROVIDER) {
      return refuse('anonymous_not_allowed');
    }
    if (caller.appCheckVerified !== true) return refuse('app_check_required');
    let deviceKey: string | null = null;
    if (gates.deviceMax !== null) {
      deviceKey = cleanKey(caller.deviceKey);
      if (!deviceKey) return refuse('device_required');
    }
    try {
      if (!(await gates.rateLimiter.consume(`energy-ad-${op}:account`, identityKey, gates.accountMax, gates.windowMs))) {
        return refuse('rate_limited');
      }
      if (deviceKey !== null && gates.deviceMax !== null
        && !(await gates.rateLimiter.consume(`energy-ad-${op}:device`, deviceKey, gates.deviceMax, gates.windowMs))) {
        return refuse('rate_limited');
      }
    } catch {
      return refuse('unavailable');
    }
    return identityKey;
  }
}

/** Builds the gated service; disabled unless rewards AND gate parameters are complete. */
export function createEnergyAdAttemptService(rewards: EnergyAdRewards, gates: EnergyAdGateInput | null | undefined): EnergyAdAttemptService {
  return new EnergyAdAttemptService(rewards, resolveEnergyAdGates(gates));
}

function failureReason(error: unknown): EnergyAdErrorCode | 'account_deleted' | 'unavailable' {
  if (error instanceof EnergyAdError) return error.code;
  if (findAccountDeletedError(error)) return 'account_deleted';
  return 'unavailable';
}
