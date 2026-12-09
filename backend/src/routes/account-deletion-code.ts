/**
 * v13 — deletion code routes.
 *
 *   POST /v1/account/deletion-code   (signed-in app: Firebase token + App Check)
 *     Issues a new one-time code for the CALLER's account only. The code is
 *     in the response body once and never logged or stored in clear.
 *
 *   POST /v1/account/deletion/web    (public web page, no app session)
 *     Body `{ code, confirm: true }`. A valid pending code runs the SAME v12
 *     deletion (`deleteForIdentity`) for the account it was issued to, after
 *     deleting that account's Firebase Authentication user. `completed` is
 *     answered only once the deletion receipt is `accepted`; any failure
 *     answers `retry`, and the same code resumes the work.
 *
 * Ownership never comes from the request: the code's server-side record is
 * the only thing that selects an account, and only a digest of an issued
 * code finds it. A Firebase UID, an order number or a guess finds nothing.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { durableFirestoreFor } from '../firestore-client-factory.js';
import type { AppConfig } from '../config.js';
import { createAuthenticationService } from '../auth/create-auth.js';
import { createAppCheckVerifier, type AppCheckVerifier } from '../auth/app-check.js';
import { requireAppCheck } from '../middleware/app-check.js';
import { requireAuth } from '../middleware/auth.js';
import { ErrorCode, errorEnvelope, successEnvelope } from '../errors.js';
import { createAccountDeletionRepository, type AccountDeletionRepository } from '../account/account-deletion.js';
import {
  FirestoreDeletionCodeStore,
  normalizeDeletionCode,
  type DeletionCodeStore,
} from '../account/deletion-code.js';
import { createFirebaseAuthUserDeleter, type FirebaseAuthUserDeleter } from '../account/firebase-auth-deleter.js';
import { createSharedWindowStore, type SharedWindowStore } from '../rate-limit/shared-window-store.js';

export const DEFAULT_DELETION_WEB_ORIGINS = [
  'https://oracly-7f613.web.app',
  'https://oracly-7f613.firebaseapp.com',
];

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const DELETION_WEB_LIMITS = {
  perClientPerHour: 10,
  globalPerHour: 300,
  issuePerAccountPerDay: 5,
};

export type DeletionCodeRouteOptions = {
  repository?: AccountDeletionRepository;
  codes?: DeletionCodeStore;
  authUsers?: FirebaseAuthUserDeleter;
  appCheck?: AppCheckVerifier;
  sharedWindowStore?: SharedWindowStore;
  webOrigins?: string[];
};

class FailClosedDeletionCodeStore implements DeletionCodeStore {
  async issue(): Promise<string | null> { throw new Error('deletion_code_storage_unavailable'); }
  async resolve(): Promise<never> { throw new Error('deletion_code_storage_unavailable'); }
  async markRedeeming(): Promise<void> { throw new Error('deletion_code_storage_unavailable'); }
}

/** WP4 (D-198): durable required; client from the WP3 factory (registered target only). */
export function createDeletionCodeStore(config: AppConfig): DeletionCodeStore {
  if (!config.firebaseProjectId || !config.entitlementDurableRequired) return new FailClosedDeletionCodeStore();
  try {
    return new FirestoreDeletionCodeStore(durableFirestoreFor(config));
  } catch {
    return new FailClosedDeletionCodeStore();
  }
}

/** The client address Cloud Run appended (last X-Forwarded-For entry; any
 * earlier entries are caller-controlled), else the socket address. */
export function clientAddress(request: FastifyRequest): string {
  const header = request.headers['x-forwarded-for'];
  const raw = Array.isArray(header) ? header.join(',') : header;
  const last = raw?.split(',').map((part) => part.trim()).filter(Boolean).pop();
  return last || request.ip || 'unknown';
}

/** Same store as the AI and billing limits: in production (durable
 * entitlements) a Firestore window shared by every Cloud Run instance, keyed
 * by a SHA-256 digest (no raw IP stored), fail-closed when it cannot be built. */
function windowLimiter(store: SharedWindowStore) {
  return (scope: string, key: string, max: number, windowMs: number): Promise<boolean> =>
    store.consume(scope, key, max, windowMs);
}

export async function registerAccountDeletionCodeRoutes(
  app: FastifyInstance,
  config: AppConfig,
  options: DeletionCodeRouteOptions = {},
): Promise<void> {
  const auth = requireAuth(createAuthenticationService(config));
  const appCheck = requireAppCheck(options.appCheck ?? createAppCheckVerifier(config));
  const repository = options.repository ?? createAccountDeletionRepository(config);
  const codes = options.codes ?? createDeletionCodeStore(config);
  const authUsers = options.authUsers ?? createFirebaseAuthUserDeleter(config);
  const origins = new Set(options.webOrigins ?? DEFAULT_DELETION_WEB_ORIGINS);
  const limit = windowLimiter(options.sharedWindowStore ?? createSharedWindowStore(config));

  const noStore = (reply: FastifyReply) => reply.header('cache-control', 'no-store');

  app.post('/v1/account/deletion-code', { preHandler: [auth, appCheck] }, async (request, reply) => {
    noStore(reply);
    const identityKey = request.identityKey;
    const subject = request.authSubject;
    if (!identityKey || !subject) return reply.code(401).send(errorEnvelope(ErrorCode.unauthorized));
    try {
      if (!(await limit('deletion-code-issue', identityKey, DELETION_WEB_LIMITS.issuePerAccountPerDay, DAY))) {
        return reply.code(429).send(errorEnvelope(ErrorCode.rateLimited));
      }
      const code = await codes.issue(identityKey, subject);
      if (!code) return reply.code(409).send(errorEnvelope(ErrorCode.forbidden));
      return reply.code(201).send(successEnvelope({ code }));
    } catch {
      return reply.code(503).send(errorEnvelope(ErrorCode.noConfiguration));
    }
  });

  const webPath = '/v1/account/deletion/web';
  const cors = (request: FastifyRequest, reply: FastifyReply) => {
    const origin = request.headers.origin;
    reply.header('vary', 'Origin');
    if (typeof origin === 'string' && origins.has(origin)) {
      reply.header('access-control-allow-origin', origin);
      reply.header('access-control-allow-methods', 'POST');
      reply.header('access-control-allow-headers', 'content-type');
      reply.header('access-control-max-age', '600');
    }
  };

  app.options(webPath, async (request, reply) => {
    cors(request, reply);
    return reply.code(204).send();
  });

  // CORS headers go on in onRequest so that even a body-parse rejection
  // (handled by the global error handler) is readable by the page.
  app.post(webPath, { onRequest: async (request, reply) => { cors(request, reply); } }, async (request, reply) => {
    noStore(reply);
    const answer = (status: number, outcome: string) => {
      request.log.info({ event: 'account_deletion_web', outcome }, 'account deletion web request');
      return reply.code(status).send(status === 200
        ? successEnvelope({ status: outcome })
        : { ...errorEnvelope(outcomeCode(outcome)), status: outcome });
    };
    try {
      if (!(await limit('deletion-web-client', clientAddress(request), DELETION_WEB_LIMITS.perClientPerHour, HOUR))
        || !(await limit('deletion-web-global', 'all', DELETION_WEB_LIMITS.globalPerHour, HOUR))) {
        return answer(429, 'rate_limited');
      }
    } catch {
      return answer(503, 'retry');
    }
    const body = request.body as { code?: unknown; confirm?: unknown } | undefined;
    const code = normalizeDeletionCode(body?.code);
    if (!code || body?.confirm !== true) return answer(400, 'invalid_request');

    try {
      const resolved = await codes.resolve(code);
      if (resolved.kind === 'unknown') return answer(403, 'not_verified');
      if (resolved.kind === 'completed') {
        return resolved.receiptAccepted ? answer(200, 'completed') : answer(503, 'retry');
      }
      await codes.markRedeeming(resolved.docId, resolved.identityKey);
      await authUsers.deleteUser(resolved.subject);
      const receipt = await repository.deleteForIdentity(resolved.identityKey);
      if (receipt.status !== 'accepted') return answer(503, 'retry');
      return answer(200, 'completed');
    } catch {
      return answer(503, 'retry');
    }
  });
}

function outcomeCode(outcome: string) {
  switch (outcome) {
    case 'rate_limited': return ErrorCode.rateLimited;
    case 'invalid_request': return ErrorCode.invalidRequest;
    case 'not_verified': return ErrorCode.forbidden;
    default: return ErrorCode.noConfiguration;
  }
}
