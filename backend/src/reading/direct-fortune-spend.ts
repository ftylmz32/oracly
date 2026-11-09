import { createHash } from 'node:crypto';
import { ErrorCode, ProxyError } from '../errors.js';
import { isOperationId } from './operation-model.js';
import type { FortuneSpendBudget } from './fortune-spend-budget.js';

/**
 * Reservation key shared with the worker when the caller owns the operation.
 * A reading phase is a separate provider call and a separate reservation.
 * The hash is not a measured token price.
 */
export function directFortuneSpendKey(input: {
  operationId: string | null;
  phase: string | null;
  identityKey: string;
  fingerprint: string;
}): string {
  const phase = input.phase === 'observe' || input.phase === 'write' ? input.phase : '';
  if (!phase && input.operationId && isOperationId(input.operationId)) return input.operationId;
  return createHash('sha256')
    .update(`${input.identityKey}\0${input.operationId ?? ''}\0${phase}\0${input.fingerprint}`)
    .digest('hex')
    .slice(0, 32);
}

/** These failures are local. The provider was not asked, so the ceiling returns. */
const RELEASE_BEFORE_PROVIDER = new Set<string>([
  ErrorCode.invalidRequest,
  ErrorCode.invalidImage,
  ErrorCode.unsupportedImageType,
  ErrorCode.imageTooLarge,
  ErrorCode.unauthorized,
  ErrorCode.noConfiguration,
]);

export function releaseDirectSpendOnError(error: unknown): boolean {
  return error instanceof ProxyError && RELEASE_BEFORE_PROVIDER.has(error.code);
}

export async function reserveDirectFortuneSpend(
  spend: FortuneSpendBudget,
  key: string,
): Promise<boolean> {
  const reserved = await spend.reserve(key);
  return reserved.ok && reserved.created;
}
