/**
 * D-205 — energy ledger error contract.
 *
 * Every failure of the ledger is one of these typed codes, or the shared
 * `AccountDeletedError` (account deletion barrier). Any other error raised by
 * the store (transport, abort, quota) is mapped to `unavailable`: the ledger
 * never reports success or a zero balance it could not prove.
 */
import { findAccountDeletedError } from '../account/deletion-barrier.js';

export const ENERGY_LEDGER_ERROR_CODES = Object.freeze([
  'invalid_input',
  'invalid_source',
  'insufficient_energy',
  'replay_mismatch',
  'source_owned_by_other',
  /** D-206 — another store / SSV id of the same event already funded a different lot. */
  'source_alias_conflict',
  /** D-206 — the store reports the purchase consumed and no lot of this owner exists. */
  'already_consumed',
  /** D-210 — the store refunded the purchase before it was delivered (tombstone). */
  'source_revoked',
  'not_found',
  'reservation_committed',
  'reservation_released',
  'corrupt_state',
  'capacity_exceeded',
  'unavailable',
] as const);

export type EnergyLedgerErrorCode = (typeof ENERGY_LEDGER_ERROR_CODES)[number];

export class EnergyLedgerError extends Error {
  constructor(
    readonly code: EnergyLedgerErrorCode,
    cause?: unknown,
  ) {
    super(code, cause instanceof Error ? { cause } : undefined);
    this.name = 'EnergyLedgerError';
  }
}

export function corrupt(): EnergyLedgerError {
  return new EnergyLedgerError('corrupt_state');
}

/**
 * Normalizes any thrown value: ledger errors and the account deletion signal
 * pass through unchanged; everything else becomes `unavailable`.
 */
export function toLedgerFailure(error: unknown): Error {
  if (error instanceof EnergyLedgerError) return error;
  const deleted = findAccountDeletedError(error);
  if (deleted) return deleted;
  return new EnergyLedgerError('unavailable', error);
}
