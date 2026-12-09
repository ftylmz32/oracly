/**
 * D-209 — energy-purpose rewarded-ad claim (`custom_data`), HMAC-signed by the
 * server (pattern: `ads/ritual-reward-claim.ts` v2 claim + attempt).
 *
 * LOCAL INFRASTRUCTURE ONLY: no route issues or accepts this claim yet, no
 * secret is registered in the server configuration, and the production SSV
 * boundary stays fail closed (`ssv_claim_issuer_unavailable`).
 *
 * Payload `{ v: 1, purpose: 'energy', owner, attempt, adUnitId, exp, nonce }`:
 *  - `owner` is the authenticated identity the attempt was issued for;
 *  - `attempt` is the server-created attempt id (128 random bits);
 *  - `adUnitId` is the authorised energy ad unit the attempt is bound to;
 *  - `exp` equals the attempt's server `acceptUntilMs` (D-210: end of the
 *    signed-callback acceptance window; `maxTtlMs` = the policy's
 *    `callbackAcceptWindowMs`). Server time only.
 * The HMAC input is domain-separated (`oracly-energy-ad-claim\0v1\0`), so a
 * ritual / gem claim never verifies here even if the same secret were reused,
 * and an energy claim never verifies as a ritual / gem claim.
 *
 * Fail closed: without a secret of at least 32 characters `issue` throws and
 * `verify` returns null. The secret is held in a private field (never
 * serialised) and neither the secret nor a token is logged.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { EnergyRewardClaimVerifier } from '../verifiers/ssv-energy-verifier.js';

export const ENERGY_AD_CLAIM_VERSION = 1 as const;
export const ENERGY_AD_PURPOSE = 'energy' as const;
/** 128-bit random id, base64url without padding (22 characters). */
export const ENERGY_AD_ATTEMPT_ID = /^[A-Za-z0-9_-]{22}$/;

const MIN_SECRET_LENGTH = 32;
const MAX_TOKEN_LENGTH = 1600;
const MAX_FIELD_LENGTH = 512;
const CLOCK_SKEW_MS = 5000;
const DOMAIN = 'oracly-energy-ad-claim\0v1\0';

export type EnergyAdClaim = Readonly<{
  v: typeof ENERGY_AD_CLAIM_VERSION;
  purpose: typeof ENERGY_AD_PURPOSE;
  owner: string;
  attempt: string;
  adUnitId: string;
  exp: number;
  nonce: string;
}>;

export type EnergyAdClaimInput = { owner: string; attempt: string; adUnitId: string; expiresAtMs: number };

export class EnergyAdClaimError extends Error {
  constructor() {
    super('energy_ad_claim_unconfigured');
    this.name = 'EnergyAdClaimError';
  }
}

export class EnergyAdClaims implements EnergyRewardClaimVerifier {
  readonly #secret: string;
  readonly #maxTtlMs: number;

  /** `maxTtlMs`: the longest attempt TTL a verified claim may carry. */
  constructor(secret: string | null | undefined, maxTtlMs: number) {
    this.#secret = typeof secret === 'string' ? secret : '';
    this.#maxTtlMs = Number.isSafeInteger(maxTtlMs) && maxTtlMs > 0 ? maxTtlMs : 0;
  }

  get configured(): boolean {
    return this.#secret.length >= MIN_SECRET_LENGTH && this.#maxTtlMs > 0;
  }

  issue(input: EnergyAdClaimInput, nowMs: number): string {
    if (!this.configured) throw new EnergyAdClaimError();
    const owner = cleanField(input?.owner);
    const adUnitId = cleanField(input?.adUnitId);
    const attempt = typeof input?.attempt === 'string' && ENERGY_AD_ATTEMPT_ID.test(input.attempt) ? input.attempt : null;
    const exp = input?.expiresAtMs;
    if (!owner || !adUnitId || !attempt) throw new EnergyAdClaimError();
    if (!Number.isSafeInteger(exp) || exp <= nowMs || exp > nowMs + this.#maxTtlMs) throw new EnergyAdClaimError();
    const claim: EnergyAdClaim = {
      v: ENERGY_AD_CLAIM_VERSION,
      purpose: ENERGY_AD_PURPOSE,
      owner,
      attempt,
      adUnitId,
      exp,
      nonce: randomBytes(12).toString('hex'),
    };
    const payload = Buffer.from(JSON.stringify(claim)).toString('base64url');
    return `${payload}.${this.#sign(payload)}`;
  }

  /** Genuine, unexpired energy claim, or null (never throws). */
  verify(token: unknown, nowMs: number): EnergyAdClaim | null {
    if (!this.configured || typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return null;
    if (!Number.isFinite(nowMs)) return null;
    const [payload, signature, extra] = token.split('.');
    if (!payload || !signature || extra !== undefined) return null;
    const a = Buffer.from(signature);
    const b = Buffer.from(this.#sign(payload));
    if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
    try {
      const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Record<string, unknown>;
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
      if (value.v !== ENERGY_AD_CLAIM_VERSION || value.purpose !== ENERGY_AD_PURPOSE) return null;
      const owner = cleanField(value.owner);
      const adUnitId = cleanField(value.adUnitId);
      if (!owner || !adUnitId) return null;
      if (typeof value.attempt !== 'string' || !ENERGY_AD_ATTEMPT_ID.test(value.attempt)) return null;
      const exp = value.exp;
      if (typeof exp !== 'number' || !Number.isSafeInteger(exp)) return null;
      if (exp < nowMs || exp > nowMs + this.#maxTtlMs + CLOCK_SKEW_MS) return null;
      if (typeof value.nonce !== 'string' || !/^[a-f0-9]{24}$/.test(value.nonce)) return null;
      return Object.freeze({
        v: ENERGY_AD_CLAIM_VERSION,
        purpose: ENERGY_AD_PURPOSE,
        owner,
        attempt: value.attempt,
        adUnitId,
        exp,
        nonce: value.nonce,
      });
    } catch {
      return null;
    }
  }

  /** Never exposes the secret. */
  toJSON(): Record<string, unknown> {
    return { configured: this.configured };
  }

  #sign(payload: string): string {
    return createHmac('sha256', this.#secret).update(DOMAIN).update(payload).digest('base64url');
  }
}

function cleanField(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_FIELD_LENGTH) return null;
  if (value.includes('\0') || value.trim() !== value) return null;
  return value;
}
