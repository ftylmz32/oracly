import { Timestamp } from '@google-cloud/firestore';
import { sanitizeCoffeeIntention } from './coffee-intention.js';

export const READING_TYPES = ['coffee', 'palm', 'soulmate'] as const;
export type ReadingType = (typeof READING_TYPES)[number];
export const READING_LANGUAGES = ['tr', 'en', 'ru'] as const;
export type ReadingLanguage = (typeof READING_LANGUAGES)[number];
/** Pre-R4 records did not persist locale and historically ran in Turkish. */
export const LEGACY_READING_LANGUAGE: ReadingLanguage = 'tr';

export const OPERATION_STATUSES = [
  'waiting',
  'processing',
  'ready',
  'failed',
] as const;
export type ReadingOperationStatus = (typeof OPERATION_STATUSES)[number];

export const FAILURE_CODES = [
  'unavailable',
  'invalid',
  'cancelled',
  'entitlement_denied',
  'daily_quota',
] as const;
export type FailureCode = (typeof FAILURE_CODES)[number];

export const SCHEMA_VERSION = 1;

/**
 * SMD1 — additive, optional execution-mode marker. Absent (undefined) on
 * every operation created by a pre-SMD1 client (including all historical
 * Soulmate records): those remain 100% on the legacy client-driven path,
 * completely unaffected by this field's existence. Only a client that
 * explicitly sends `executionMode: 'durable'` at creation time opts an
 * operation into server-authoritative processing. This is the single
 * switch that keeps SMD1 additive rather than a breaking reinterpretation
 * of existing/legacy Soulmate operations.
 */
export const EXECUTION_MODES = ['durable'] as const;
export type ExecutionMode = (typeof EXECUTION_MODES)[number];

export const COFFEE_INPUT_CONTRACTS = ['trusted_intention_v1'] as const;
export type CoffeeInputContract = (typeof COFFEE_INPUT_CONTRACTS)[number];

export function isCoffeeInputContract(value: unknown): value is CoffeeInputContract {
  return typeof value === 'string' &&
    (COFFEE_INPUT_CONTRACTS as readonly string[]).includes(value);
}

/**
 * LIS1 — immutable Coffee photo-set contract, set only at creation. Absent /
 * null = the legacy single-image or Coffee V2 three-slot contract, exactly as
 * before. 'three_view_v3' = an explicitly V3-owned operation (two cup views +
 * one saucer, namespaced staged slots). 'four_view_v3' is RETIRED: still
 * parsed so a persisted operation is never mistaken for V2/legacy, but never
 * creatable, never stageable and never processed (it settles as a refunded
 * terminal failure). Processing must branch on THIS field, never on which
 * staged slots happen to exist.
 */
export const COFFEE_CAPTURE_CONTRACTS = ['three_view_v3', 'four_view_v3'] as const;
export type CoffeeCaptureContract = (typeof COFFEE_CAPTURE_CONTRACTS)[number];

/** The only V3 contract a NEW operation may carry. */
export const COFFEE_V3_CAPTURE_CONTRACT = 'three_view_v3' as const;

export function isCoffeeCaptureContract(value: unknown): value is CoffeeCaptureContract {
  return typeof value === 'string' &&
    (COFFEE_CAPTURE_CONTRACTS as readonly string[]).includes(value);
}

export function isExecutionMode(value: unknown): value is ExecutionMode {
  return (
    typeof value === 'string' &&
    (EXECUTION_MODES as readonly string[]).includes(value)
  );
}

const SOURCE_REQUEST_ID = /^[A-Za-z0-9._:-]{8,64}$/;
const RESULT_ID = /^[A-Za-z0-9._:-]{8,80}$/;
const OPERATION_ID = /^[a-f0-9]{32}$/;

export type ReadingOperationRecord = {
  schemaVersion: typeof SCHEMA_VERSION;
  operationId: string;
  ownerUserId: string;
  readingType: ReadingType;
  language: ReadingLanguage;
  status: ReadingOperationStatus;
  createdAtMs: number;
  readyAtMs: number;
  updatedAtMs: number;
  sourceRequestId: string;
  resultId: string | null;
  failureCode: FailureCode | null;
  acceleratedAtMs: number | null;
  gemDebitId: string | null;
  executionStartedAtMs: number | null;
  /** SMD1 — undefined/null means legacy (client-driven). */
  executionMode: ExecutionMode | null;
  /** C2.7B — immutable trusted context for durable Coffee V2 only. */
  coffeeIntention: string | null;
  /** C2.7B.1 — explicit opt-in; null preserves every legacy Coffee contract. */
  coffeeInputContract: CoffeeInputContract | null;
  /** LIS1 — immutable photo-set contract; null = legacy / Coffee V2. */
  coffeeCaptureContract: CoffeeCaptureContract | null;
  /**
   * D-221 K9 — server-only, immutable payment requirement. `true` only when the
   * server created the operation through the orchestrator reserve path; absent
   * on every other (legacy) record. Never read from a client body, never shown
   * to the client. An operation carrying it is paid ONLY by its spend decision:
   * it never reaches a provider without one and never falls back to the legacy
   * free / paid (fortune, gem, reading entitlement) paths.
   */
  spendRequired?: true;
};

export type PublicOperationStatus = {
  operationId: string;
  readingType: ReadingType;
  status: ReadingOperationStatus;
  /** SMD1 — true only for a server-authoritative durable operation. */
  durable: boolean;
  createdAt: string;
  readyAt: string;
  serverNow: string;
  waitFinished: boolean;
  remainingMs: number;
  resultReady: boolean;
  resultId: string | null;
  accelerated: boolean;
  /**
   * R3.1 — allow-listed failure classification when status is `failed`.
   * Omitted otherwise. Never includes provider/internal detail strings.
   */
  failureCode?: FailureCode;
};

export function isReadingType(value: unknown): value is ReadingType {
  return (
    typeof value === 'string' &&
    (READING_TYPES as readonly string[]).includes(value)
  );
}

export function isReadingLanguage(value: unknown): value is ReadingLanguage {
  return typeof value === 'string' &&
    (READING_LANGUAGES as readonly string[]).includes(value);
}

export function isFailureCode(value: unknown): value is FailureCode {
  return (
    typeof value === 'string' &&
    (FAILURE_CODES as readonly string[]).includes(value)
  );
}

export function isOperationId(value: unknown): value is string {
  return typeof value === 'string' && OPERATION_ID.test(value);
}

export function parseSourceRequestId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return SOURCE_REQUEST_ID.test(trimmed) ? trimmed : null;
}

export function parseResultId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return RESULT_ID.test(trimmed) ? trimmed : null;
}

export function toStoredDocument(
  record: ReadingOperationRecord,
): Record<string, unknown> {
  const retentionMs = record.status === 'failed' ? 7 * 86_400_000 : record.status === 'ready' ? 30 * 86_400_000 : null;
  return {
    schemaVersion: record.schemaVersion,
    operationId: record.operationId,
    ownerUserId: record.ownerUserId,
    readingType: record.readingType,
    language: record.language,
    status: record.status,
    createdAtMs: record.createdAtMs,
    readyAtMs: record.readyAtMs,
    updatedAtMs: record.updatedAtMs,
    sourceRequestId: record.sourceRequestId,
    resultId: record.resultId,
    failureCode: record.failureCode,
    acceleratedAtMs: record.acceleratedAtMs,
    gemDebitId: record.gemDebitId,
    executionStartedAtMs: record.executionStartedAtMs,
    executionMode: record.executionMode,
    coffeeIntention: record.coffeeIntention,
    coffeeInputContract: record.coffeeInputContract,
    // Written only when set, so every legacy / V2 document stays byte-identical.
    ...(record.coffeeCaptureContract ? { coffeeCaptureContract: record.coffeeCaptureContract } : {}),
    // D-221 K9 — written only when set: every legacy document stays byte-identical.
    ...(record.spendRequired === true ? { spendRequired: true } : {}),
    ...(retentionMs == null ? {} : { expiresAt: Timestamp.fromMillis(record.updatedAtMs + retentionMs) }),
  };
}

export function parseStoredRecord(
  data: Record<string, unknown> | undefined,
): ReadingOperationRecord | null {
  if (!data) return null;
  if (data.schemaVersion !== SCHEMA_VERSION) return null;
  if (!isOperationId(data.operationId)) return null;
  if (typeof data.ownerUserId !== 'string' || data.ownerUserId.length < 4) {
    return null;
  }
  if (!isReadingType(data.readingType)) return null;
  const coffeeIntention = data.coffeeIntention == null
    ? null
    : sanitizeCoffeeIntention(data.coffeeIntention);
  if (data.coffeeIntention != null && !coffeeIntention) return null;
  if (data.readingType !== 'coffee' && coffeeIntention != null) return null;
  const coffeeInputContract = data.coffeeInputContract == null
    ? null
    : isCoffeeInputContract(data.coffeeInputContract) ? data.coffeeInputContract : null;
  if (data.coffeeInputContract != null && !coffeeInputContract) return null;
  if (data.readingType !== 'coffee' && coffeeInputContract != null) return null;
  const coffeeCaptureContract = data.coffeeCaptureContract == null
    ? null
    : isCoffeeCaptureContract(data.coffeeCaptureContract) ? data.coffeeCaptureContract : null;
  if (data.coffeeCaptureContract != null && !coffeeCaptureContract) return null;
  if (data.readingType !== 'coffee' && coffeeCaptureContract != null) return null;
  // D-221 K9 — fail closed: only the exact value `true` on a Coffee record is
  // valid; any other present value makes the whole record unreadable.
  const hasSpendRequired = Object.prototype.hasOwnProperty.call(data, 'spendRequired');
  if (hasSpendRequired && (data.spendRequired !== true || data.readingType !== 'coffee')) return null;
  const language = data.language == null
    ? LEGACY_READING_LANGUAGE
    : isReadingLanguage(data.language) ? data.language : null;
  if (!language) return null;
  if (!isStatus(data.status)) return null;
  if (!isEpoch(data.createdAtMs) || !isEpoch(data.readyAtMs) || !isEpoch(data.updatedAtMs)) {
    return null;
  }
  if (typeof data.sourceRequestId !== 'string') return null;
  if (!isNullableString(data.resultId)) return null;
  if (data.failureCode != null && !isFailureCode(data.failureCode)) return null;
  const acceleratedAtMs = data.acceleratedAtMs ?? null;
  if (acceleratedAtMs != null && !isEpoch(acceleratedAtMs)) return null;
  if (!isNullableString(data.gemDebitId)) return null;
  if (!isNullableString(data.resultId)) return null;
  return {
    schemaVersion: SCHEMA_VERSION,
    operationId: data.operationId,
    ownerUserId: data.ownerUserId,
    readingType: data.readingType,
    language,
    status: data.status,
    createdAtMs: data.createdAtMs,
    readyAtMs: data.readyAtMs,
    updatedAtMs: data.updatedAtMs,
    sourceRequestId: data.sourceRequestId,
    resultId: data.resultId,
    failureCode: data.failureCode ?? null,
    acceleratedAtMs,
    gemDebitId: data.gemDebitId ?? null,
    executionStartedAtMs:
      typeof data.executionStartedAtMs === 'number' ? data.executionStartedAtMs : null,
    // Absent on every pre-SMD1 (including all historical Soulmate) record —
    // parses to null, i.e. legacy, never durable by accident.
    executionMode: isExecutionMode(data.executionMode) ? data.executionMode : null,
    coffeeIntention,
    coffeeInputContract,
    coffeeCaptureContract,
    ...(hasSpendRequired ? { spendRequired: true as const } : {}),
  };
}

export function toPublicStatus(
  record: ReadingOperationRecord,
  serverNowMs: number,
): PublicOperationStatus {
  const remainingMs = Math.max(0, record.readyAtMs - serverNowMs);
  const resultReady = record.status === 'ready' && record.resultId != null;
  return {
    operationId: record.operationId,
    readingType: record.readingType,
    status: record.status,
    durable: record.executionMode === 'durable',
    createdAt: new Date(record.createdAtMs).toISOString(),
    readyAt: new Date(record.readyAtMs).toISOString(),
    serverNow: new Date(serverNowMs).toISOString(),
    waitFinished: serverNowMs >= record.readyAtMs,
    remainingMs,
    resultReady,
    resultId: resultReady ? record.resultId : null,
    accelerated: record.acceleratedAtMs != null,
    // R3.1 — expose allow-listed failureCode only on failed operations.
    ...(record.status === 'failed' && record.failureCode != null
      ? { failureCode: record.failureCode }
      : {}),
  };
}

/**
 * D-211 — record-level Coffee kind proof. Derived ONLY from a parsed, trusted
 * server operation record: the caller passes the authenticated uid and the
 * operationId it resolved, never any client-declared type. Returns a frozen
 * proof only when the record is owned by that uid, carries that exact
 * operationId, is a Coffee reading AND carries the explicit, immutable
 * three-view V3 capture contract. Retired four_view_v3, legacy / V2 (null),
 * missing or unknown contracts and every other readingType yield null. The
 * capture-contract field name stays inside this file (LIS boundary).
 */
export type CoffeeReadingKindProof = Readonly<{
  kind: 'coffee';
  contract: typeof COFFEE_V3_CAPTURE_CONTRACT;
}>;

export function coffeeReadingKindProof(
  record: ReadingOperationRecord,
  ownerUserId: string,
  operationId: string,
): CoffeeReadingKindProof | null {
  if (record == null || typeof record !== 'object') return null;
  if (record.schemaVersion !== SCHEMA_VERSION) return null;
  if (typeof ownerUserId !== 'string' || ownerUserId.length < 4) return null;
  if (!isOperationId(operationId)) return null;
  if (record.ownerUserId !== ownerUserId) return null;
  if (record.operationId !== operationId) return null;
  if (record.readingType !== 'coffee') return null;
  if (record.coffeeCaptureContract !== COFFEE_V3_CAPTURE_CONTRACT) return null;
  return Object.freeze({ kind: 'coffee', contract: COFFEE_V3_CAPTURE_CONTRACT });
}

function isStatus(value: unknown): value is ReadingOperationStatus {
  return (
    typeof value === 'string' &&
    (OPERATION_STATUSES as readonly string[]).includes(value)
  );
}

function isEpoch(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isNullableEpoch(value: unknown): boolean {
  return value == null || isEpoch(value);
}

function isNullableString(value: unknown): value is string | null {
  return value == null || typeof value === 'string';
}
