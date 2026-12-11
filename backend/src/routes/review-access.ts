/**
 * POST /v1/review-access/activate — Google Play / App Store reviewer access.
 *
 * The submitted code is canonicalised (case, spaces and hyphens ignored),
 * hashed and compared (timing-safe) with the configured code hashes. On a
 * match the grant is stored SERVER-SIDE, bound to the authenticated identity,
 * with a sliding window (≤ 30 days); see `review/review-access-repository.ts`
 * for reusable codes, renewal, lockout, revocation, kill switch and audit. Premium gates read that grant through
 * `ReviewAwarePremiumGuard` — never a client flag.
 *
 * Never touches `billing/*`, never records a purchase binding, never fakes a
 * store receipt; the response carries only `granted` (+ `reason` on denial).
 * Auth and App Check are required like every other protected route.
 */

import { timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppCheckVerifier } from '../auth/app-check.js';
import { createAppCheckVerifier } from '../auth/app-check.js';
import { isAppleReviewIdentityAllowed } from '../auth/apple-review-allowlist.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { logSafe } from '../logging.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import { createIdentityRateLimit } from '../middleware/rate-limit.js';
import type { SharedWindowStore } from '../rate-limit/shared-window-store.js';
import { systemClock, toEpochMs, type ServerClock } from '../reading/clock.js';
import { MemoryDocumentStore } from '../reading/memory-document-store.js';
import {
  ReviewAccessRepository,
  reviewCodeHash,
  type ReviewAccessPolicy,
  type ReviewStatus,
} from '../review/review-access-repository.js';

const CODE_MAX = 128;

/**
 * IOS-REL-05B — the ONE source of the two reviewer routes that the isolated
 * Apple review service (`config.iosReviewService`) lets an allowlisted,
 * authenticated reviewer reach WITHOUT an active grant (to activate / inspect
 * it). Both route registrations below take their URL from here, and the
 * composition root (index.ts) hands the derived set to buildServer, so the
 * registered routes and the gate exemption cannot drift apart. The exemption
 * only skips the "active grant" step of the gate; auth, the UID allowlist,
 * App Check and the rate limits still run.
 */
export const IOS_REVIEW_GRANT_EXEMPT_ROUTE = Object.freeze({
  activate: '/v1/review-access/activate',
  status: '/v1/review-access/status',
} as const);

/** A Set whose content is fixed at construction: add / delete / clear throw. */
class SealedPathSet extends Set<string> {
  constructor(paths: readonly string[]) {
    super();
    for (const p of paths) super.add(p);
    Object.freeze(this);
  }
  override add(_value: string): this {
    throw new TypeError('sealed path set');
  }
  override delete(_value: string): boolean {
    throw new TypeError('sealed path set');
  }
  override clear(): void {
    throw new TypeError('sealed path set');
  }
}

/** IOS-REL-05B — grant-exempt paths, derived from IOS_REVIEW_GRANT_EXEMPT_ROUTE only. */
export const IOS_REVIEW_GRANT_EXEMPT_PATHS: ReadonlySet<string> = new SealedPathSet(
  Object.values(IOS_REVIEW_GRANT_EXEMPT_ROUTE),
);

const activateBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['code'],
  properties: {
    code: { type: 'string', minLength: 1, maxLength: CODE_MAX },
  },
} as const;

type ActivateBody = { code: string };

export type ReviewAccessRouteOptions = {
  appCheck?: AppCheckVerifier;
  repository?: ReviewAccessRepository | null;
  clock?: ServerClock;
  sharedWindowStore?: SharedWindowStore;
};

export function reviewAccessPolicy(config: AppConfig): ReviewAccessPolicy {
  return {
    ttlMs: config.reviewAccessTtlMs,
    maxFailures: config.reviewAccessMaxFailures,
    failureWindowMs: 86_400_000,
    lockoutMs: config.reviewAccessLockoutMs,
    globalMaxFailuresPerHour: config.reviewAccessGlobalMaxFailuresPerHour,
    activeCodeHashes: config.reviewAccessCodeHashes,
    fortuneDailyMax: config.reviewAccessFortuneDailyMax,
  };
}

function isLocked(config: AppConfig): boolean {
  return config.appEnv === 'production' || config.appEnv === 'staging';
}

/**
 * Durable repository, or — outside production/staging only — a process-local
 * store for local QA. Production/staging without durable storage → null
 * (the route then answers not_configured and nothing is granted).
 */
export function resolveReviewAccessRepository(
  config: AppConfig,
  repository: ReviewAccessRepository | null | undefined,
): ReviewAccessRepository | null {
  if (repository) return repository;
  if (isLocked(config)) return null;
  return new ReviewAccessRepository(new MemoryDocumentStore(), reviewAccessPolicy(config));
}

export async function registerReviewAccessRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: ReviewAccessRouteOptions = {},
): Promise<void> {
  // Attach the hook whenever auth is required, regardless of authMode, so a
  // missing/invalid Firebase configuration fails closed (401).
  const authHook = config.authRequired
    ? requireAuth(createAuthenticationService(config))
    : null;
  const appCheck = requireAppCheck(options.appCheck ?? createAppCheckVerifier(config));
  const rateLimit = createIdentityRateLimit(
    config.reviewAccessRateLimitMax,
    config.reviewAccessRateLimitWindowMs,
    options.sharedWindowStore,
    'review_access',
  );
  const repository = resolveReviewAccessRepository(config, options.repository);
  const clock = options.clock ?? systemClock();
  // Store review must never be silently off in a live release (prod-v11..v13
  // were): one loud, alertable line at start-up. Config values only, no code.
  if (isLocked(config) && (!config.reviewAccessEnabled || config.reviewAccessCodeHashes.length === 0)) {
    app.log.error({
      event: 'review_access_off_in_release',
      reviewAccessEnabled: config.reviewAccessEnabled,
      configuredCodeHashes: config.reviewAccessCodeHashes.length,
    }, 'review access is OFF: Google Play / App Store reviewers cannot activate their code');
  }

  app.post<{ Body: ActivateBody }>(
    IOS_REVIEW_GRANT_EXEMPT_ROUTE.activate,
    {
      schema: { body: activateBodySchema },
      preHandler: authHook ? [authHook, appCheck, rateLimit] : [appCheck, rateLimit],
      attachValidation: true,
    },
    async (request, reply) => {
      const requestId = request.requestId || String(request.id);
      const log = (outcome: string) =>
        logSafe(request.log, 'info', 'review_access_activate', {
          requestId,
          operation: 'review_access_activate',
          errorCode: `review_${outcome}`,
          identityPresent: Boolean(request.authSubject),
        });

      if (request.validationError) {
        log('invalid_request');
        return reply.code(200).send({ granted: false, reason: 'invalid_request' });
      }
      const identityKey = request.identityKey?.trim() ?? '';
      if (!identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      if (config.reviewAccessCodeHashes.length === 0) {
        log('not_configured');
        return reply.code(200).send({ granted: false, reason: 'not_configured' });
      }
      if (!config.reviewAccessEnabled) {
        log('disabled');
        return reply.code(200).send({ granted: false, reason: 'disabled' });
      }
      if (!repository) {
        log('not_configured');
        return reply.code(200).send({ granted: false, reason: 'not_configured' });
      }
      // Production grants bind to a real Firebase account (uid subject),
      // never to an opaque/IP-derived identity.
      if (isLocked(config) && !identityKey.startsWith('sub:')) {
        log('unsupported_identity');
        return reply.code(200).send({ granted: false, reason: 'unsupported_identity' });
      }

      const nowMs = toEpochMs(clock.now());
      const unavailable = () => {
        log('unavailable');
        return reply.code(503).send({ granted: false, reason: 'unavailable' });
      };
      const matched = matchConfiguredCode(request.body.code, config.reviewAccessCodeHashes);
      // Wrong codes are throttled by the per-identity and global locks. A
      // configured code is never refused because of a lock: the locks exist
      // to slow guessing, and a ≥120-bit code cannot be guessed.
      if (!matched) {
        let locked: boolean;
        try {
          locked = await repository.isLocked(identityKey, nowMs);
        } catch {
          return unavailable();
        }
        if (locked) {
          log('locked');
          return reply.code(200).send({ granted: false, reason: 'locked' });
        }
        let nowLocked: boolean;
        try {
          nowLocked = await repository.recordFailure(identityKey, nowMs, requestId);
        } catch {
          return unavailable();
        }
        log(nowLocked ? 'locked' : 'invalid_code');
        return reply
          .code(200)
          .send({ granted: false, reason: nowLocked ? 'locked' : 'invalid_code' });
      }

      const outcome = await repository.activate({
        identityKey,
        codeHash: matched,
        nowMs,
        requestId,
      });
      if (outcome.granted) {
        log(outcome.idempotent ? 'granted_idempotent' : 'granted');
        // expiresAtMs lets the client stop showing review access on time,
        // even offline. Older clients read only `granted`.
        // IOS-REL-03: emit server-verified isolated review origin ONLY for
        // allowlisted Apple review identities when configured on production.
        const reviewSessionOrigin =
          !config.iosReviewService
          && config.appleReviewOrigin
          && isAppleReviewIdentityAllowed(identityKey, config.appleReviewAllowedIdentityKeys)
            ? config.appleReviewOrigin
            : undefined;
        return reply.code(200).send({
          granted: true,
          expiresAtMs: outcome.expiresAtMs,
          ...(reviewSessionOrigin ? { reviewSessionOrigin } : {}),
        });
      }
      log(outcome.reason);
      if (outcome.reason === 'unavailable') {
        // Transient storage failure: not a verdict on the code.
        return reply.code(503).send({ granted: false, reason: 'unavailable' });
      }
      return reply.code(200).send({ granted: false, reason: outcome.reason });
    },
  );

  // GET /v1/review-access/status — state of the CALLER's own grant. No code,
  // no claim; an active grant past half of its window slides forward (one
  // audited write) so a reviewer who keeps using the app is never cut off.
  // Its own rate-limit bucket so status checks never consume activation attempts. Not affected by the wrong-code
  // lockout. No query parameters are accepted (no way to name another user).
  const statusRateLimit = createIdentityRateLimit(
    config.reviewAccessStatusRateLimitMax,
    config.reviewAccessRateLimitWindowMs,
    options.sharedWindowStore,
    'review_access_status',
  );
  app.get(
    IOS_REVIEW_GRANT_EXEMPT_ROUTE.status,
    {
      schema: { querystring: { type: 'object', additionalProperties: false, properties: {} } },
      preHandler: authHook ? [authHook, appCheck, statusRateLimit] : [appCheck, statusRateLimit],
    },
    async (request, reply) => {
      const requestId = request.requestId || String(request.id);
      const done = (status: number, body: Record<string, unknown>, outcome: string) => {
        logSafe(request.log, 'info', 'review_access_status', {
          requestId,
          operation: 'review_access_status',
          errorCode: `review_status_${outcome}`,
          identityPresent: Boolean(request.authSubject),
        });
        return reply.code(status).send(body);
      };
      const identityKey = request.identityKey?.trim() ?? '';
      if (!identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      // The schema validator strips unknown query keys; refuse them outright so
      // nobody can believe a uid/user parameter selects another account.
      const rawQuery = request.raw.url?.split('?')[1] ?? '';
      if (rawQuery.length > 0) {
        return done(400, errorEnvelope(ErrorCode.invalidRequest), 'invalid_request');
      }
      const off = (reason: string) => ({ active: false, expiresAtMs: null, reason });
      if (!config.reviewAccessEnabled) return done(200, off('disabled'), 'disabled');
      if (!repository) return done(200, off('not_configured'), 'not_configured');
      if (isLocked(config) && !identityKey.startsWith('sub:')) return done(200, off('none'), 'none');
      let status: ReviewStatus;
      try {
        status = await repository.statusAndRenew(identityKey, toEpochMs(clock.now()));
      } catch {
        // Storage outage: never "active", never a definitive "inactive".
        return done(503, off('unavailable'), 'unavailable');
      }
      if (status.active) {
        const reviewSessionOrigin =
          !config.iosReviewService
          && config.appleReviewOrigin
          && isAppleReviewIdentityAllowed(identityKey, config.appleReviewAllowedIdentityKeys)
            ? config.appleReviewOrigin
            : undefined;
        return done(
          200,
          {
            active: true,
            expiresAtMs: status.expiresAtMs,
            ...(reviewSessionOrigin ? { reviewSessionOrigin } : {}),
          },
          'active',
        );
      }
      return done(200, off(status.reason), status.reason);
    },
  );
}

/** Returns the configured hash the code matches, or null (timing-safe). */
function matchConfiguredCode(submitted: string, hashes: readonly string[]): string | null {
  const submittedHash = Buffer.from(reviewCodeHash(submitted), 'hex');
  let found: string | null = null;
  for (const hex of hashes) {
    const expected = Buffer.from(hex, 'hex');
    if (expected.length !== submittedHash.length) continue;
    // Compare against every hash (no early exit) to keep timing flat.
    if (timingSafeEqual(submittedHash, expected) && found == null) found = hex;
  }
  return found;
}
