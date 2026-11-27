/**
 * Deep Tarot (any spread with more than one card) access, by server mode
 * (`DEEP_TAROT_ACCESS_MODE`, see config):
 *
 *   legacy_gems      — exactly the pre-2026-11-10 production behaviour: Deep
 *                      Tarot is paid with 20 Gems (tarot-billing-gate). Kept
 *                      so the new server can go live WITHOUT changing what
 *                      current users (incl. old app builds) experience until
 *                      the Gem → pass migration has run. Default when unset.
 *   migration_pause  — the short migration window: Premium members read;
 *                      everyone else gets a retryable 503 so no Gem can be
 *                      spent while the snapshot is taken.
 *   premium_or_pass  — final rule: an ACTIVE PREMIUM member reads by
 *                      membership; a non-member reads only by holding one of
 *                      their server-held Deep Tarot passes (reserved here,
 *                      consumed on delivery, released on failure); otherwise
 *                      403 `premium_required`.
 *
 * Nothing the client sends (flags, headers, counts) is consulted. Storage
 * errors fail closed. One-card tarot is never gated.
 */
import type { ValidatedRequest } from '../ai/validate-request.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import type { DeepTarotPassLedger } from './deep-tarot-passes.js';
import type { SoulmateEntitlementGuard } from './soulmate-entitlement-guard.js';
import { isPaidTarot, parseTarotBillingId } from './tarot-billing-id.js';

export type DeepTarotAccessMode = 'legacy_gems' | 'migration_pause' | 'premium_or_pass';

export function isDeepTarot(request: ValidatedRequest): boolean {
  return isPaidTarot(request);
}

export type DeepTarotPassHold = { opKey: string; attempt: 1 | 2 | null; fresh: boolean };

export type DeepTarotAdmission =
  | { action: 'skip' } // not Deep Tarot
  | { action: 'legacy' } // legacy_gems: the Gem path below decides
  | { action: 'premium' }
  | { action: 'pass'; hold: DeepTarotPassHold | null } // null = replay window of a consumed op
  | { action: 'reply'; status: number; body: ReturnType<typeof errorEnvelope> };

function locked(config: AppConfig): boolean {
  return config.appEnv === 'production' || config.appEnv === 'staging';
}

/**
 * The mode actually in force. Once the Gem → pass migration has STARTED (and
 * was not rolled back), `legacy_gems` is never honoured again: Gems were
 * converted, so a missing/wrong flag or an older revision must not sell Deep
 * Tarot (or acceleration) for Gems a second time. Throws when the migration
 * state cannot be read — callers fail closed.
 */
export async function effectiveDeepTarotMode(
  config: Pick<AppConfig, 'deepTarotAccessMode'>,
  passes: DeepTarotPassLedger | undefined,
): Promise<DeepTarotAccessMode> {
  const mode = config.deepTarotAccessMode;
  if (mode !== 'legacy_gems' || !passes) return mode;
  return (await passes.migrationActive()) ? 'premium_or_pass' : 'legacy_gems';
}

export async function admitDeepTarot(input: {
  validated: ValidatedRequest;
  identity: string;
  idempotencyKey: string | null;
  config: AppConfig;
  guard: SoulmateEntitlementGuard | undefined;
  passes: DeepTarotPassLedger | undefined;
  nowMs: number;
}): Promise<DeepTarotAdmission> {
  if (!isDeepTarot(input.validated)) return { action: 'skip' };
  let mode: DeepTarotAccessMode;
  try {
    mode = await effectiveDeepTarotMode(input.config, input.passes);
  } catch {
    // Migration state unknown: neither sell for Gems nor open — retryable.
    return { action: 'reply', status: 503, body: errorEnvelope(ErrorCode.noConfiguration) };
  }
  if (mode === 'legacy_gems') {
    // Store reviewers and active Premium members read without a Gem debit.
    // The new client presents Deep Tarot as membership or a server pass, so
    // a Premium account must not lose Gems on this path. Non-members stay on
    // the legacy Gem debit so older builds keep working.
    if (await reviewerActive(input.guard, input.identity)) return { action: 'premium' };
    if (await premiumActive(input.guard, input.identity)) return { action: 'premium' };
    return { action: 'legacy' };
  }

  if (!input.guard) {
    if (!locked(input.config)) return { action: 'premium' };
    return { action: 'reply', status: 503, body: errorEnvelope(ErrorCode.noConfiguration) };
  }
  if (await input.guard.isPremiumActive(input.identity)) return { action: 'premium' };

  if (mode === 'migration_pause') {
    // Retryable for every client generation; never a Gem path, never a pass.
    return { action: 'reply', status: 503, body: errorEnvelope(ErrorCode.noConfiguration) };
  }

  const billing = parseTarotBillingId(input.idempotencyKey);
  if (!input.passes || !billing) {
    return { action: 'reply', status: 403, body: errorEnvelope(ErrorCode.premiumRequired) };
  }
  let reservation;
  try {
    reservation = await input.passes.reserve(input.identity, billing.operationId, input.nowMs);
  } catch {
    // Fail closed: storage trouble never opens Deep Tarot, nothing is spent.
    return { action: 'reply', status: 503, body: errorEnvelope(ErrorCode.noConfiguration) };
  }
  if (reservation.kind === 'reserved') {
    return { action: 'pass', hold: { opKey: reservation.opKey, attempt: billing.attempt, fresh: reservation.fresh } };
  }
  if (reservation.kind === 'replay_window') return { action: 'pass', hold: null };
  return { action: 'reply', status: 403, body: errorEnvelope(ErrorCode.premiumRequired) };
}

async function premiumActive(
  guard: SoulmateEntitlementGuard | undefined,
  identity: string,
): Promise<boolean> {
  if (!guard) return false;
  try {
    return await guard.isPremiumActive(identity);
  } catch {
    return false;
  }
}

async function reviewerActive(
  guard: SoulmateEntitlementGuard | undefined,
  identity: string,
): Promise<boolean> {
  if (!guard?.isReviewAccessActive) return false;
  try {
    return await guard.isReviewAccessActive(identity);
  } catch {
    return false;
  }
}

/**
 * Back-compat helper (Premium-only check, used by tests and tools). Under
 * every mode except legacy_gems a non-member without a pass is refused.
 */
export async function denyDeepTarotWithoutPremium(input: {
  validated: ValidatedRequest;
  identity: string;
  config: AppConfig;
  guard: SoulmateEntitlementGuard | undefined;
}): Promise<{ status: number; body: ReturnType<typeof errorEnvelope> } | null> {
  if (!isDeepTarot(input.validated)) return null;
  if (!input.guard) {
    if (!locked(input.config)) return null;
    return { status: 503, body: errorEnvelope(ErrorCode.noConfiguration) };
  }
  if (await input.guard.isPremiumActive(input.identity)) return null;
  return { status: 403, body: errorEnvelope(ErrorCode.premiumRequired) };
}
