/**
 * GET /v1/deep-tarot/passes — the signed-in account's OWN Deep Tarot pass
 * balance (read-only). Auth + App Check like every protected route; no query
 * parameters (nobody can name another account). Storage errors answer 503 —
 * never a made-up count. The count only lets a client offer Deep Tarot;
 * the server still reserves a pass on every reading.
 */
import type { FastifyInstance } from 'fastify';
import type { AppCheckVerifier } from '../auth/app-check.js';
import { createAppCheckVerifier } from '../auth/app-check.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import { createIdentityRateLimit } from '../middleware/rate-limit.js';
import type { SharedWindowStore } from '../rate-limit/shared-window-store.js';
import { systemClock, toEpochMs, type ServerClock } from '../reading/clock.js';
import type { DeepTarotPassLedger } from '../reading/deep-tarot-passes.js';

export async function registerDeepTarotPassRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: {
    passes?: DeepTarotPassLedger;
    appCheck?: AppCheckVerifier;
    clock?: ServerClock;
    sharedWindowStore?: SharedWindowStore;
  } = {},
): Promise<void> {
  const auth = config.authRequired ? requireAuth(createAuthenticationService(config)) : null;
  const appCheck = requireAppCheck(options.appCheck ?? createAppCheckVerifier(config));
  const rateLimit = createIdentityRateLimit(60, 900_000, options.sharedWindowStore, 'deep_tarot_passes');
  const clock = options.clock ?? systemClock();

  app.get(
    '/v1/deep-tarot/passes',
    { preHandler: auth ? [auth, appCheck, rateLimit] : [appCheck, rateLimit] },
    async (request, reply) => {
      const identity = request.identityKey?.trim() ?? '';
      if (!identity) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
      if ((request.raw.url?.split('?')[1] ?? '').length > 0) {
        return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      }
      if (!options.passes) {
        return reply.code(200).send({ available: 0, reserved: 0, mode: config.deepTarotAccessMode });
      }
      try {
        const balance = await options.passes.balance(identity, toEpochMs(clock.now()));
        return reply.code(200).send({ ...balance, mode: config.deepTarotAccessMode });
      } catch {
        return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
      }
    },
  );
}
