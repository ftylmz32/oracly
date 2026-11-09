/**
 * Personal coffee/palm fortune credits.
 *
 * Separate from Premium entitlements and from the gem ledger.
 * A credit is one personal fortune, spendable on coffee or palm.
 * Pack sizes are unit counts for a later store stage. This module
 * does not name a price and does not verify a purchase.
 *
 * Transition when ORACLY_PAID_READING_CREDITS is later turned on:
 * an operation created while the flag was off has no reservation.
 * The worker must fail that operation closed and must not call the
 * provider. There is no free-reading fallback.
 */
export const PERSONAL_FORTUNE_SCOPE = 'coffee_or_palm' as const;

export const FORTUNE_PACK_SIZES = [1, 3, 10] as const;
export type FortunePackSize = (typeof FORTUNE_PACK_SIZES)[number];

export type CreditReadingType = 'coffee' | 'palm';
export type CreditState = 'available' | 'reserved' | 'consumed' | 'held_unknown' | 'revoked';

export const UNRESERVED_LEGACY_OPERATION_POLICY = 'fail_closed' as const;

export function isFortunePackSize(value: number): value is FortunePackSize {
  return value === 1 || value === 3 || value === 10;
}

export function isPersonalFortuneReading(type: string): type is CreditReadingType {
  return type === 'coffee' || type === 'palm';
}

export function isDirectPersonalFortuneOperation(operation: string): boolean {
  return operation === 'coffee_analysis' || operation === 'palm_analysis';
}

export class ReadingCreditRequiredError extends Error {
  constructor() {
    super('reading_credit_required');
    this.name = 'ReadingCreditRequiredError';
  }
}

export class ReadingCreditUnavailableError extends Error {
  constructor() {
    super('reading_credit_unavailable');
    this.name = 'ReadingCreditUnavailableError';
  }
}
