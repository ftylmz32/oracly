/**
 * Paid coffee and palm contract.
 * A client header is not an input. The free routes stay on their own gate.
 * This gate applies only when the stored operation says `paid`.
 */
import {
  failClosedReadingCreditGate,
  type ReadingCreditGate,
} from './reading-credit-gate.js';

export function paidContractGate(
  fortuneAccess: 'legacy' | 'paid' | null | undefined,
  flagGate: ReadingCreditGate,
  contractGate: ReadingCreditGate | undefined,
): { gate: ReadingCreditGate; enforced: boolean } {
  if (fortuneAccess !== 'paid' || flagGate.enabled) {
    return { gate: flagGate, enforced: flagGate.enabled };
  }
  return {
    gate: contractGate?.mode === 'enforced' ? contractGate : failClosedReadingCreditGate,
    enforced: true,
  };
}
