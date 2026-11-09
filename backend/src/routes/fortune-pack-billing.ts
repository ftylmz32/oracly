/**
 * Verified consumable fortune-pack purchases.
 * Premium /v1/billing/verify is unchanged. This route grants credits only
 * when the paid-reading flag and the configured catalog are both active.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { loadFortunePackCatalog } from '../billing/fortune-pack-catalog.js';
import { androidAccountTag } from '../billing/fortune-account-tag.js';
import { createFortunePackService } from '../billing/fortune-pack-service.js';
import {
  createFortunePackVerifier,
  type FortunePackVerifier,
} from '../billing/fortune-pack-store.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { logSafe } from '../logging.js';
import { requireAuth } from '../middleware/auth.js';
import type { FirestoreReadingCreditLedger } from '../reading/reading-credit-ledger.js';
import type { SharedWindowStore } from '../rate-limit/shared-window-store.js';

const verifyBodySchema = {
  type: 'object',
  additionalProperties: false,
  required: ['platform', 'productId', 'purchaseToken'],
  properties: {
    platform: { type: 'string', enum: ['android', 'ios'] },
    productId: { type: 'string', minLength: 1, maxLength: 128 },
    purchaseToken: { type: 'string', minLength: 1, maxLength: 64 * 1024 },
    transactionId: { type: 'string', minLength: 1, maxLength: 128 },
    clientFinished: { type: 'boolean' },
  },
} as const;

type VerifyBody = {
  platform: 'android' | 'ios';
  productId: string;
  purchaseToken: string;
  transactionId?: string;
  clientFinished?: boolean;
};

export type FortunePackRouteOptions = {
  ledger?: FirestoreReadingCreditLedger | null;
  verifier?: FortunePackVerifier;
  sharedWindowStore?: SharedWindowStore;
};

export async function registerFortunePackRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: FortunePackRouteOptions = {},
): Promise<void> {
  const catalog = loadFortunePackCatalog(config.fortunePackIds, {
    listed: config.fortunePacksListed,
  });
  const service = createFortunePackService({
    enabled: config.paidReadingCreditsRequired,
    catalog,
    ledger: options.ledger ?? null,
    verifier: options.verifier ?? createFortunePackVerifier(config),
    playPackageName: config.playPackageName,
    appleBundleId: config.appleBundleId,
  });
  const authHook = config.authRequired ? requireAuth(createAuthenticationService(config)) : null;
  const rateLimit = createIpLimit(config.billingRateLimitMax, config.billingRateLimitWindowMs, options.sharedWindowStore);

  app.post<{ Body: VerifyBody }>(
    '/v1/billing/fortune-packs/verify',
    {
      schema: { body: verifyBodySchema },
      preHandler: authHook ? [authHook, rateLimit] : [rateLimit],
      attachValidation: true,
    },
    async (request, reply) => {
      if (request.validationError) {
        return reply.code(200).send({ status: 'rejected', reason: 'invalid_request' });
      }
      const identityKey = request.identityKey?.trim() ?? '';
      if (authHook && !identityKey) {
        return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      }
      if (!config.paidReadingCreditsRequired) {
        return reply.code(200).send({ status: 'rejected', reason: 'fortune_packs_disabled' });
      }
      const body = request.body;
      const expectedAccountTag = await expectedTag(
        body.platform,
        request.authSubject ?? '',
        identityKey,
        options.ledger ?? null,
      );
      if (!expectedAccountTag) {
        return reply.code(200).send({ status: 'rejected', reason: 'account_unbound' });
      }
      const result = await service.fulfill({
        ownerUserId: identityKey,
        platform: body.platform,
        productId: body.productId,
        purchaseToken: body.purchaseToken,
        transactionId: body.transactionId,
        clientFinished: body.clientFinished,
        expectedAccountTag,
      });
      logSafe(request.log, 'info', 'fortune_pack_verify', {
        requestId: request.requestId || String(request.id),
        operation: 'fortune_pack_verify',
        status: result.status === 'granted' || result.status === 'replayed' ? 200 : 422,
        errorCode: 'reason' in result ? result.reason : undefined,
      });
      return reply.code(200).send(result);
    },
  );

  app.post(
    '/v1/billing/fortune-packs/account-tag',
    { preHandler: authHook ? [authHook, rateLimit] : [rateLimit] },
    async (request, reply) => {
      if (!config.paidReadingCreditsRequired) {
        return reply.code(200).send({ status: 'rejected', reason: 'fortune_packs_disabled' });
      }
      const identityKey = request.identityKey?.trim() ?? '';
      const androidTag = androidAccountTag(request.authSubject ?? '');
      if (!identityKey || !androidTag || !options.ledger) {
        return reply.code(200).send({ status: 'rejected', reason: 'account_unbound' });
      }
      const appleAccountToken = await options.ledger.ensureAppleAccountToken(identityKey);
      logSafe(request.log, 'info', 'fortune_pack_account_tag', {
        requestId: request.requestId || String(request.id),
        operation: 'fortune_pack_account_tag',
        status: 200,
      });
      return reply.code(200).send({
        status: 'ready',
        androidTag,
        appleAccountToken,
      });
    },
  );
}

async function expectedTag(
  platform: 'android' | 'ios',
  subject: string,
  identityKey: string,
  ledger: FirestoreReadingCreditLedger | null,
): Promise<string | null> {
  if (platform === 'android') return androidAccountTag(subject);
  if (!ledger || !identityKey.trim()) return null;
  return ledger.ensureAppleAccountToken(identityKey);
}

function createIpLimit(max: number, windowMs: number, shared?: SharedWindowStore) {
  const hits = new Map<string, number[]>();
  return async function fortunePackRateLimit(request: FastifyRequest, reply: FastifyReply): Promise<void> {
    const key = `fortune-pack:${request.ip || 'unknown'}`;
    if (shared && !(await shared.consume('fortune-pack', key, max, windowMs))) {
      await reply.code(200).send({ status: 'error', reason: 'rate_limited' });
      return;
    }
    if (shared) return;
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((at) => now - at < windowMs);
    if (recent.length >= max) {
      await reply.code(200).send({ status: 'error', reason: 'rate_limited' });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
  };
}
