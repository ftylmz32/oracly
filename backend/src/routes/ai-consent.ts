/** Authenticated consent record. The client does not choose the clock or the text version. */
import type { FastifyInstance } from 'fastify';
import { createAuthenticationService } from '../auth/create-auth.js';
import type { AppConfig } from '../config.js';
import { ErrorCode, errorEnvelope } from '../errors.js';
import { requireAuth } from '../middleware/auth.js';
import {
  AI_CONSENT_TEXT_VERSION,
  type AiConsentRecords,
} from '../privacy/ai-consent-record.js';

export async function registerAiConsentRoute(
  app: FastifyInstance,
  config: AppConfig,
  records: AiConsentRecords,
): Promise<void> {
  const auth = config.authRequired
    ? requireAuth(createAuthenticationService(config))
    : null;
  app.post(
    '/v1/privacy/ai-consent',
    { preHandler: auth ? [auth] : [] },
    async (request, reply) => {
      const owner = request.identityKey?.trim() ?? '';
      const body = request.body as { allowed?: unknown } | null;
      if (!owner || !body || typeof body.allowed !== 'boolean') {
        return reply.code(400).send(errorEnvelope(ErrorCode.invalidRequest));
      }
      const updatedAtMs = Date.now();
      await records.save({
        ownerUid: owner,
        allowed: body.allowed,
        textVersion: AI_CONSENT_TEXT_VERSION,
        updatedAtMs,
      });
      return reply.code(200).send({
        allowed: body.allowed,
        textVersion: AI_CONSENT_TEXT_VERSION,
        updatedAtMs,
      });
    },
  );
}
