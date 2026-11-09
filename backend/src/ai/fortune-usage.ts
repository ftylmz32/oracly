import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { FortuneSpendBudget } from '../reading/fortune-spend-budget.js';
import { readChatCompletionUsage, type ProviderCallUsage } from './provider-usage.js';

const storage = new AsyncLocalStorage<{
  operationId: string;
  budget: FortuneSpendBudget;
}>();

/** Binds provider calls inside `fn` to one existing spend reservation. */
export function withFortuneUsage<T>(
  operationId: string,
  budget: FortuneSpendBudget,
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run({ operationId, budget }, fn);
}

/**
 * Records token fields the provider actually returned.
 * A ledger failure stays here: the reading text is already decided.
 */
export async function observeChatCompletionUsage(input: {
  model: string;
  headers: { get(name: string): string | null };
  body: unknown;
}): Promise<void> {
  const bound = storage.getStore();
  if (!bound) return;
  const call = readChatCompletionUsage({
    model: input.model,
    headers: input.headers,
    body: input.body,
    internalCallId: randomBytes(16).toString('hex'),
  });
  await bound.budget.recordProviderCall(bound.operationId, call);
}

export type { ProviderCallUsage };
