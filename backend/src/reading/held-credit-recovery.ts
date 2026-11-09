/**
 * Decides what a held fortune credit may do. A stored result is success.
 * A terminal provider rejection with no result is a refund. An unknown
 * provider outcome stays held. Time is not an input.
 */
export type HeldRecoveryEvidence = {
  operationStatus: 'ready' | 'failed' | 'open' | 'missing';
  hasResult: boolean;
  providerState:
    | 'persisted'
    | 'provider_completed'
    | 'rejected_terminal'
    | 'provider_outcome_unknown'
    | 'in_flight'
    | 'rejected_retryable'
    | 'not_started'
    | 'missing';
};

export type HeldRecoveryDecision = 'consume' | 'refund' | 'unknown';

export function classifyHeldRecovery(evidence: HeldRecoveryEvidence): HeldRecoveryDecision {
  if (evidence.hasResult) return 'consume';
  if (
    evidence.providerState === 'provider_outcome_unknown' ||
    evidence.providerState === 'in_flight' ||
    evidence.providerState === 'rejected_retryable' ||
    evidence.providerState === 'missing' ||
    evidence.providerState === 'not_started'
  ) {
    return 'unknown';
  }
  if (
    !evidence.hasResult &&
    evidence.operationStatus === 'failed' &&
    evidence.providerState === 'rejected_terminal'
  ) {
    return 'refund';
  }
  return 'unknown';
}
