/**
 * Personal text and images reach OpenAI only when the caller has consented.
 *
 * G10F-CONSENT-HARDENING — the consent store is bound PER Fastify instance
 * (a symbol-keyed instance decoration set once by buildServer), never in a
 * module global: one server's store cannot leak into another instance, and
 * building a second instance cannot reset or replace the first one's store.
 *
 * Decision order for a gated request:
 *  1. no binding on the instance (route registered outside buildServer) →
 *     refused (fail closed);
 *  2. a bound server record store → the record alone decides; the HTTP header
 *     is ignored (a store read error propagates → fail-closed 500);
 *  3. a locked environment (production / staging) without a store → refused;
 *     the header can never substitute for the server record there (buildServer
 *     already refuses to start in that state);
 *  4. development / test without a store → the legacy header rule. Tests leave
 *     enforcement off so existing fixtures stay valid; a header of "0" is
 *     always a refusal, including in tests.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode, errorEnvelope } from '../errors.js';
import type { AiConsentRecords } from './ai-consent-record.js';
import { consentAllowsTransfer } from './ai-consent-record.js';

export const AI_CONSENT_HEADER = 'x-oracly-ai-consent';

/** Startup configuration error: a locked environment has no durable consent store. */
export const AI_CONSENT_STORE_UNAVAILABLE = 'ai_consent_store_unavailable';
/** Startup configuration error: a locked environment's worker has no consent gate. */
export const AI_CONSENT_WORKER_GATE_MISSING = 'ai_consent_worker_gate_missing';

/** Thrown by buildServer at startup only. The message is the fixed code, never a value. */
export class AiConsentStartupError extends Error {
  constructor(readonly code: typeof AI_CONSENT_STORE_UNAVAILABLE | typeof AI_CONSENT_WORKER_GATE_MISSING) {
    super(code);
    this.name = 'AiConsentStartupError';
  }
}

export function thirdPartyConsentEnforced(): boolean {
  return process.env.NODE_ENV !== 'test' || process.env.ORACLY_AI_CONSENT_ENFORCED === '1';
}

export type AiConsentBinding = {
  /** Server record store; null only in development / test. */
  readonly records: AiConsentRecords | null;
  /** production / staging (isLockedAppEnv). */
  readonly locked: boolean;
};

/** Module-private key: no other module can read or overwrite the binding by name. */
const CONSENT_BINDING = Symbol('oracly.aiConsentBinding');

/**
 * Binds the consent store to ONE Fastify instance. Call once, before any
 * route is registered (encapsulated children inherit it). A second call on
 * the same instance throws instead of replacing the store.
 */
export function bindAiConsentToServer(app: FastifyInstance, binding: AiConsentBinding): void {
  if (app.hasDecorator(CONSENT_BINDING)) {
    throw new Error('ai_consent_binding_already_set');
  }
  app.decorate(CONSENT_BINDING, Object.freeze({ records: binding.records, locked: binding.locked }));
}

/** The binding of the instance that serves this request (null when unbound). */
export function aiConsentBindingOf(server: FastifyInstance | undefined | null): AiConsentBinding | null {
  if (!server) return null;
  const value = (server as unknown as Record<symbol, unknown>)[CONSENT_BINDING];
  if (!value || typeof value !== 'object') return null;
  return value as AiConsentBinding;
}

export async function refuseWithoutThirdPartyConsent(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  const binding = aiConsentBindingOf((request as { server?: FastifyInstance }).server);
  if (!binding) {
    await reply.code(403).send(errorEnvelope(ErrorCode.aiConsentRequired));
    return true;
  }
  const records = binding.records;
  if (records) {
    const owner = request.identityKey?.trim() ?? '';
    // A read error is NOT "no record": it propagates to the error handler
    // (fail-closed 500, no provider call, no error text in the body).
    const row = owner ? await records.get(owner) : null;
    if (consentAllowsTransfer(row, owner)) return false;
    await reply.code(403).send(errorEnvelope(ErrorCode.aiConsentRequired));
    return true;
  }
  if (binding.locked) {
    await reply.code(403).send(errorEnvelope(ErrorCode.aiConsentRequired));
    return true;
  }
  if (allowsThirdPartyTransfer(request.headers[AI_CONSENT_HEADER])) return false;
  await reply.code(403).send(errorEnvelope(ErrorCode.forbidden));
  return true;
}

export function allowsThirdPartyTransfer(
  header: unknown,
  enforced = thirdPartyConsentEnforced(),
): boolean {
  const raw = Array.isArray(header) ? header[0] : header;
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (value === '0') return false;
  if (!enforced) return true;
  return value === '1';
}
