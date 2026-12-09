/**
 * D-208 — typed failures of the real protected-right adapters that the
 * orchestrator's own error contract has no code for. Through the orchestrator
 * they surface as `SpendError('unavailable')` with this error as `cause`
 * (`toSpendFailure`); nothing is written in that transaction.
 */
export type ProtectedAdapterErrorCode =
  /** The fortune-pack adapter is BLOCKED (accepted consumption contract). */
  | 'fortune_pack_blocked'
  /** Deep Tarot: delivery after a lazy release with no pass left to charge. */
  | 'unpaid_delivery';

export class ProtectedAdapterError extends Error {
  constructor(readonly code: ProtectedAdapterErrorCode) {
    super(code);
    this.name = 'ProtectedAdapterError';
  }
}
