import { AsyncLocalStorage } from 'node:async_hooks';

/** Stable reservation scope for one user operation. Not a prompt. */
export const spendReservationScope = new AsyncLocalStorage<string>();

/**
 * D-221 TX-C — owner of a decision-paid reading. Set only by the reading
 * worker around a spend-decision-paid provider call: the spend guard then
 * reads that owner's account-deletion barrier FIRST inside its reservation
 * transaction. The identity is only read, never written to any spend record.
 */
export const spendOwnerScope = new AsyncLocalStorage<string>();

/**
 * Total time ONE durable worker run (all of a reading's provider requests
 * together) may wait for OTHER requests' open spend reservations to settle.
 * Only the reading worker sets it. Live HTTP requests never wait: the app
 * gives them ~45 s, so they keep failing fast as before.
 */
export type SpendWaitAllowance = { remainingMs: number };
export const spendWaitAllowance = new AsyncLocalStorage<SpendWaitAllowance>();
export const READING_SPEND_WAIT_BUDGET_MS = 40_000;
