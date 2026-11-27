/**
 * Server-first Play acknowledgement.
 * Entitlement claim must already have succeeded. A failed ack never
 * revokes that claim. Tokens are stored for retry and never logged.
 */

import { createHash } from 'node:crypto';
import { Firestore } from '@google-cloud/firestore';
import type { AppConfig } from '../config.js';
import type { FirestoreLike } from './entitlement-repository.js';
import { purchaseBindingKey } from './entitlement-repository.js';
import { PLAY_ACK_DEADLINE_MS } from './google-play-acknowledge.js';
import type {
  BillingVerifyRequest,
  BillingVerifyResult,
  PlayAcknowledgeResult,
} from './types.js';

const MAX_ATTEMPTS = 8;
const COLLECTION = 'billingAckOutbox';

export type AckJob = {
  id: string;
  identityKey: string;
  platform: 'android';
  productId: string;
  purchaseToken: string;
  attempts: number;
  createdAtMs: number;
  nextAttemptAtMs: number;
  status: 'pending' | 'done' | 'closed';
  lastReason: string;
};

export type PremiumAckOutbox = {
  enqueue(job: AckJob): Promise<'enqueued' | 'duplicate'>;
  markDone(id: string): Promise<void>;
  close(id: string, reason: string): Promise<void>;
  recordFailure(id: string, reason: string, nextAttemptAtMs: number): Promise<void>;
  listDue(nowMs: number): Promise<AckJob[]>;
  get(id: string): Promise<AckJob | null>;
};

export function ackJobId(platform: string, purchaseToken: string): string {
  return createHash('sha256').update(`${platform}:${purchaseToken}`).digest('hex');
}

export class MemoryPlayAckOutbox implements PremiumAckOutbox {
  private readonly jobs = new Map<string, AckJob>();

  async enqueue(job: AckJob): Promise<'enqueued' | 'duplicate'> {
    const existing = this.jobs.get(job.id);
    if (existing && (existing.status === 'pending' || existing.status === 'done')) {
      return 'duplicate';
    }
    this.jobs.set(job.id, { ...job });
    return 'enqueued';
  }

  async markDone(id: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job) return;
    job.status = 'done';
    job.lastReason = 'acknowledged';
  }

  async close(id: string, reason: string): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.status === 'done') return;
    job.status = 'closed';
    job.lastReason = reason;
  }

  async recordFailure(id: string, reason: string, nextAttemptAtMs: number): Promise<void> {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'pending') return;
    job.attempts += 1;
    job.lastReason = reason;
    job.nextAttemptAtMs = nextAttemptAtMs;
  }

  async listDue(nowMs: number): Promise<AckJob[]> {
    return [...this.jobs.values()].filter(
      (job) => job.status === 'pending' && job.nextAttemptAtMs <= nowMs,
    );
  }

  async get(id: string): Promise<AckJob | null> {
    const job = this.jobs.get(id);
    return job ? { ...job } : null;
  }
}

export class FirestorePlayAckOutbox implements PremiumAckOutbox {
  constructor(private readonly firestore: FirestoreLike) {}

  private ref(id: string) {
    return this.firestore.collection(COLLECTION).doc(id);
  }

  async enqueue(job: AckJob): Promise<'enqueued' | 'duplicate'> {
    return this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.ref(job.id));
      const indexSnap = await tx.get(this.ref('index'));
      const status = snap.exists ? snap.data()?.status : undefined;
      if (status === 'pending' || status === 'done') return 'duplicate' as const;
      const ids = Array.isArray(indexSnap.data()?.ids)
        ? [...(indexSnap.data()!.ids as string[])]
        : [];
      if (!ids.includes(job.id)) ids.push(job.id);
      tx.set(this.ref(job.id), { ...job });
      tx.set(this.ref('index'), { ids });
      return 'enqueued' as const;
    });
  }

  async markDone(id: string): Promise<void> {
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.ref(id));
      if (!snap.exists) return;
      tx.update(this.ref(id), { status: 'done', lastReason: 'acknowledged' });
    });
  }

  async close(id: string, reason: string): Promise<void> {
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.ref(id));
      if (!snap.exists || snap.data()?.status === 'done') return;
      tx.update(this.ref(id), { status: 'closed', lastReason: reason });
    });
  }

  async recordFailure(id: string, reason: string, nextAttemptAtMs: number): Promise<void> {
    await this.firestore.runTransaction(async (tx) => {
      const snap = await tx.get(this.ref(id));
      if (!snap.exists || snap.data()?.status !== 'pending') return;
      const attempts = Number(snap.data()?.attempts ?? 0) + 1;
      tx.update(this.ref(id), { attempts, lastReason: reason, nextAttemptAtMs });
    });
  }

  async listDue(nowMs: number): Promise<AckJob[]> {
    const index = await this.firestore.collection(COLLECTION).doc('index').get();
    const ids = Array.isArray(index.data()?.ids) ? (index.data()!.ids as string[]) : [];
    const due: AckJob[] = [];
    for (const id of ids) {
      if (id === 'index') continue;
      const job = await this.get(id);
      if (job && job.status === 'pending' && job.nextAttemptAtMs <= nowMs) due.push(job);
    }
    return due;
  }

  async get(id: string): Promise<AckJob | null> {
    const snap = await this.firestore.collection(COLLECTION).doc(id).get();
    if (!snap.exists) return null;
    return snap.data() as AckJob;
  }
}

export function createPremiumAckOutbox(config: AppConfig): PremiumAckOutbox {
  if (!config.entitlementDurableRequired || !config.firebaseProjectId) {
    return new MemoryPlayAckOutbox();
  }
  try {
    const firestore = new Firestore({
      projectId: config.firebaseProjectId,
      databaseId: config.firestoreDatabaseId,
    });
    return new FirestorePlayAckOutbox(firestore);
  } catch {
    return new MemoryPlayAckOutbox();
  }
}

export type AckSettle = 'acknowledged' | 'pending' | 'not_required';

export async function settlePremiumPlayAck(input: {
  request: BillingVerifyRequest;
  result: BillingVerifyResult;
  identityKey: string;
  outbox: PremiumAckOutbox;
  acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
  nowMs: number;
}): Promise<AckSettle> {
  if (input.request.platform !== 'android') return 'not_required';
  if (input.result.status !== 'active') return 'not_required';
  if (input.result.acknowledgementPending !== true) return 'not_required';
  const id = ackJobId(input.request.platform, input.request.purchaseToken);
  const job: AckJob = {
    id,
    identityKey: input.identityKey,
    platform: 'android',
    productId: input.request.productId,
    purchaseToken: input.request.purchaseToken,
    attempts: 0,
    createdAtMs: input.nowMs,
    nextAttemptAtMs: input.nowMs,
    status: 'pending',
    lastReason: 'awaiting_ack',
  };
  await input.outbox.enqueue(job);
  const stored = (await input.outbox.get(id)) ?? job;
  return applyAck(input.outbox, stored, input.acknowledge, input.request, input.nowMs);
}

async function applyAck(
  outbox: PremiumAckOutbox,
  job: AckJob,
  acknowledge: ((request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>) | undefined,
  request: BillingVerifyRequest,
  nowMs: number,
): Promise<AckSettle> {
  if (!acknowledge) {
    await outbox.recordFailure(job.id, 'ack_unavailable', nowMs + backoffMs(job.attempts));
    return 'pending';
  }
  let ack: PlayAcknowledgeResult;
  try {
    ack = await acknowledge(request);
  } catch {
    ack = { ok: false, permanent: false, already: false };
  }
  if (ack.ok || ack.already) {
    await outbox.markDone(job.id);
    return 'acknowledged';
  }
  if (ack.permanent || job.attempts + 1 >= MAX_ATTEMPTS) {
    await outbox.close(job.id, ack.permanent ? 'permanent' : 'attempt_budget');
    return 'pending';
  }
  await outbox.recordFailure(job.id, 'transient', nowMs + backoffMs(job.attempts));
  return 'pending';
}

export async function runPremiumAckSweep(input: {
  outbox: PremiumAckOutbox;
  nowMs: number;
  reverify: (job: AckJob) => Promise<BillingVerifyResult>;
  acknowledge?: (request: BillingVerifyRequest) => Promise<PlayAcknowledgeResult>;
}): Promise<{ done: number; closed: number; pending: number; attention: number }> {
  const due = await input.outbox.listDue(input.nowMs);
  const tally = { done: 0, closed: 0, pending: 0, attention: 0 };
  for (const job of due) {
    const current = await input.outbox.get(job.id);
    if (!current || current.status !== 'pending') continue;
    if (input.nowMs - current.createdAtMs > PLAY_ACK_DEADLINE_MS || current.attempts >= MAX_ATTEMPTS) {
      await input.outbox.close(current.id, 'deadline');
      tally.closed += 1;
      tally.attention += 1;
      continue;
    }
    const verified = await input.reverify(current);
    if (verified.status !== 'active') {
      await input.outbox.close(current.id, verified.status);
      tally.closed += 1;
      continue;
    }
    if (verified.acknowledgementPending === false) {
      await input.outbox.markDone(current.id);
      tally.done += 1;
      continue;
    }
    const settled = await applyAck(
      input.outbox,
      current,
      input.acknowledge,
      {
        platform: 'android',
        productId: current.productId,
        purchaseToken: current.purchaseToken,
      },
      input.nowMs,
    );
    if (settled === 'acknowledged') tally.done += 1;
    else {
      tally.pending += 1;
      const age = input.nowMs - current.createdAtMs;
      if (current.attempts >= 4 || age > PLAY_ACK_DEADLINE_MS - 12 * 60 * 60 * 1000) {
        tally.attention += 1;
      }
    }
  }
  return tally;
}

function backoffMs(attempts: number): number {
  const step = Math.min(attempts, 6);
  return Math.min(6 * 60 * 60 * 1000, 5 * 60 * 1000 * 2 ** step);
}

export async function recoverPremiumAckIfOwned(input: {
  purchaseToken: string;
  peekOwner: (bindingKey: string) => Promise<string | null>;
  sweep: () => Promise<void>;
}): Promise<'unowned' | 'swept'> {
  const owner = await input.peekOwner(purchaseBindingKey('android', input.purchaseToken));
  if (!owner) return 'unowned';
  await input.sweep();
  return 'swept';
}
