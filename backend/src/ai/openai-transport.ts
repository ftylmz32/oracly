import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config.js';
import { ErrorCode, fail, ProxyError } from '../errors.js';
import type { OpenAiFetch, OpenAiMessage } from '../types.js';
import { assertGeneratedImageBytes } from './image.js';
import { extractMessageContent } from './extract-message-content.js';
import { spendReservationScope, spendWaitAllowance } from './spend-context.js';
import { isTransientSpendRejection, type SpendGuard } from './spend-guard.js';
import { quoteChat, quoteChatActual, quoteImage, quoteImageActual } from './spend-quote.js';

export type OpenAiCompleteOptions = {
  messages: OpenAiMessage[];
  model: string;
  jsonMode?: boolean;
  /** Prefer over jsonMode when the model supports strict JSON Schema. */
  jsonSchema?: { name: string; schema: Record<string, unknown> | object };
  temperature?: number;
  /** gpt-5.6 family — omit when unsupported by the model. */
  reasoningEffort?: 'none' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  /**
   * Names the logical call. Each provider request still gets its own
   * reservation (`<key>:call:<id>`), so a repeated request is never free.
   */
  reservationKey?: string;
  /**
   * Sent as max_completion_tokens and used as the reservation ceiling.
   * Omit it and the quote uses the model's published maximum.
   */
  maxCompletionTokens?: number;
  /**
   * D-225 — opt-in: a reply cut at max_completion_tokens (finish_reason
   * 'length') fails as provider_truncated even when partial text came back.
   * Not part of the request body. Settled at the provider's usage like any
   * other failed call.
   */
  rejectTruncated?: boolean;
};

/** Pure chat-completions body builder (no network). Phase 6E.4.1. */
export function buildChatCompletionBody(
  options: OpenAiCompleteOptions,
): Record<string, unknown> {
  return {
    model: options.model,
    messages: options.messages,
    ...(options.temperature !== undefined
      ? { temperature: options.temperature }
      : options.reasoningEffort
        ? {}
        : { temperature: 0.6 }),
    ...(options.reasoningEffort
      ? { reasoning_effort: options.reasoningEffort }
      : {}),
    ...(options.maxCompletionTokens != null
      ? { max_completion_tokens: options.maxCompletionTokens }
      : {}),
    ...(options.jsonSchema
      ? {
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: options.jsonSchema.name,
              strict: true,
              schema: options.jsonSchema.schema,
            },
          },
        }
      : options.jsonMode
        ? { response_format: { type: 'json_object' } }
        : {}),
  };
}

/**
 * Bounded wait for a reservation that is refused ONLY because other requests'
 * reservations are still open (each holds its model's full ceiling until it
 * settles). Only a caller that set `spendWaitAllowance` (the durable reading
 * worker) waits, and only within that allowance, shared by all its requests.
 * A reached cap, the kill switch or an unpriced model is never waited on.
 * Nothing is sent to the provider until a reservation succeeds.
 */
const SPEND_WAIT_STEPS_MS = [1_000, 2_000, 4_000, 5_000];

export type SpendWaitOptions = {
  sleep?: (ms: number) => Promise<void>;
  nowMs?: () => number;
};

export class OpenAiTransport {
  constructor(
    private readonly config: AppConfig,
    private readonly fetchImpl: OpenAiFetch = fetch,
    private readonly spend: SpendGuard | null = null,
    private readonly spendWait: SpendWaitOptions = {},
  ) {}

  private async reserveWithBoundedWait(
    spend: SpendGuard,
    input: { key: string; ceilingMicros: number; scope?: string },
  ): Promise<void> {
    const allowance = spendWaitAllowance.getStore();
    const sleep = this.spendWait.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
    const now = this.spendWait.nowMs ?? Date.now;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await spend.reserve(input);
        return;
      } catch (error) {
        if (!allowance || !isTransientSpendRejection(error) || allowance.remainingMs <= 0) throw error;
        const step = Math.min(
          SPEND_WAIT_STEPS_MS[Math.min(attempt, SPEND_WAIT_STEPS_MS.length - 1)]!,
          allowance.remainingMs,
        );
        const before = now();
        await sleep(step);
        allowance.remainingMs -= Math.max(step, now() - before);
      }
    }
  }

  async complete(options: OpenAiCompleteOptions): Promise<string> {
    if (!this.config.openaiApiKey) {
      throw new ProxyError(ErrorCode.noConfiguration);
    }
    const scoped = spendReservationScope.getStore();
    const base = options.reservationKey ?? (scoped ? `${scoped}:${options.model}` : 'once');
    // One reservation per provider REQUEST. Observer, writer and repair of one
    // reading share a scope but each is a separate paid call, so each gets its
    // own key; reserve and settle below reuse this exact key (idempotent).
    const reservationKey = `${base}:call:${randomUUID()}`;
    if (this.spend) {
      const quote = quoteChat(options.model, options.messages, options.maxCompletionTokens);
      if ('unpriced' in quote) fail(ErrorCode.spendGuard, 503);
      await this.reserveWithBoundedWait(this.spend, {
        key: reservationKey,
        ceilingMicros: quote.ceilingMicros,
        scope: scoped ?? options.reservationKey,
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.config.openaiTimeoutMs,
    );
    /** null = outcome or usage unknown: settle keeps the full reservation. */
    let settleActual: number | null = null;
    try {
      const response = await this.fetchImpl(
        `${this.config.openaiBaseUrl}/chat/completions`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.openaiApiKey}`,
          },
          body: JSON.stringify(buildChatCompletionBody(options)),
        },
      );
      if (response.status === 401 || response.status === 403) {
        throw new ProxyError(ErrorCode.noConfiguration);
      }
      if (response.status === 429) {
        throw new ProxyError(ErrorCode.rateLimited, 429, await rateLimitDetails(response));
      }
      if (response.status === 408) {
        throw new ProxyError(ErrorCode.providerTimeout, 408);
      }
      if (!response.ok) {
        throw await mapHttpFailure(response);
      }
      const body = (await response.json()) as {
        choices?: Array<{
          finish_reason?: unknown;
          message?: { content?: unknown };
        }>;
        usage?: ChatUsage;
      };
      // D-206 b3: a validated usage block is the provider's own count of what
      // this request consumed, whether or not the content is usable. Empty or
      // truncated replies are settled at that count in the catch below; with
      // no valid usage it stays null and the full reservation is kept.
      settleActual = actualChatMicros(options.model, body.usage);
      const content = extractMessageContent(
        body.choices?.[0]?.message?.content,
      );
      if (!content) {
        const reason = body.choices?.[0]?.finish_reason;
        throw new ProxyError(ErrorCode.invalidResponse, 200, {
          stage: reason === 'length' ? 'provider_truncated' : 'empty_provider_content',
        });
      }
      if (options.rejectTruncated && body.choices?.[0]?.finish_reason === 'length') {
        throw new ProxyError(ErrorCode.invalidResponse, 200, { stage: 'provider_truncated' });
      }
      if (this.spend) {
        await this.spend.settle({ key: reservationKey, actualMicros: settleActual });
      }
      return content;
    } catch (error) {
      if (this.spend) {
        // Exactly one settle here, with the same value as any settle above.
        // settle is idempotent per key (a settled hold is a no-op), so a
        // repeat after a failed success-settle can never count twice and
        // never rewrites a known usage to the ceiling. If it fails too the
        // hold stays open and keeps the full ceiling counted.
        await this.spend.settle({ key: reservationKey, actualMicros: settleActual }).catch(() => undefined);
      }
      throw mapTransportError(error);
    } finally {
      clearTimeout(timer);
    }
  }

  async generateImage(
    prompt: string,
    options?: { size?: string; quality?: 'low' | 'medium' | 'high'; reservationKey?: string },
  ): Promise<{ imageBase64: string; mimeType: string }> {
    if (!this.config.openaiApiKey) {
      throw new ProxyError(ErrorCode.noConfiguration);
    }
    const model = this.config.openaiImageModel.trim();
    if (!model) {
      throw new ProxyError(ErrorCode.noConfiguration);
    }
    const reservationKey = options?.reservationKey ?? `image:${randomUUID()}`;
    if (this.spend) {
      const quote = quoteImage(model, options?.size ?? this.config.openaiImageSize, options?.quality ?? this.config.openaiImageQuality, prompt.length);
      if ('unpriced' in quote) fail(ErrorCode.spendGuard, 503);
      await this.reserveWithBoundedWait(this.spend, { key: reservationKey, ceilingMicros: quote.ceilingMicros });
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      this.config.openaiImageTimeoutMs,
    );
    try {
      // GPT Image models return data[0].b64_json by default.
      // Do NOT send response_format — official gpt-image-* reject it (HTTP 400).
      const response = await this.fetchImpl(
        `${this.config.openaiBaseUrl}/images/generations`,
        {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.openaiApiKey}`,
          },
          body: JSON.stringify({
            model,
            prompt,
            n: 1,
            size: options?.size ?? this.config.openaiImageSize,
            quality: options?.quality ?? this.config.openaiImageQuality,
          }),
        },
      );
      if (response.status === 401 || response.status === 403) {
        throw new ProxyError(ErrorCode.noConfiguration);
      }
      if (response.status === 429) {
        throw new ProxyError(ErrorCode.rateLimited, 429, await rateLimitDetails(response));
      }
      if (response.status === 408) {
        throw new ProxyError(ErrorCode.providerTimeout, 408);
      }
      if (!response.ok) {
        throw await mapHttpFailure(response);
      }
      const body = (await response.json()) as {
        data?: Array<{ b64_json?: unknown }>;
        usage?: { input_tokens?: unknown; output_tokens?: unknown };
      };
      const imageBase64 =
        typeof body.data?.[0]?.b64_json === 'string'
          ? body.data[0].b64_json.trim()
          : '';
      if (!imageBase64) {
        throw new ProxyError(ErrorCode.invalidResponse);
      }
      const checked = assertGeneratedImageBytes(imageBase64, this.config);
      if (this.spend) {
        const input = body.usage?.input_tokens;
        const output = body.usage?.output_tokens;
        const actual = typeof input === 'number' && typeof output === 'number'
          ? quoteImageActual(input, output)
          : null;
        await this.spend.settle({ key: reservationKey, actualMicros: actual });
      }
      return { imageBase64, mimeType: checked.mimeType };
    } catch (error) {
      if (this.spend) {
        await this.spend.settle({ key: reservationKey, actualMicros: null }).catch(() => undefined);
      }
      throw mapTransportError(error);
    } finally {
      clearTimeout(timer);
    }
  }
}

type ChatUsage = {
  prompt_tokens?: unknown;
  completion_tokens?: unknown;
  completion_tokens_details?: { reasoning_tokens?: unknown } | null;
};

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Cost from the provider's usage block, or null when it is missing or not a
 * valid count (null keeps the full reservation; never zero).
 *
 * Reasoning tokens: in Chat Completions `completion_tokens` already includes
 * them; `completion_tokens_details.reasoning_tokens` is only a breakdown of
 * that number. They are therefore never added on top. A breakdown larger than
 * the total it belongs to means the block is inconsistent: treated as unknown.
 */
export function actualChatMicros(model: string, usage: ChatUsage | undefined): number | null {
  const input = usage?.prompt_tokens;
  const output = usage?.completion_tokens;
  if (!isTokenCount(input) || !isTokenCount(output)) return null;
  const reasoning = usage?.completion_tokens_details?.reasoning_tokens;
  if (reasoning !== undefined && reasoning !== null) {
    if (!isTokenCount(reasoning) || reasoning > output) return null;
  }
  const micros = quoteChatActual(model, input, output);
  return micros != null && Number.isFinite(micros) ? micros : null;
}

/** SM-RL2 §1/§2 — bounded, sanitized 429 evidence captured on the
 * ProxyError.details for a rate-limit rejection, used by the Soulmate
 * durable worker's bounded-retry decision (soulmate-provider-failure.ts)
 * and its `provider_rate_limited` observability log. Generic to this
 * shared transport (Coffee/Palm/Soulmate all flow through here) — never
 * affects `ProxyError.code`, which every existing caller already
 * switches on, so this is purely additive metadata. Deliberately never
 * captures the API key, Authorization header, request payload, or an
 * unbounded raw response body — only a small set of structured fields
 * useful for diagnosing WHY a request was rate-limited (see SM-PR1). A
 * body-parse failure still leaves the 429/rate_limited classification
 * intact — the caller already decided that from the HTTP status alone. */
const MAX_PROVIDER_MESSAGE_LENGTH = 300;
const MAX_RATE_LIMIT_HEADER_VALUE_LENGTH = 64;
const MAX_RATE_LIMIT_HEADERS = 12;

async function rateLimitDetails(response: Response): Promise<Record<string, unknown>> {
  const details: Record<string, unknown> = { httpStatus: 429 };

  const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'));
  if (retryAfterMs != null) details.retryAfterMs = retryAfterMs;

  const requestId = response.headers.get('x-request-id') ?? response.headers.get('request-id');
  if (requestId) details.requestId = requestId.slice(0, 128);

  const rateLimit = collectRateLimitHeaders(response.headers);
  if (rateLimit) details.rateLimit = rateLimit;

  const parsed = await readProviderError(response);
  if (parsed.type) details.providerErrorType = parsed.type;
  if (parsed.code) details.providerErrorCode = parsed.code;
  if (parsed.message) details.providerMessage = parsed.message;

  return details;
}

function parseRetryAfterMs(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const deltaMs = dateMs - Date.now();
    if (deltaMs > 0) return deltaMs;
  }
  return undefined;
}

/** Bounded count and per-value length — never an unbounded header dump. */
function collectRateLimitHeaders(headers: Headers): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  let count = 0;
  for (const [name, value] of headers.entries()) {
    if (!/^x-ratelimit-(limit|remaining|reset)-/i.test(name)) continue;
    if (count >= MAX_RATE_LIMIT_HEADERS) break;
    out[name.toLowerCase()] = value.slice(0, MAX_RATE_LIMIT_HEADER_VALUE_LENGTH);
    count += 1;
  }
  return count > 0 ? out : undefined;
}

/** Only `error.type` / `error.code` / `error.message` — never the raw body,
 * never headers/payload. `type` and `code` are strict safe tokens for logs. */
async function readProviderError(response: Response): Promise<{
  type?: string;
  code?: string;
  message?: string;
}> {
  try {
    const body = (await response.json()) as {
      error?: { type?: unknown; code?: unknown; message?: unknown };
    };
    return {
      type: safeProviderToken(body.error?.type),
      code: safeProviderToken(body.error?.code),
      message: formatProviderMessage(body.error),
    };
  } catch {
    return {};
  }
}

function safeProviderToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!/^[a-z0-9_.-]{1,64}$/.test(trimmed)) return undefined;
  return trimmed;
}

function formatProviderMessage(
  error: { type?: unknown; code?: unknown; message?: unknown } | undefined,
): string | undefined {
  if (!error) return undefined;
  const parts = [error.type, error.code, error.message].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  if (parts.length === 0) return undefined;
  return redactSecrets(parts.join(' | ')).slice(0, MAX_PROVIDER_MESSAGE_LENGTH);
}

function redactSecrets(text: string): string {
  return text
    .replace(/Bearer\s+\S+/gi, '[redacted]')
    .replace(/sk-[a-zA-Z0-9_-]{8,}/g, '[redacted]');
}

function mapTransportError(error: unknown): ProxyError {
  if (error instanceof ProxyError) return error;
  if (error instanceof Error && error.name === 'AbortError') {
    return new ProxyError(ErrorCode.providerTimeout, 408);
  }
  if (error instanceof TypeError) {
    return new ProxyError(ErrorCode.network);
  }
  return new ProxyError(ErrorCode.providerError);
}

function isStructuredSchemaFailure(
  code: string,
  type: string,
  message: string,
): boolean {
  if (code.includes('invalid_json_schema')) return true;
  if (message.includes('invalid_json_schema')) return true;
  if (message.includes('invalid schema')) return true;
  if (message.includes('unsupported schema')) return true;
  if (message.includes('response_format schema')) return true;
  if (message.includes('schema') && message.includes('not permitted')) return true;
  if (type.includes('invalid_request') && message.includes('schema')) return true;
  return false;
}

/** Map provider HTTP failures without leaking raw messages to clients. */
async function mapHttpFailure(response: Response): Promise<ProxyError> {
  const details: Record<string, unknown> = { httpStatus: response.status };
  const requestId =
    response.headers.get('x-request-id') ?? response.headers.get('request-id');
  if (requestId) details.requestId = requestId.slice(0, 128);

  let code = '';
  let type = '';
  let message = '';
  try {
    const body = (await response.json()) as {
      error?: { code?: unknown; message?: unknown; type?: unknown };
    };
    code = String(body.error?.code ?? '').toLowerCase();
    type = String(body.error?.type ?? '').toLowerCase();
    message = String(body.error?.message ?? '').toLowerCase();
    const safeType = safeProviderToken(body.error?.type);
    const safeCode = safeProviderToken(body.error?.code);
    if (safeType) details.providerErrorType = safeType;
    if (safeCode) details.providerErrorCode = safeCode;
    const providerMessage = formatProviderMessage(body.error);
    if (providerMessage) details.providerMessage = providerMessage;
  } catch {
    /* body unreadable — still return status + requestId */
  }

  if (
    code.includes('moderation') ||
    type.includes('moderation') ||
    message.includes('moderation') ||
    message.includes('safety system') ||
    message.includes('content policy')
  ) {
    return new ProxyError(ErrorCode.moderationBlocked, response.status, details);
  }
  if (isStructuredSchemaFailure(code, type, message)) {
    return new ProxyError(ErrorCode.invalidRequest, response.status, details);
  }
  if (
    response.status === 400 &&
    (message.includes('unknown parameter') ||
      message.includes('unsupported') ||
      message.includes('model') ||
      code.includes('invalid'))
  ) {
    // User-correctable / config errors — never auto-retry upstream.
    return new ProxyError(ErrorCode.invalidRequest, response.status, details);
  }
  return new ProxyError(ErrorCode.providerError, response.status, details);
}
