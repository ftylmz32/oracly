/**
 * D-207 — AdMob SSV energy verification boundary (PO D-207 §2).
 * D-208 — production / test provenance (PO D-208 §2).
 *
 * The ONLY place a `BrandedSsvVerification` is produced. The boundary:
 *  1. parses the raw callback URL with the existing `parseAdMobSsv`;
 *  2. checks the Google signature with the `AdMobSsvVerifier` (production:
 *     `GoogleAdMobSsvVerifier`). After a successful check the reward fields
 *     are the ones of the exact signed query;
 *  3. checks the server-issued claim (`custom_data`) with the HMAC claim
 *     verifier;
 *  4. loads the server-side attempt record the claim points at;
 *  5. records a frozen copy in a module-private `WeakSet` and hands it to
 *     `fromAdSsv`, which evaluates purpose `energy`, owner = attempt owner,
 *     claim attempt = attempt id, unconsumed attempt and the catalog together.
 *
 * D-208 — two brand registries, one per construction path:
 *  - `productionBranded`: ONLY `createProductionSsvEnergyVerifier(config)`.
 *    The signature verifier is the existing `GoogleAdMobSsvVerifier` built
 *    HERE. No HMAC claim issuer with purpose `energy` and no attempt store
 *    exist yet, so the production boundary fails closed with
 *    `ssv_claim_issuer_unavailable` before parsing, before any key fetch and
 *    before any branded object exists. Nothing can be injected; the result
 *    carries the decision only.
 *  - `testBranded`: `createSsvEnergyVerifier(deps)` (injectable fakes).
 *    Accepted by the adapter only inside the local test runner context.
 *
 * Only signed / verified values reach the branded object; `reward_amount` /
 * `reward_item` are never read.
 *
 * D-209 — the energy-purpose claim issuer and attempt store now exist as
 * LOCAL infrastructure (`energy/ssv/energy-ad-claim.ts` `EnergyAdClaims`
 * implements `EnergyRewardClaimVerifier`; `energy/ssv/energy-ad-attempts.ts`
 * `EnergyAdAttemptStore` implements `EnergyRewardAttemptReader`). They are
 * NOT registered here: no server configuration carries an energy claim
 * secret, an authorised energy ad unit, a catalog or ceilings, so the
 * production constructor still passes null and fails closed with
 * `ssv_claim_issuer_unavailable` (before parsing and before any key fetch).
 *
 * D-210 — on `rejected: attempt_consumed` (signature, claim and attempt owner
 * verified; attempt reported consumed) the result also carries
 * `consumedReplay` (claim attempt / owner + signed `transaction_id`) so a
 * repeated callback of the same ad event can be answered idempotently. The
 * provider `timestamp` is never read here.
 */
import { GoogleAdMobSsvVerifier, parseAdMobSsv, type AdMobSsvVerifier } from '../../ads/admob-ssv.js';
import type { AppConfig } from '../../config.js';
import type { EnergyCatalog } from '../energy-catalog.js';
import { MAX_SOURCE_REF_LENGTH } from '../energy-ledger-model.js';
import { fromAdSsv, type EnergySourceDecision } from '../energy-source.js';
import { EnergyAdAttemptStore } from '../ssv/energy-ad-attempts.js';
import { EnergyAdClaims } from '../ssv/energy-ad-claim.js';

declare const brandedSsvVerificationBrand: unique symbol;

export type BrandedSsvVerification = {
  /** Signed callback fields. */
  readonly transactionId: unknown;
  readonly adUnit: unknown;
  /** HMAC-verified claim fields. */
  readonly claim: { readonly purpose: unknown; readonly owner: unknown; readonly attempt: unknown };
  /** Server-side attempt record the claim points at (null when absent). */
  readonly attempt: { readonly id: unknown; readonly identityKey: unknown; readonly consumed: unknown } | null;
  readonly [brandedSsvVerificationBrand]: true;
};

/**
 * HMAC check of the server-issued `custom_data`; null when not genuine / expired.
 * D-209 implementation: `EnergyAdClaims` (purpose `energy`, owner, attempt).
 */
export interface EnergyRewardClaimVerifier {
  verify(customData: string, nowMs: number): unknown;
}

/** D-209 implementation: `EnergyAdAttemptStore.load` (`{ id, identityKey, consumed }`). */
export interface EnergyRewardAttemptReader {
  load(attemptId: string): Promise<unknown>;
}

/** TEST construction only (`createSsvEnergyVerifier`). */
export type SsvEnergyVerifierDeps = {
  signatureVerifier: AdMobSsvVerifier;
  claimVerifier: EnergyRewardClaimVerifier;
  attempts: EnergyRewardAttemptReader;
  nowMs: () => number;
  catalog: EnergyCatalog;
};

export type SsvEnergyRequest = {
  /** Raw callback request URL (path + query exactly as received). */
  rawUrl: string;
};

/**
 * D-210 — present ONLY when the decision is `rejected: attempt_consumed`
 * after the signature, the HMAC claim and the attempt owner (= claim owner)
 * were verified and the attempt reader reported `consumed: true`. Carries
 * the ledger source reference of the signed `transaction_id` (same
 * normalisation and format as `fromAdSsv`) and the claim's attempt / owner so
 * the credit service can answer a repeated callback of the SAME ad event with
 * an idempotent read-only `already_credited`. Never a credit authority.
 */
export type SsvConsumedAttemptReplay = Readonly<{
  attemptId: string;
  identityKey: string;
  sourceRef: string;
}>;

/** Production result: the decision (+ D-210 consumed-attempt replay identifiers). */
export type SsvEnergyVerifierResult = {
  decision: EnergySourceDecision;
  consumedReplay?: SsvConsumedAttemptReplay;
};

export type SsvEnergyTestVerifierResult = SsvEnergyVerifierResult & {
  verification: BrandedSsvVerification | null;
};

export interface SsvEnergyVerifier {
  verify(request: SsvEnergyRequest): Promise<SsvEnergyVerifierResult>;
}

export interface SsvEnergyTestVerifier {
  verify(request: SsvEnergyRequest): Promise<SsvEnergyTestVerifierResult>;
}

/**
 * Production server configuration the boundary reads. No energy-purpose claim
 * secret is registered yet, so no field of it is used today.
 */
export type SsvEnergyProductionConfig = Pick<AppConfig, 'appEnv'>;

const productionBranded = new WeakSet<object>();
const testBranded = new WeakSet<object>();

export function isBrandedSsvVerification(value: unknown): value is BrandedSsvVerification {
  return typeof value === 'object' && value !== null && (productionBranded.has(value) || testBranded.has(value));
}

/** Which construction path produced the verification (null: not branded). */
export function ssvVerificationProvenance(value: unknown): 'production' | 'test' | null {
  if (typeof value !== 'object' || value === null) return null;
  if (productionBranded.has(value)) return 'production';
  return testBranded.has(value) ? 'test' : null;
}

const MALFORMED_FIELD = Symbol('malformed_ssv_field');

/** TEST construction (fake signature / claim / attempt store allowed). Output is TEST-branded. */
export function createSsvEnergyVerifier(deps: SsvEnergyVerifierDeps): SsvEnergyTestVerifier {
  return buildSsvEnergyVerifier(
    {
      signatureVerifier: deps.signatureVerifier,
      claimVerifier: deps.claimVerifier,
      attempts: deps.attempts,
      nowMs: deps.nowMs,
      catalog: deps.catalog,
    },
    testBranded,
  );
}

/**
 * PO FIX 21 — the energy claim issuer and attempt store of an ENABLED
 * rewarded-ad energy policy (`energy/ssv`). Only the real classes are
 * accepted; anything else is no registration (fail closed).
 */
export type SsvEnergyRegistration = Readonly<{ claims: unknown; attempts: unknown }>;

/**
 * PRODUCTION construction. Without a registration it fails closed
 * (`ssv_claim_issuer_unavailable`, the signature verifier is never reached).
 * PO FIX 21: with the real `EnergyAdClaims` + `EnergyAdAttemptStore` of an
 * enabled policy it verifies; the signature verifier is still built HERE and
 * the catalog is still the production catalog (resolved by `fromAdSsv`).
 */
export function createProductionSsvEnergyVerifier(
  _config: SsvEnergyProductionConfig,
  registration: SsvEnergyRegistration | null = null,
): SsvEnergyVerifier {
  const registered = registration?.claims instanceof EnergyAdClaims && registration.attempts instanceof EnergyAdAttemptStore;
  const inner = buildSsvEnergyVerifier(
    {
      signatureVerifier: new GoogleAdMobSsvVerifier(),
      claimVerifier: registered ? (registration!.claims as EnergyAdClaims) : null,
      attempts: registered ? (registration!.attempts as EnergyAdAttemptStore) : null,
      nowMs: () => Date.now(),
      catalog: null,
    },
    productionBranded,
  );
  return Object.freeze({
    async verify(request: SsvEnergyRequest): Promise<SsvEnergyVerifierResult> {
      const { decision, consumedReplay } = await inner.verify(request);
      return consumedReplay ? { decision, consumedReplay } : { decision };
    },
  });
}

type SsvCoreDeps = {
  signatureVerifier: AdMobSsvVerifier;
  /** null → no energy claim issuer registered (fail closed). */
  claimVerifier: EnergyRewardClaimVerifier | null;
  attempts: EnergyRewardAttemptReader | null;
  nowMs: () => number;
  /** null → production catalog (resolved by the adapter). */
  catalog: EnergyCatalog | null;
};

function buildSsvEnergyVerifier(deps: SsvCoreDeps, brand: WeakSet<object>): SsvEnergyTestVerifier {
  const signatureVerifier = deps.signatureVerifier;
  const claimVerifier = deps.claimVerifier;
  const attempts = deps.attempts;
  const nowMs = deps.nowMs;
  const catalog = deps.catalog;
  return Object.freeze({
    async verify(request: SsvEnergyRequest): Promise<SsvEnergyTestVerifierResult> {
      if (!claimVerifier || !attempts) return none({ unavailable: true, reason: 'ssv_claim_issuer_unavailable' });
      const rawUrl = typeof request?.rawUrl === 'string' ? request.rawUrl : '';
      let parsed: ReturnType<typeof parseAdMobSsv>;
      try {
        parsed = rawUrl ? parseAdMobSsv(rawUrl) : null;
      } catch {
        parsed = null;
      }
      if (!parsed) return none({ rejected: true, reason: 'invalid_verification' });
      let signed: boolean;
      try {
        signed = await signatureVerifier.verify(parsed);
      } catch {
        return none({ unavailable: true, reason: 'provider_unavailable' });
      }
      if (signed !== true) return none({ rejected: true, reason: 'signature_unverified' });
      const customData = typeof parsed.customData === 'string' ? parsed.customData : '';
      let claim: unknown = null;
      try {
        claim = customData ? claimVerifier.verify(customData, nowMs()) : null;
      } catch {
        claim = null;
      }
      if (typeof claim !== 'object' || claim === null || Array.isArray(claim)) {
        return none({ rejected: true, reason: 'claim_unverified' });
      }
      const claimRecord = claim as Record<string, unknown>;
      const claimAdUnitId = primitiveField(claimRecord, 'adUnitId');
      const claimFields = Object.freeze({
        purpose: primitiveField(claimRecord, 'purpose'),
        owner: primitiveField(claimRecord, 'owner'),
        attempt: primitiveField(claimRecord, 'attempt'),
      });
      let attempt: BrandedSsvVerification['attempt'] = null;
      const attemptId = claimFields.attempt;
      if (typeof attemptId === 'string' && attemptId.length > 0 && attemptId.length <= MAX_SOURCE_REF_LENGTH) {
        let loaded: unknown;
        try {
          loaded = await attempts.load(attemptId);
        } catch {
          return none({ unavailable: true, reason: 'attempt_store_unavailable' });
        }
        if (typeof loaded === 'object' && loaded !== null && !Array.isArray(loaded)) {
          const record = loaded as Record<string, unknown>;
          attempt = Object.freeze({
            id: primitiveField(record, 'id'),
            identityKey: primitiveField(record, 'identityKey'),
            consumed: primitiveField(record, 'consumed'),
          });
        }
      }
      const verification = Object.freeze({
        transactionId: primitive(parsed.transactionId),
        adUnit: resolveAuthorizedAdUnit(primitive(parsed.adUnit), claimAdUnitId),
        claim: claimFields,
        attempt,
      });
      brand.add(verification);
      const output = verification as unknown as BrandedSsvVerification;
      const decision = fromAdSsv(output, { catalog: catalog ?? undefined });
      const consumedReplay = consumedReplayOf(decision, verification);
      return consumedReplay ? { decision, verification: output, consumedReplay } : { decision, verification: output };
    },
  });
}

/** D-210 — replay identifiers of a verified callback on a consumed attempt (else null). */
function consumedReplayOf(
  decision: EnergySourceDecision,
  v: { transactionId: unknown; claim: { owner: unknown; attempt: unknown }; attempt: BrandedSsvVerification['attempt'] },
): SsvConsumedAttemptReplay | null {
  if (!('rejected' in decision) || decision.reason !== 'attempt_consumed') return null;
  const attempt = v.attempt;
  if (!attempt || attempt.consumed !== true) return null;
  const { owner, attempt: claimAttempt } = v.claim;
  if (typeof owner !== 'string' || typeof claimAttempt !== 'string' || typeof v.transactionId !== 'string') return null;
  if (attempt.id !== claimAttempt || attempt.identityKey !== owner) return null;
  // Same normalisation as `fromAdSsv` (trimmed, 1..MAX_SOURCE_REF_LENGTH, no NUL) and the same source reference.
  const transactionId = v.transactionId.trim();
  if (transactionId.length === 0 || transactionId.length > MAX_SOURCE_REF_LENGTH || transactionId.includes('\0')) return null;
  return Object.freeze({ attemptId: claimAttempt, identityKey: owner, sourceRef: `admob\0${transactionId}` });
}

function none(decision: EnergySourceDecision): SsvEnergyTestVerifierResult {
  return { decision, verification: null };
}

function primitive(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  const type = typeof value;
  return type === 'string' || type === 'number' || type === 'boolean' ? value : MALFORMED_FIELD;
}

function primitiveField(record: Record<string, unknown>, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? primitive(record[key]) : undefined;
}

const NUMERIC_AD_UNIT_SLOT = /^\d{6,20}$/;

/**
 * Matches Google AdMob SSV's numeric `ad_unit` slot ID (e.g. `6322159208`)
 * ONLY against the exact `/` suffix of the HMAC-verified `claimAdUnitId`
 * (`ca-app-pub-8094570449180229/6322159208`). Anything else passes through
 * untouched (fail closed).
 */
export function resolveAuthorizedAdUnit(rawAdUnit: unknown, claimAdUnitId: unknown): unknown {
  if (typeof rawAdUnit !== 'string' || typeof claimAdUnitId !== 'string') return rawAdUnit;
  const raw = rawAdUnit.trim();
  const claimed = claimAdUnitId.trim();
  if (raw === claimed) return claimed;
  if (!NUMERIC_AD_UNIT_SLOT.test(raw)) return rawAdUnit;
  const slash = claimed.lastIndexOf('/');
  if (slash <= 0 || slash === claimed.length - 1) return rawAdUnit;
  return claimed.slice(slash + 1) === raw ? claimed : rawAdUnit;
}
