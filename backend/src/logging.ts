import type { FastifyBaseLogger } from 'fastify';

export type SafeLog = {
  requestId: string;
  operation?: string;
  model?: string;
  latencyMs?: number;
  status?: number;
  errorCode?: string;
  /** Safe OpenAI error.type / error.code / HTTP status only — never raw message. */
  providerErrorType?: string;
  providerErrorCode?: string;
  providerHttpStatus?: number;
  providerResponsePresent?: boolean;
  providerTextLength?: number;
  imagePayloadPresent?: boolean;
  parsedOk?: boolean;
  /** True when a verified subject exists — never log the subject itself. */
  identityPresent?: boolean;
  /** Internal bind/quality code only — never prose, images, or tokens. */
  bindFailure?: string;
  priorViolation?: string;
  diagnosticStage?: string;
  /** First dream quality gate. A code, never the dream text. */
  firstStage?: string;
  /** Second dream quality gate, or `accepted` when the repair passed. */
  secondStage?: string;
  ackDone?: number;
  ackClosed?: number;
  ackPending?: number;
  ackAttention?: number;
  /**
   * G10C — Cloud Logging severity for alerting (log-based metric filter
   * `jsonPayload.severity`). Set only on Premium acknowledge alerts. The
   * global pino formatter is unchanged.
   */
  severity?: 'WARNING' | 'ERROR';
  /** G10C — jobs left for the next delivery because the sweep time budget ran out. */
  ackDeferred?: number;
  /** G10C — configuration outcomes (not configured, Play 401/403). */
  ackConfig?: number;
  /** G10C — G10B reflections that could not be written after a terminal close. */
  ackReflectFailed?: number;
  /** G10C — wake/recover tasks that could not be created. */
  ackScheduleFailed?: number;
  /** G10C-INDEX — jobs whose outbox step threw; the sweep moved on to the next job. */
  ackFailedJobs?: number;
  /** G10C-INDEX — listings served by the legacy `index` document (composite index missing). */
  ackIndexFallback?: number;
  /** G10C-DURABILITY — `Error.name` only (never the message, never a value). */
  errorName?: string;
  /**
   * D-218 — `premium_ack_health` line (D-217 P-3): fixed health codes and
   * counts only; never a token, job id, identity, owner hash or uid.
   */
  healthCodes?: readonly string[];
  ackBudgetExhausted?: number;
  ackReviewOverdue?: number;
  ackIndexMissing?: number;
  ackOwnerIneligible?: number;
  ackLongUnresolved?: number;
  ackOpenPending?: number;
  healthComplete?: boolean;
};

const SECRETISH = /sk-[a-zA-Z0-9_-]{8,}|Bearer\s+\S+/i;

export function createRequestId(): string {
  return crypto.randomUUID();
}

export function logSafe(
  logger: FastifyBaseLogger,
  level: 'info' | 'warn' | 'error',
  message: string,
  fields: SafeLog,
): void {
  const sanitized: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    if (typeof value === 'string' && SECRETISH.test(value)) continue;
    sanitized[key] = value;
  }
  logger[level](sanitized, message);
}

export function assertNotSensitive(text: string): void {
  if (SECRETISH.test(text)) {
    throw new Error('sensitive value leaked into log/response path');
  }
}
