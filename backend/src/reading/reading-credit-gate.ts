import type { CreditReadingType } from './reading-credit-policy.js';
import {
  ReadingCreditUnavailableError,
} from './reading-credit-policy.js';

export type ReadingCreditMode = 'off' | 'enforced' | 'fail_closed';

export type CreditAuthorization =
  | { ok: true; creditId: string }
  | { ok: false; reason: string };

export interface ReadingCreditGate {
  readonly enabled: boolean;
  readonly mode: ReadingCreditMode;
  reserveForCreate(input: {
    ownerUserId: string;
    readingType: CreditReadingType;
    idempotencyKey: string;
    proposedOperationId: string;
  }): Promise<{ operationId: string; creditId: string; replayed: boolean }>;
  releaseReservation(input: {
    ownerUserId: string;
    operationId: string;
    idempotencyKey: string;
  }): Promise<void>;
  authorizeProviderCall(input: {
    ownerUserId: string;
    operationId: string;
    readingType: CreditReadingType;
  }): Promise<CreditAuthorization>;
  consume(input: { ownerUserId: string; operationId: string }): Promise<void>;
  refund(input: { ownerUserId: string; operationId: string }): Promise<void>;
  holdUnknown(input: { ownerUserId: string; operationId: string }): Promise<void>;
}

export const disabledReadingCreditGate: ReadingCreditGate = {
  enabled: false,
  mode: 'off',
  async reserveForCreate() {
    throw new ReadingCreditUnavailableError();
  },
  async releaseReservation() {},
  async authorizeProviderCall() {
    return { ok: true, creditId: '' };
  },
  async consume() {},
  async refund() {},
  async holdUnknown() {},
};

/** Flag on, durable store missing. Never creates a free fortune. */
export const failClosedReadingCreditGate: ReadingCreditGate = {
  enabled: true,
  mode: 'fail_closed',
  async reserveForCreate() {
    throw new ReadingCreditUnavailableError();
  },
  async releaseReservation() {},
  async authorizeProviderCall() {
    return { ok: false, reason: 'unavailable' };
  },
  async consume() {
    throw new ReadingCreditUnavailableError();
  },
  async refund() {},
  async holdUnknown() {},
};
