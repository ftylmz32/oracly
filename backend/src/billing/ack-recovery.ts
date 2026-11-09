/**
 * After a purchase is bound, Play acknowledgement is retried here when the
 * inline call fails. The client finishes the purchase only when this server
 * does not own a durable pending entry.
 */
import type { FastifyBaseLogger, FastifyInstance, FastifyRequest } from 'fastify';
import type { AppConfig } from '../config.js';
import { logSafe } from '../logging.js';
import { productKind } from './catalog.js';
import {
  ACK_LEASE_MS,
  ACK_LOST_GRACE_MS,
  ACK_OVERDUE_MS,
  ACK_RETRY_DELAYS_MS,
  ACK_TAIL_DELAY_MS,
  ACK_WINDOW_MS,
  ackOutboxId,
  type AckOutbox,
  type AckOutboxEntry,
} from './ack-outbox.js';
import {
  createAckRetryScheduler,
  type AckRetryScheduler,
} from './ack-scheduler.js';
import { verifyBillingTask } from './billing-task-auth.js';
import {
  purchaseBindingKey,
  type EntitlementBindingRepository,
} from './entitlement-repository.js';
import {
  billingResult,
  type BillingAcknowledgement,
  type BillingProviders,
  type BillingVerifyRequest,
  type BillingVerifyResult,
  type StoreVerifier,
} from './types.js';
import { verifyPurchase } from './verify.js';

const absentVerifier: StoreVerifier = {
  configured: false,
  async verify() {
    return billingResult('unverified', 'provider_not_configured');
  },
};

export type AckRetryAction = 'done' | 'closed' | 'retry';

export function decideAckRetry(input: {
  status: BillingVerifyResult['status'];
  acknowledgementPending?: boolean;
  ownerMatches: boolean | null;
  acknowledged: boolean;
}): { action: AckRetryAction; reason: string } {
  if (input.ownerMatches === false) {
    return { action: 'closed', reason: 'owner_changed' };
  }
  if (input.ownerMatches == null) {
    return { action: 'retry', reason: 'owner_unknown' };
  }
  if (input.status === 'expired' || input.status === 'inactive') {
    return { action: 'closed', reason: 'not_active' };
  }
  if (input.status !== 'active') {
    return { action: 'retry', reason: 'not_ready' };
  }
  if (input.acknowledgementPending === false || input.acknowledged) {
    return {
      action: 'done',
      reason: input.acknowledged ? 'acknowledged' : 'already_acknowledged',
    };
  }
  if (input.acknowledgementPending == null) {
    return { action: 'retry', reason: 'acknowledgement_unknown' };
  }
  return { action: 'retry', reason: 'acknowledge_failed' };
}

export type AckRecoveryDeps = {
  outbox: AckOutbox | null;
  scheduler: AckRetryScheduler;
  providers: BillingProviders;
  repository: EntitlementBindingRepository;
  verifyTask: (request: FastifyRequest) => Promise<boolean>;
  now: () => number;
};

export function ackRecoveryFrom(
  config: AppConfig,
  providers: BillingProviders,
  repository: EntitlementBindingRepository,
  override: Partial<AckRecoveryDeps> = {},
): AckRecoveryDeps {
  return {
    outbox: override.outbox === undefined ? null : override.outbox,
    scheduler: override.scheduler ?? createAckRetryScheduler(config),
    providers,
    repository,
    verifyTask: override.verifyTask ?? verifyBillingTask(config),
    now: override.now ?? Date.now,
  };
}

export async function settlePlayAcknowledgement(input: {
  platform: 'android' | 'ios';
  claim: 'claimed' | 'already_owned' | null;
  result: BillingVerifyResult;
  request: BillingVerifyRequest;
  identityKey: string;
  acknowledge?: (request: BillingVerifyRequest) => Promise<boolean>;
  recovery: AckRecoveryDeps;
  log: FastifyBaseLogger;
}): Promise<BillingAcknowledgement | undefined> {
  if (input.platform !== 'android' || input.result.status !== 'active') return;
  if (input.claim !== 'claimed' && input.claim !== 'already_owned') return;
  const id = ackOutboxId('android', input.request.purchaseToken);
  if (input.result.acknowledgementPending === false) {
    await markDone(input.recovery.outbox, id, 'already_acknowledged', input.recovery.now());
    return 'acknowledged';
  }
  const ok = input.acknowledge ? await input.acknowledge(input.request) : false;
  if (ok) {
    await markDone(input.recovery.outbox, id, 'acknowledged_inline', input.recovery.now());
    return 'acknowledged';
  }
  return enqueueAck(input, id);
}

async function enqueueAck(
  input: {
    request: BillingVerifyRequest;
    identityKey: string;
    recovery: AckRecoveryDeps;
    log: FastifyBaseLogger;
  },
  id: string,
): Promise<BillingAcknowledgement> {
  const outbox = input.recovery.outbox;
  if (!outbox?.durable) return 'pending';
  const now = input.recovery.now();
  try {
    const created = await outbox.create({
      id,
      platform: 'android',
      productId: input.request.productId,
      purchaseToken: input.request.purchaseToken,
      ownerIdentityKey: input.identityKey,
      attempts: 0,
      status: 'pending',
      createdAtMs: now,
      updatedAtMs: now,
      scheduleFailed: true,
    });
    if (!created) return queuedOrFinished(await outbox.get(id));
    await scheduleEntry(input.recovery, id, 1, now);
    return 'queued';
  } catch {
    logSafe(input.log, 'error', 'billing_ack_outbox', {
      requestId: 'ack',
      operation: 'billing_ack_outbox',
      errorCode: 'outbox_unavailable',
    });
    return 'pending';
  }
}

function queuedOrFinished(entry: AckOutboxEntry | null): BillingAcknowledgement {
  if (entry?.status === 'done') return 'acknowledged';
  if (entry?.status === 'pending') return 'queued';
  return 'pending';
}

async function scheduleEntry(
  recovery: AckRecoveryDeps,
  id: string,
  attempt: number,
  nowMs: number,
  key?: string,
): Promise<void> {
  const outbox = recovery.outbox;
  if (!outbox) return;
  const delay = attempt > ACK_RETRY_DELAYS_MS.length
    ? ACK_TAIL_DELAY_MS
    : ACK_RETRY_DELAYS_MS[Math.max(0, attempt - 1)] ?? ACK_TAIL_DELAY_MS;
  const atMs = nowMs + delay;
  try {
    await recovery.scheduler.schedule({ id, attempt, atMs, key });
    await outbox.update(id, { nextAttemptAtMs: atMs, scheduleFailed: false, updatedAtMs: nowMs });
  } catch {
    await outbox.update(id, { nextAttemptAtMs: atMs, scheduleFailed: true, updatedAtMs: nowMs });
  }
}

async function markDone(
  outbox: AckOutbox | null,
  id: string,
  reason: string,
  nowMs: number,
): Promise<void> {
  if (!outbox) return;
  const existing = await outbox.get(id);
  if (!existing || existing.status === 'done') return;
  await outbox.update(id, {
    status: 'done',
    lastReason: reason,
    updatedAtMs: nowMs,
    leaseUntilMs: 0,
  });
}

export async function runAckRetry(
  recovery: AckRecoveryDeps,
  id: string,
  log: FastifyBaseLogger,
): Promise<{ status: string; reason?: string }> {
  const outbox = recovery.outbox;
  if (!outbox || !id) return { status: 'idle' };
  const existing = await outbox.get(id);
  if (!existing || existing.status !== 'pending') return { status: 'idle' };
  const claimed = await outbox.claimAttempt(id, recovery.now(), ACK_LEASE_MS);
  if (!claimed) return { status: 'busy' };
  const purchase = {
    platform: 'android' as const,
    productId: claimed.productId,
    purchaseToken: claimed.purchaseToken,
  };
  let play: BillingVerifyResult;
  try {
    play = await verifyPurchase(purchase, {
      google: recovery.providers.google ?? absentVerifier,
      apple: recovery.providers.apple ?? absentVerifier,
    });
  } catch {
    return continueOrGiveUp(recovery, outbox, claimed, 'provider_unavailable', log);
  }
  const owner = await recovery.repository.peekOwner(
    purchaseBindingKey('android', claimed.purchaseToken),
  );
  const ownerMatches = owner == null ? null : owner === claimed.ownerIdentityKey;
  let acknowledged = false;
  if (
    ownerMatches === true &&
    play.status === 'active' &&
    play.acknowledgementPending === true &&
    recovery.providers.google?.acknowledge
  ) {
    acknowledged = await recovery.providers.google.acknowledge(purchase);
  }
  const decision = decideAckRetry({
    status: play.status,
    acknowledgementPending: play.acknowledgementPending,
    ownerMatches,
    acknowledged,
  });
  if (decision.action === 'done') {
    await finish(outbox, claimed, 'done', decision.reason, recovery.now(), log);
    return { status: 'done', reason: decision.reason };
  }
  if (decision.action === 'closed') {
    if (decision.reason === 'not_active' && ownerMatches) {
      const kind = productKind(claimed.productId);
      if (kind) {
        await recovery.repository.recordStatus(
          purchaseBindingKey('android', claimed.purchaseToken),
          claimed.ownerIdentityKey,
          {
            status: play.status,
            expiryAtMs: play.expiryAtMs ?? null,
            verifiedAtMs: recovery.now(),
            kind,
          },
        );
      }
    }
    await finish(outbox, claimed, 'closed', decision.reason, recovery.now(), log);
    return { status: 'closed', reason: decision.reason };
  }
  return continueOrGiveUp(recovery, outbox, claimed, decision.reason, log);
}

async function continueOrGiveUp(
  recovery: AckRecoveryDeps,
  outbox: AckOutbox,
  claimed: AckOutboxEntry,
  reason: string,
  log: FastifyBaseLogger,
): Promise<{ status: string; reason: string }> {
  const now = recovery.now();
  const windowClosed = now - claimed.createdAtMs >= ACK_WINDOW_MS;
  if (windowClosed && claimed.attempts > ACK_RETRY_DELAYS_MS.length) {
    await finish(outbox, claimed, 'closed', 'gave_up', now, log);
    return { status: 'closed', reason: 'gave_up' };
  }
  await outbox.update(claimed.id, { lastReason: reason, updatedAtMs: now });
  await scheduleEntry(recovery, claimed.id, claimed.attempts, now);
  return { status: 'pending', reason };
}

/** Authorized reopen. Re-reads Play and does not create another entitlement. */
export async function reopenAckForSupport(
  recovery: AckRecoveryDeps,
  id: string,
  log: FastifyBaseLogger,
): Promise<{ status: string; reason?: string }> {
  const outbox = recovery.outbox;
  if (!outbox || !id) return { status: 'idle' };
  const entry = await outbox.get(id);
  if (!entry || entry.status === 'done') return { status: 'idle' };
  if (entry.status === 'pending') return runAckRetry(recovery, id, log);
  const purchase = {
    platform: 'android' as const,
    productId: entry.productId,
    purchaseToken: entry.purchaseToken,
  };
  let play: BillingVerifyResult;
  try {
    play = await verifyPurchase(purchase, {
      google: recovery.providers.google ?? absentVerifier,
      apple: recovery.providers.apple ?? absentVerifier,
    });
  } catch {
    return { status: 'closed', reason: 'provider_unavailable' };
  }
  const owner = await recovery.repository.peekOwner(
    purchaseBindingKey('android', entry.purchaseToken),
  );
  if (owner !== entry.ownerIdentityKey) {
    return { status: 'closed', reason: 'owner_changed' };
  }
  if (play.status !== 'active') return { status: 'closed', reason: 'not_active' };
  if (play.acknowledgementPending === false) {
    await finish(outbox, entry, 'done', 'already_acknowledged', recovery.now(), log);
    return { status: 'done', reason: 'already_acknowledged' };
  }
  if (play.acknowledgementPending !== true) {
    return { status: 'closed', reason: 'acknowledgement_unknown' };
  }
  await outbox.update(id, {
    status: 'pending',
    attempts: 0,
    leaseUntilMs: 0,
    lastReason: 'support_retry',
    updatedAtMs: recovery.now(),
  });
  return runAckRetry(recovery, id, log);
}

async function finish(
  outbox: AckOutbox,
  entry: AckOutboxEntry,
  status: 'done' | 'closed',
  reason: string,
  nowMs: number,
  log: FastifyBaseLogger,
): Promise<void> {
  await outbox.update(entry.id, {
    status,
    lastReason: reason,
    updatedAtMs: nowMs,
    leaseUntilMs: 0,
  });
  logSafe(log, reason === 'gave_up' ? 'error' : 'info', 'billing_ack_retry', {
    requestId: entry.id.slice(0, 12),
    operation: 'billing_ack_retry',
    status: status === 'done' ? 200 : 409,
    errorCode: reason,
    diagnosticStage: `attempt_${entry.attempts}`,
  });
}

export async function runAckSweep(
  recovery: AckRecoveryDeps,
  log: FastifyBaseLogger,
): Promise<{ pending: number; rescheduled: number; overdue: number }> {
  const outbox = recovery.outbox;
  if (!outbox) return { pending: 0, rescheduled: 0, overdue: 0 };
  const now = recovery.now();
  const pending = await outbox.listPending(200);
  let rescheduled = 0;
  let overdue = 0;
  for (const entry of pending) {
    if (now - entry.createdAtMs >= ACK_OVERDUE_MS) overdue += 1;
    const due = entry.nextAttemptAtMs ?? entry.createdAtMs;
    const leaseClear = (entry.leaseUntilMs ?? 0) <= now;
    const lost = entry.scheduleFailed || (leaseClear && due + ACK_LOST_GRACE_MS < now);
    if (!lost) continue;
    await scheduleEntry(
      recovery,
      entry.id,
      Math.max(1, entry.attempts),
      now,
      `sweep${now.toString(36)}`,
    );
    rescheduled += 1;
  }
  logSafe(log, overdue > 0 ? 'error' : 'info', 'billing_ack_sweep', {
    requestId: 'sweep',
    operation: 'billing_ack_sweep',
    status: overdue > 0 ? 409 : 200,
    errorCode: overdue > 0 ? 'ack_overdue' : 'ack_sweep',
    diagnosticStage: `pending_${pending.length}`,
  });
  return { pending: pending.length, rescheduled, overdue };
}

export function registerAckRecoveryRoutes(
  app: FastifyInstance,
  recovery: AckRecoveryDeps,
): void {
  app.post('/internal/billing/acknowledge-retry', async (request, reply) => {
    if (!(await recovery.verifyTask(request))) {
      return reply.code(401).send({ status: 'unauthorized' });
    }
    const id = (request.body as { id?: unknown } | undefined)?.id;
    const result = await runAckRetry(recovery, typeof id === 'string' ? id : '', request.log);
    return reply.code(200).send(result);
  });

  app.post('/internal/billing/acknowledge-sweep', async (request, reply) => {
    if (!(await recovery.verifyTask(request))) {
      return reply.code(401).send({ status: 'unauthorized' });
    }
    return reply.code(200).send(await runAckSweep(recovery, request.log));
  });

  app.post('/internal/billing/acknowledge-support', async (request, reply) => {
    if (!(await recovery.verifyTask(request))) {
      return reply.code(401).send({ status: 'unauthorized' });
    }
    const id = (request.body as { id?: unknown } | undefined)?.id;
    const result = await reopenAckForSupport(
      recovery,
      typeof id === 'string' ? id : '',
      request.log,
    );
    return reply.code(200).send(result);
  });
}
