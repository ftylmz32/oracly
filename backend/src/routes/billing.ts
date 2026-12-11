/** POST /v1/billing/verify — authoritative Google / Apple entitlement check. */

import type { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { BillingProviders, BillingVerifyResult } from '../billing/types.js';
import {
  ACCOUNT_DELETED_REASON,
  IOS_OWNERSHIP_DENIED_REASON,
  IOS_OWNERSHIP_RECOVERED_REASON,
  IOS_OWNERSHIP_REVIEW_REASON,
  IOS_OWNERSHIP_UNAVAILABLE_REASON,
} from '../billing/types.js';
import {
  createEntitlementRepository,
  purchaseBindingKey,
  type AppleTokenProof,
  type EntitlementBindingRepository,
  type EntitlementStatusMeta,
} from '../billing/entitlement-repository.js';
import { productKind } from '../billing/catalog.js';
import {
  appleJwsOnlyFacts,
  PREMIUM_APPLE_ENVIRONMENT_MISCONFIGURED,
  PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED,
  PREMIUM_APPLE_RECEIPT_REQUIRES_SERVER_API,
  PREMIUM_APPLE_TRANSACTION_NOT_IN_ENVIRONMENT,
  type AppleJwsOnlyFacts,
} from '../billing/apple-store.js';
import { APPLE_BINDING_LOOKUP_LIMIT } from '../billing/entitlement-repository.js';
import type { PlayAckWrite } from '../billing/entitlement-repository.js';
import { createPremiumAckOutbox, premiumPlayAckWrite, readPurchaseTimeMs, settlePremiumPlayAckDetailed } from '../billing/premium-play-ack.js';
import { createPremiumAckTaskScheduler } from '../billing/premium-ack-wake.js';
import type { PremiumAckTaskScheduler } from '../billing/premium-ack-wake.js';
import { registerPremiumAckSweepRoute, runPremiumAckTimerSweep } from './premium-ack-sweep.js';
import { billingResult } from '../billing/types.js';
import { createBillingProviders, verifyPurchase } from '../billing/verify.js';
import { reflectVerifiedPremiumStatus } from '../billing/premium-status-reflect.js';
import type { AckTerminalHook, PremiumAckOutbox } from '../billing/premium-play-ack.js';
import { reflectDisposition } from '../billing/premium-play-ack.js';
import { androidAccountTag, isAppleAccountToken } from '../billing/fortune-account-tag.js';
import { findAccountDeletedError } from '../account/deletion-barrier.js';
import type { BillingAccountTagStore } from '../billing/billing-account-tags.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { AppConfig } from '../config.js';
import { isLockedAppEnv } from '../ai/narrative-tarot-model.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { createRequestId, logSafe } from '../logging.js';
import { requireAuth } from '../middleware/auth.js';
import { createSharedWindowStore, type SharedWindowStore } from '../rate-limit/shared-window-store.js';

/**
 * IOS-REL-06A — iOS verify answers that refuse the App Store ENVIRONMENT or
 * configuration (not the purchase): never reflected onto an existing binding.
 */
const IOS_ENVIRONMENT_REFUSALS: ReadonlySet<string> = new Set([
  PREMIUM_APPLE_ENVIRONMENT_NOT_ALLOWED,
  PREMIUM_APPLE_ENVIRONMENT_MISCONFIGURED,
  PREMIUM_APPLE_RECEIPT_REQUIRES_SERVER_API,
  // IOS-REL-06A FINAL (1) — e.g. an old Sandbox SK1 receipt on Production:
  // "not found in this environment" says nothing about the stored entitlement.
  PREMIUM_APPLE_TRANSACTION_NOT_IN_ENVIRONMENT,
]);

/** IOS-REL-06A FINAL (2) — fixed reasons of the JWS-only revocation barrier. */
export const IOS_JWS_REVOKED_REASON = 'revoked';
export const IOS_REVOCATION_CHECK_UNAVAILABLE = 'revocation_check_unavailable';

/**
 * IOS-REL-06A FINAL (2) — JWS-only (review) only. Existing records only (no
 * new collection or field): the iOS bindings of this verified original
 * transaction id (`findAppleBindings`, the RP-02a lookup) and their stored
 * `status` / `verifiedAtMs`. An OWNED binding (identityKey set — the bindings
 * the refund / revoke reflection maintains) whose status is `inactive` (on an
 * iOS subscription binding written only for a revoke: a refund / revoke
 * notice or a revoked signed transaction) stamped at or after this
 * transaction's purchase time is a revocation of this transaction or a later
 * one: the presented JWS cannot re-activate Premium.
 * Kept legitimate:
 *  - REFUND_REVERSED: the reflection rewrites those bindings `active` with a
 *    newer stamp → no `inactive` record remains → no barrier;
 *  - a genuinely new purchase after the refund (same original id): its
 *    purchase time is AFTER the revocation stamp → no barrier.
 * Lookup failure / overflow → fail closed (no claim, no write).
 */
async function jwsOnlyRevocationBarrier(
  repository: EntitlementBindingRepository,
  facts: AppleJwsOnlyFacts,
): Promise<BillingVerifyResult | null> {
  const originalId = facts.originalTransactionId?.trim() ?? '';
  if (!originalId || !repository.findAppleBindings) {
    return billingResult('error', IOS_REVOCATION_CHECK_UNAVAILABLE);
  }
  let found: Awaited<ReturnType<NonNullable<EntitlementBindingRepository['findAppleBindings']>>>;
  try {
    found = await repository.findAppleBindings(originalId);
  } catch {
    return billingResult('error', IOS_REVOCATION_CHECK_UNAVAILABLE);
  }
  if (found.length > APPLE_BINDING_LOOKUP_LIMIT) {
    return billingResult('error', IOS_REVOCATION_CHECK_UNAVAILABLE);
  }
  const revoked = found.some(({ snapshot }) =>
    snapshot.identityKey
    && snapshot.platform === 'ios'
    && snapshot.status === 'inactive'
    // No stamp → cannot be ordered → treated as covering this transaction.
    && (typeof snapshot.verifiedAtMs !== 'number' || snapshot.verifiedAtMs >= facts.transactionTimeMs));
  return revoked ? billingResult('inactive', IOS_JWS_REVOKED_REASON) : null;
}

const PRODUCT_ID_MAX = 128;
const TRANSACTION_ID_MAX = 128;
const PURCHASE_TOKEN_MAX = 64 * 1024;

const verifyBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['platform', 'productId', 'purchaseToken'],
  properties: {
    platform: { type: 'string', enum: ['android', 'ios'] },
    productId: { type: 'string', minLength: 1, maxLength: PRODUCT_ID_MAX },
    purchaseToken: {
      type: 'string',
      minLength: 1,
      maxLength: PURCHASE_TOKEN_MAX,
    },
    transactionId: {
      type: 'string',
      minLength: 1,
      maxLength: TRANSACTION_ID_MAX,
    },
  },
} as const;

/** G10F-ACK-TIMER — in-process Premium acknowledge sweep cadence. */
export const PREMIUM_ACK_TIMER_INTERVAL_MS = 5 * 60 * 1000;
/** G10F-2 — fixed ERROR code when a timer tick's sweep promise rejects. */
export const PREMIUM_ACK_TIMER_TICK_REJECTED = 'premium_ack_timer_tick_rejected';

/**
 * G10F-ACK-TIMER — how the sweep interval is scheduled. The real bootstrap
 * (index.ts → server.ts) never passes one, so the Node timer below is used.
 */
export type PremiumAckTimerScheduler = {
  setInterval: (tick: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
};

const systemPremiumAckTimer: PremiumAckTimerScheduler = {
  setInterval: (tick, ms) => setInterval(tick, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/**
 * G10F-ACK-TIMER — armed whenever the entitlement store is durable, and
 * always in a locked environment (production / staging): NODE_ENV cannot
 * switch it off there. NODE_ENV=test only skips it in unlocked environments.
 */
export function premiumAckTimerArmed(config: AppConfig): boolean {
  if (!config.entitlementDurableRequired) return false;
  return isLockedAppEnv(config) || process.env.NODE_ENV !== 'test';
}

type VerifyBody = {
  platform: 'android' | 'ios';
  productId: string;
  purchaseToken: string;
  transactionId?: string;
};

export async function registerBillingRoutes(
  app: FastifyInstance,
  config: AppConfig,
  providersOverride: BillingProviders = {},
  repositoryOverride?: EntitlementBindingRepository,
  sharedWindowOverride?: SharedWindowStore,
  accountTags?: BillingAccountTagStore,
  /**
   * G10C test seam: Premium acknowledge task scheduler (fake Cloud Tasks).
   * G10C-DURABILITY: `ackOutbox` — the app's one shared outbox (server.ts
   * passes it so the Play RTDN path uses the same object).
   * G10F-ACK-TIMER: `ackTimer` — test seam that replaces how the 5 min sweep
   * interval is scheduled (fake clock). The arm decision below does not read
   * it, but a replacement scheduler controls whether ticks actually run, so
   * the guarantee is that the seam is unreachable from the production
   * bootstrap: index.ts never passes BuildOptions.premiumAckTimer.
   */
  ackOptions: {
    ackTasks?: PremiumAckTaskScheduler;
    ackOutbox?: PremiumAckOutbox;
    ackTimer?: PremiumAckTimerScheduler;
    /**
     * D-186 — the server's persistent Apple account UUID of an identity
     * (ledger.ensureAppleAccountToken). Independent of the fortune pack flag.
     * Absent → every iOS Premium claim fails closed and `/account-tag` has
     * no `appleAccountToken`. Android never calls it.
     */
    appleAccountTokenFor?: (identityKey: string) => Promise<string>;
  } = {},
): Promise<void> {
  const appleAccountTokenFor = ackOptions.appleAccountTokenFor;
  const providers = createBillingProviders(config, providersOverride);
  const repository = repositoryOverride ?? createEntitlementRepository(config);
  // G10C-DURABILITY — same store as the repository; fail closed (never memory) when durable.
  const ackOutbox = ackOptions.ackOutbox ?? createPremiumAckOutbox(config, { repository, log: app.log });
  // G10C — scheduled wake after a failed attempt, recover tasks after a stall.
  const ackTasks = ackOptions.ackTasks ?? createPremiumAckTaskScheduler(config, app.log);
  // G10B — a definitive Play close of an ack job (refund, revoke, expiry,
  // automatic ack-deadline refund) is reflected onto the same binding.
  const onTerminal = premiumTerminalReflect(repository, app.log);
  if (premiumAckTimerArmed(config)) {
    const scheduler = ackOptions.ackTimer ?? systemPremiumAckTimer;
    const timer = scheduler.setInterval(() => {
      // The sweep's own catch logs through the logger; if that log call (or
      // reading the error) throws, the promise rejects. Log once at ERROR
      // with a fixed code (no token, no message) so it is never an unhandled
      // rejection; the interval stays armed, so the next tick retries.
      runPremiumAckTimerSweep(app.log, {
        outbox: ackOutbox,
        reverify: (job) => verifyPurchase({
          platform: 'android',
          productId: job.productId,
          purchaseToken: job.purchaseToken,
        }, providers),
        acknowledge: providers.google.acknowledge?.bind(providers.google),
        onTerminal,
        schedule: ackTasks,
      }).catch(() => {
        try {
          app.log.error(
            { operation: 'premium_ack_sweep_timer', severity: 'ERROR', errorCode: PREMIUM_ACK_TIMER_TICK_REJECTED },
            PREMIUM_ACK_TIMER_TICK_REJECTED,
          );
        } catch {
          // The logger itself is failing; nothing safer to report to.
        }
      });
    }, PREMIUM_ACK_TIMER_INTERVAL_MS);
    (timer as { unref?: () => unknown } | null)?.unref?.();
    app.addHook('onClose', async () => scheduler.clearInterval(timer));
  }
  const rateLimit = createBillingIpRateLimit(
    config.billingRateLimitMax,
    config.billingRateLimitWindowMs,
    sharedWindowOverride ?? createSharedWindowStore(config),
  );
  // Must mirror /v1/ai/complete: attach the hook whenever auth is required,
  // regardless of authMode. authMode === 'fail_closed' resolves to
  // FailClosedAuthenticationService, which rejects every request with 401 —
  // omitting the hook here would silently let requests bypass auth instead.
  const authHook = config.authRequired
    ? requireAuth(createAuthenticationService(config))
    : null;

  app.post<{ Body: VerifyBody }>(
    '/v1/billing/verify',
    {
      schema: {
        body: verifyBodySchema,
      },
      preHandler: authHook ? [authHook, rateLimit] : [rateLimit],
      attachValidation: true,
    },
    async (request, reply) => {
      if (request.validationError) {
        return reply.code(200).send({
          status: 'unverified',
          reason: 'invalid_request',
        });
      }
      const body = request.body;
      const identityKey = request.identityKey?.trim() ?? '';
      if (authHook && !identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      const bindingKey = purchaseBindingKey(body.platform, body.purchaseToken);
      let owner: string | null = null;
      if (identityKey) {
        // Fast, non-authoritative pre-check only — skips a redundant
        // Apple/Google call when clearly owned by someone else already.
        // The actual security decision happens in the atomic claim below.
        owner = await repository.peekOwner(bindingKey);
        // D-186 — iOS: the atomic single-owner claim decides (refuse or
        // review); no early answer from this non-authoritative read.
        if (owner && owner !== identityKey && body.platform === 'android') {
          const bound = billingResult(
            'unverified',
            'purchase_bound_to_other_account',
          );
          logSafe(request.log, 'info', 'billing_verify', {
            requestId: request.requestId || String(request.id),
            operation: 'billing_verify',
            status: 422,
            errorCode: bound.reason,
          });
          return reply.code(200).send(bound);
        }
      }
      try {
        const verifyRequest = {
          platform: body.platform,
          productId: body.productId.trim(),
          purchaseToken: body.purchaseToken,
          transactionId: body.transactionId?.trim(),
        };
        // G10B P2-2 — snapshot time taken BEFORE the store request: a slow
        // read that started earlier never overwrites a newer reflection.
        const verifiedAtMs = Date.now();
        let result = await verifyPurchase(verifyRequest, providers);
        // IOS-REL-06A FINAL — facts of a JWS-only (review) Apple answer; null
        // for every Server API answer and for Android (behavior unchanged).
        const jwsOnly = body.platform === 'ios' ? appleJwsOnlyFacts(result) : null;
        const playTag = result.playAccountTag?.trim().toLowerCase() ?? '';
        const expectedTag = androidAccountTag(request.authSubject ?? '');
        if (playTag && expectedTag && playTag !== expectedTag) {
          result = billingResult('unverified', 'purchase_bound_to_other_account');
        }
        // SMD1-E1 — the verifier's `expiryAtMs` is an internal-only field
        // used to persist a real authoritative expiry snapshot; it must
        // never reach the client response (see BillingVerifyResult).
        const kind = productKind(body.productId.trim());
        const entitlement: EntitlementStatusMeta | undefined = kind
          ? {
              status: result.status,
              expiryAtMs: result.expiryAtMs ?? null,
              // IOS-REL-06A FINAL (3) — JWS-only: Apple's signed date orders
              // this snapshot against App Store notices (stamped with their
              // signed date), so a late older notice and an old JWS never
              // overwrite a newer state. Every other answer: unchanged.
              verifiedAtMs: jwsOnly?.signedDateMs ?? verifiedAtMs,
              kind,
            }
          : undefined;
        if (identityKey && result.status === 'active') {
          const ack = playAckWrite(body, identityKey, result);
          const claimMeta = {
            platform: body.platform,
            productId: body.productId.trim(),
            transactionId: body.transactionId?.trim(),
            // RP-02a — iOS: verified id from Apple (not the client field), so a
            // refund / revoke notice can find this binding. Android: absent.
            ...(body.platform === 'ios' && result.appleOriginalTransactionId
              ? { appleOriginalTransactionId: result.appleOriginalTransactionId }
              : {}),
            entitlement,
          };
          const durable = repository as EntitlementBindingRepository & {
            claimWithPlayAck?: (
              bindingKey: string,
              identityKey: string,
              meta: typeof claimMeta,
              ack: PlayAckWrite,
            ) => Promise<Awaited<ReturnType<EntitlementBindingRepository['claim']>>>;
          };
          let outcome: Awaited<ReturnType<EntitlementBindingRepository['claim']>> | null;
          // IOS-REL-06A FINAL (2) — JWS-only (review): an existing revocation
          // record of this subscription blocks an old / replayed JWS before any
          // claim or write. Null → no barrier (Server API answers, Android).
          const barrier = body.platform === 'ios' && jwsOnly
            ? await jwsOnlyRevocationBarrier(repository, jwsOnly)
            : null;
          if (barrier) {
            outcome = null;
            result = barrier;
            logSafe(request.log, 'warn', 'billing_ios_revocation_barrier', {
              requestId: request.requestId || String(request.id),
              operation: 'billing_ios_revocation_barrier',
              severity: 'WARNING' as const,
              errorCode: barrier.reason,
            });
          } else if (body.platform === 'ios') {
            // D-186 — single verified owner per iOS subscription.
            const ios = await claimIosPremium({
              repository,
              bindingKey,
              identityKey,
              meta: claimMeta,
              verified: result,
              appleAccountTokenFor,
            });
            outcome = ios.outcome;
            if (ios.result) result = ios.result;
            if (ios.logCode) {
              logSafe(request.log, ios.outcome ? 'info' : 'warn', 'billing_ios_ownership', {
                requestId: request.requestId || String(request.id),
                operation: 'billing_ios_ownership',
                ...(ios.outcome ? {} : { severity: 'WARNING' as const }),
                errorCode: ios.logCode,
                bindFailure: ios.detail,
              });
            }
          } else {
            outcome = ack && durable.claimWithPlayAck
              ? await durable.claimWithPlayAck(bindingKey, identityKey, claimMeta, ack)
              : await repository.claim(bindingKey, identityKey, claimMeta);
          }
          // D-203 — exhaustive: a new claim outcome is a compile error here,
          // never a silent grant / acknowledge.
          let granted = false;
          switch (outcome) {
            case null:
              // D-186 — iOS refused / review / unavailable: `result` is already
              // the non-active answer; nothing to acknowledge.
              break;
            case 'owned_by_other':
              result = billingResult(
                'unverified',
                'purchase_bound_to_other_account',
              );
              break;
            case 'account_deleted':
              // D-203 — same contract as the iOS claim: the claiming account is
              // deleted / being deleted → permanent refusal, no entitlement, no ack.
              result = billingResult('unverified', ACCOUNT_DELETED_REASON);
              break;
            case 'error':
              // Storage failure must never silently grant an entitlement.
              // Do not acknowledge a purchase the entitlement write did not keep.
              result = billingResult('error', 'entitlement_binding_unavailable');
              break;
            case 'claimed':
            case 'already_owned':
              granted = true;
              break;
            default: {
              const unhandled: never = outcome;
              throw new Error(`unhandled_claim_outcome:${String(unhandled)}`);
            }
          }
          if (granted) {
            const settled = await settlePremiumPlayAckDetailed({
              request: verifyRequest,
              result,
              identityKey,
              outbox: ackOutbox,
              acknowledge: providers.google.acknowledge?.bind(providers.google),
              nowMs: Date.now(),
              // G10C — a failed attempt schedules its own wake at nextAttemptAtMs.
              schedule: ackTasks,
            });
            // G10C P2-2 — settle-time alert: counts and a code only.
            const settleConfig = settled.signals.config > 0 || settled.signals.scheduleFailed > 0 || settled.errorCode === 'owner_ineligible';
            if (settleConfig || settled.attention > 0) {
              logSafe(request.log, settleConfig ? 'error' : 'warn', 'premium_ack_settle', {
                requestId: request.requestId || String(request.id),
                operation: 'premium_ack_settle',
                severity: settleConfig ? 'ERROR' : 'WARNING',
                errorCode: settled.errorCode ?? (settled.signals.scheduleFailed > 0 ? 'schedule_failed' : undefined),
                ackAttention: settled.attention,
                ackConfig: settled.signals.config || undefined,
                ackScheduleFailed: settled.signals.scheduleFailed || undefined,
              });
            }
          }
        } else if (
          identityKey && owner === identityKey && entitlement
          && (body.platform !== 'android' || reflectDisposition(result) === 'write')
          // IOS-REL-06A — an App Store environment / configuration refusal
          // says nothing about the stored entitlement: write nothing, so an
          // existing Premium is never revoked by it (no destructive change).
          && !(body.platform === 'ios' && IOS_ENVIRONMENT_REFUSALS.has(result.reason ?? ''))
        ) {
          // SMD1-E1 — a non-active outcome (expired/revoked/inactive/etc.)
          // for a binding this identity already owns must be reflected,
          // never left showing the last-known `active` snapshot forever.
          // Ownership itself is untouched — ownership can only ever be
          // granted by `claim()` above.
          // G10B — Android: only a definitive Play answer is written (same
          // classification as the notice reflection). A transient/uncertain
          // one (provider, network, 429/5xx, 401/403, not configured,
          // unknown state, account-tag mismatch) keeps the existing snapshot.
          // iOS is unchanged here (Apple path out of G10B scope).
          await repository.recordStatus(bindingKey, identityKey, entitlement);
        }
        logSafe(request.log, 'info', 'billing_verify', {
          requestId: request.requestId || String(request.id),
          operation: 'billing_verify',
          status: mapLogStatus(result.status),
          errorCode: result.reason,
          identityPresent: Boolean(request.authSubject),
        });
        // Allowlisted response — `expiryAtMs` (and any future internal-only
        // field) never reaches the client, by construction.
        const wire: BillingVerifyResult = result.reason
          ? { status: result.status, reason: result.reason }
          : { status: result.status };
        return reply.code(200).send(wire);
      } catch {
        logSafe(request.log, 'error', 'billing_verify_error', {
          requestId: request.requestId || String(request.id),
          operation: 'billing_verify',
          errorCode: 'internal_error',
        });
        return reply.code(200).send({
          status: 'error',
          reason: 'internal_error',
        });
      }
    },
  );
  app.post(
    '/v1/billing/account-tag',
    { preHandler: authHook ? [authHook] : [] },
    async (request, reply) => {
      const subject = request.authSubject?.trim() ?? '';
      const identityKey = request.identityKey?.trim() ?? '';
      const tag = androidAccountTag(subject);
      if (!accountTags || !tag || !identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      try {
        await accountTags.remember({
          tag,
          subject,
          identityKey,
          atMs: Date.now(),
        });
      } catch (error) {
        // E-06 — deleted account: no tag row comes back (deletion barrier).
        if (findAccountDeletedError(error)) {
          return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
        }
        throw error;
      }
      // D-186 — the server's Apple account UUID for iOS Premium purchases,
      // independent of the fortune pack flag. Unavailable → field absent, and
      // the client must not start an iOS purchase without it (fail closed).
      const appleAccountToken = await appleAccountTokenOrNull(appleAccountTokenFor, identityKey);
      if (!appleAccountToken && appleAccountTokenFor) {
        logSafe(request.log, 'warn', 'billing_account_tag', {
          requestId: request.requestId || String(request.id),
          operation: 'billing_account_tag',
          errorCode: 'apple_account_token_unavailable',
        });
      }
      return reply.code(200).send(
        appleAccountToken ? { androidTag: tag, appleAccountToken } : { androidTag: tag },
      );
    },
  );
  await attachPremiumAckSweep(app, config, providers, ackOutbox, onTerminal, ackTasks);
}

/**
 * G10B — reflects the definitive Play answer the ack close was based on
 * (P2-1: no second Play call) onto the existing binding only; never claims
 * or grants. A reflection that could not be written is logged as a warning
 * with a reason code and a count only (no token, no identity).
 */
export function premiumTerminalReflect(
  repository: EntitlementBindingRepository,
  log?: FastifyBaseLogger,
): AckTerminalHook {
  return async (job, verified, readStartedAtMs) => {
    const outcome = await reflectVerifiedPremiumStatus({
      purchaseToken: job.purchaseToken,
      productId: job.productId,
      repository,
      verified,
      readStartedAtMs,
    });
    if (outcome.result === 'retry' && log) {
      logSafe(log, 'warn', 'premium_terminal_reflect', {
        requestId: createRequestId(),
        operation: 'premium_terminal_reflect',
        errorCode: `retry_${outcome.reason}`.slice(0, 64),
        ackAttention: 1,
      });
    }
    return outcome;
  };
}

/** D-186 — valid lower-case server UUID of an identity, or null (never throws). */
async function appleAccountTokenOrNull(
  source: ((identityKey: string) => Promise<string>) | undefined,
  identityKey: string,
): Promise<string | null> {
  if (!source || !identityKey) return null;
  try {
    const value = (await source(identityKey))?.trim().toLowerCase() ?? '';
    return isAppleAccountToken(value) ? value : null;
  } catch {
    return null;
  }
}

type IosClaimDecision = {
  /**
   * Granted claim outcome; null → `result` holds the non-active answer.
   * D-189 — a granted outcome may also carry `result` (same active verify
   * result, reason `ownership_recovered`).
   */
  outcome: 'claimed' | 'already_owned' | null;
  result?: BillingVerifyResult;
  /** Fixed log code (never a token, id or identity). */
  logCode?: string;
  detail?: string;
};

/**
 * D-186 — iOS Premium single-owner claim. The client's version, user id or
 * transaction id is never ownership proof: only the VERIFIED Apple
 * transaction (appAccountToken, original transaction id, ownership type)
 * compared with the server's own UUID for this identity. Fail closed: no
 * UUID source, no durable single-owner repository, no verified original id,
 * or a storage failure → no entitlement.
 */
async function claimIosPremium(input: {
  repository: EntitlementBindingRepository;
  bindingKey: string;
  identityKey: string;
  meta: Parameters<EntitlementBindingRepository['claim']>[2];
  verified: BillingVerifyResult;
  appleAccountTokenFor?: (identityKey: string) => Promise<string>;
}): Promise<IosClaimDecision> {
  const unavailable = (detail: string): IosClaimDecision => ({
    outcome: null,
    result: billingResult('error', IOS_OWNERSHIP_UNAVAILABLE_REASON),
    logCode: IOS_OWNERSHIP_UNAVAILABLE_REASON,
    detail,
  });
  if (!input.appleAccountTokenFor) return unavailable('token_source_missing');
  if (!input.repository.claimAppleSubscription) return unavailable('repository_unsupported');
  const originalId = input.verified.appleOriginalTransactionId?.trim() ?? '';
  if (!originalId) return unavailable('original_id_missing');
  const verifiedToken = input.verified.appleAppAccountToken?.trim().toLowerCase() ?? '';
  let tokenProof: AppleTokenProof = 'absent';
  if (verifiedToken && isAppleAccountToken(verifiedToken)) {
    const expected = await appleAccountTokenOrNull(input.appleAccountTokenFor, input.identityKey);
    if (!expected) return unavailable('token_source_failed');
    tokenProof = expected === verifiedToken ? 'match' : 'mismatch';
  }
  const claimed = await input.repository.claimAppleSubscription(
    input.bindingKey,
    input.identityKey,
    input.meta,
    {
      originalTransactionId: originalId,
      tokenProof,
      familyShared: input.verified.appleInAppOwnershipType === 'FAMILY_SHARED',
      ...(verifiedToken && isAppleAccountToken(verifiedToken) ? { latestAppAccountToken: verifiedToken } : {}),
    },
  );
  switch (claimed.outcome) {
    case 'claimed':
    case 'already_owned':
      // D-189 — first verify after an operator grant: same entitlement, a
      // one-time `ownership_recovered` reason (status + reason only on the wire).
      if (claimed.recovered === true) {
        return {
          outcome: claimed.outcome,
          result: { ...input.verified, reason: IOS_OWNERSHIP_RECOVERED_REASON },
          logCode: IOS_OWNERSHIP_RECOVERED_REASON,
        };
      }
      return claimed.proof === 'legacy'
        ? { outcome: claimed.outcome, logCode: 'ios_ownership_legacy_unbound' }
        : { outcome: claimed.outcome };
    case 'review_denied':
      // D-189 — the operator denied this requester: no re-listing, no write.
      return {
        outcome: null,
        result: billingResult('unverified', IOS_OWNERSHIP_DENIED_REASON),
        logCode: 'ios_ownership_review_denied',
      };
    case 'needs_review':
      return {
        outcome: null,
        result: billingResult('unverified', IOS_OWNERSHIP_REVIEW_REASON),
        logCode: 'ios_ownership_needs_review',
        detail: claimed.reviewReason,
      };
    case 'owned_by_other':
      return { outcome: null, result: billingResult('unverified', 'purchase_bound_to_other_account') };
    case 'account_deleted':
      return { outcome: null, result: billingResult('unverified', ACCOUNT_DELETED_REASON) };
    default:
      // D-189 — a transient iOS ownership failure is reported as such
      // (`ownership_check_unavailable`), never as a permanent denial.
      return {
        outcome: null,
        result: billingResult('error', IOS_OWNERSHIP_UNAVAILABLE_REASON),
        logCode: 'ios_ownership_store_error',
      };
  }
}

function playAckWrite(
  body: VerifyBody,
  identityKey: string,
  result: BillingVerifyResult,
): PlayAckWrite | null {
  if (body.platform !== 'android' || result.acknowledgementPending !== true) return null;
  // G10A — internal purchase time (never on the wire) bounds the ack budget.
  const purchaseTimeMs = readPurchaseTimeMs(result);
  // D-216 — shared builder: id = ackJobId = binding document id; owner fields
  // follow the Faz 1 gate (closed: legacy `identityKey`). Null (gate open,
  // not a verified `sub:` identity) → claim without a job (fail closed for
  // the acknowledge only; the binding / entitlement decision is unchanged).
  return premiumPlayAckWrite({
    identityKey,
    productId: body.productId.trim(),
    purchaseToken: body.purchaseToken,
    nowMs: Date.now(),
    ...(purchaseTimeMs != null ? { purchaseTimeMs } : {}),
  });
}

function mapLogStatus(status: string): number {
  switch (status) {
    case 'active':
      return 200;
    case 'pending':
      return 202;
    case 'expired':
    case 'inactive':
      return 403;
    default:
      return 422;
  }
}

/** IP sliding-window limiter — billing uses Firebase identity when configured. */
function createBillingIpRateLimit(max: number, windowMs: number, shared?: SharedWindowStore) {
  const hits = new Map<string, number[]>();
  return async function billingRateLimit(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const key = `billing:${request.ip || 'unknown'}`;
    if (shared && !(await shared.consume('billing', key, max, windowMs))) {
      await reply.code(200).send({ status: 'error', reason: 'rate_limited' }); return;
    }
    if (shared) return;
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= max) {
      await reply.code(200).send({
        status: 'error',
        reason: 'rate_limited',
      });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
  };
}

export async function attachPremiumAckSweep(
  app: Parameters<typeof registerBillingRoutes>[0],
  config: AppConfig,
  providers: ReturnType<typeof createBillingProviders>,
  outbox: ReturnType<typeof createPremiumAckOutbox>,
  onTerminal?: AckTerminalHook,
  schedule?: PremiumAckTaskScheduler,
): Promise<void> {
  await registerPremiumAckSweepRoute(app, config, {
    outbox,
    reverify: (job) => verifyPurchase({
      platform: 'android',
      productId: job.productId,
      purchaseToken: job.purchaseToken,
    }, providers),
    acknowledge: providers.google.acknowledge?.bind(providers.google),
    onTerminal,
    schedule,
  });
}
