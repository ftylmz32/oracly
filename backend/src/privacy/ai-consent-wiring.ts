/**
 * G10F-CONSENT-HARDENING (D-102 S3) — the startup consent wiring, extracted
 * verbatim from index.ts so it can be exercised behaviourally:
 *  1. the env-aware factory builds the consent store (null only in
 *     production / staging without a durable store — the server start is
 *     then refused with `ai_consent_store_unavailable`);
 *  2. the worker consent gate is installed on the processor and reads the
 *     SAME store immediately before any provider call; without a store the
 *     gate always answers false (fail closed).
 * No env read, no override, no bypass: the caller passes the store it gets
 * back unchanged to the server builder.
 */
import type { FirestoreLike } from '../billing/entitlement-repository.js';
import type { AppConfig } from '../config.js';
import type { ReadingProcessor } from '../reading/reading-processor.js';
import {
  consentAllowsTransfer,
  createAiConsentRecordsForEnv,
  type AiConsentRecords,
} from './ai-consent-record.js';

export function wireAiConsent(
  config: AppConfig,
  firestore: FirestoreLike | null,
  processor: ReadingProcessor | undefined,
): AiConsentRecords | null {
  const records = createAiConsentRecordsForEnv(config, firestore);
  processor?.setConsentGate(async (owner) => {
    if (!records) return false;
    return consentAllowsTransfer(await records.get(owner), owner);
  });
  return records;
}
