/**
 * Personal text and images reach OpenAI only when the caller states consent.
 * Tests leave enforcement off so existing fixtures stay valid. A header of
 * "0" is always a refusal, including in tests.
 */
import type { FastifyReply, FastifyRequest } from 'fastify';
import { ErrorCode, errorEnvelope } from '../errors.js';
import type { AiConsentRecords } from './ai-consent-record.js';
import { consentAllowsTransfer } from './ai-consent-record.js';

export const AI_CONSENT_HEADER = 'x-oracly-ai-consent';

export function thirdPartyConsentEnforced(): boolean {
  return process.env.NODE_ENV !== 'test' || process.env.ORACLY_AI_CONSENT_ENFORCED === '1';
}

let boundConsentRecords: AiConsentRecords | null = null;

/** Production binds this before serving. Tests leave it unset. */
export function bindAiConsentRecords(records: AiConsentRecords | null): void {
  boundConsentRecords = records;
}

export function activeAiConsentRecords(): AiConsentRecords | null {
  return boundConsentRecords;
}

export async function refuseWithoutThirdPartyConsent(
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<boolean> {
  const records = boundConsentRecords;
  if (records) {
    const owner = request.identityKey?.trim() ?? '';
    const row = owner ? await records.get(owner) : null;
    if (consentAllowsTransfer(row, owner)) return false;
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
