/**
 * Fields read from a chat-completions response.
 * Absent fields stay null. Nothing here is estimated.
 */
export type ProviderCallUsage = {
  callId: string;
  callIdSource: 'provider_request' | 'provider_completion' | 'internal';
  providerRequestId: string | null;
  completionId: string | null;
  model: string | null;
  usage: 'measured' | 'unmeasured';
  inputTokens: number | null;
  outputTokens: number | null;
  reasoningTokens: number | null;
  cachedInputTokens: number | null;
  usd: 'unknown';
};

const ID_TEXT = /^[A-Za-z0-9._:-]{1,128}$/;
const MODEL_TEXT = /^[A-Za-z0-9._:-]{1,64}$/;

export function readChatCompletionUsage(input: {
  model: string;
  headers: { get(name: string): string | null };
  body: unknown;
  internalCallId: string;
}): ProviderCallUsage {
  const record = asRecord(input.body);
  const usage = asRecord(record?.usage);
  const details = asRecord(usage?.prompt_tokens_details);
  const completionDetails = asRecord(usage?.completion_tokens_details);
  const inputTokens = whole(usage?.prompt_tokens);
  const outputTokens = whole(usage?.completion_tokens);
  const providerRequestId = headerId(input.headers);
  const completionId = textId(record?.id);
  const identity = providerRequestId
    ? { callId: providerRequestId, callIdSource: 'provider_request' as const }
    : completionId
      ? { callId: completionId, callIdSource: 'provider_completion' as const }
      : { callId: input.internalCallId, callIdSource: 'internal' as const };
  return {
    ...identity,
    providerRequestId,
    completionId,
    model: MODEL_TEXT.test(input.model) ? input.model : null,
    usage: inputTokens != null && outputTokens != null ? 'measured' : 'unmeasured',
    inputTokens,
    outputTokens,
    reasoningTokens: whole(completionDetails?.reasoning_tokens),
    cachedInputTokens: whole(details?.cached_tokens),
    usd: 'unknown',
  };
}

function headerId(headers: { get(name: string): string | null }): string | null {
  return textId(headers.get('x-request-id')) ?? textId(headers.get('request-id'));
}

function textId(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return ID_TEXT.test(text) ? text : null;
}

function whole(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}
