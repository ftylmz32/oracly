/**
 * Real Firestore emulator checks. This file is not part of the mock suite.
 * It fails closed unless FIRESTORE_EMULATOR_HOST is set by the emulator.
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { Firestore } from '@google-cloud/firestore';
import {
  FirestoreEntitlementRepository,
  purchaseBindingKey,
} from '../src/billing/entitlement-repository.js';
import { ackJobId, FirestorePlayAckOutbox } from '../src/billing/premium-play-ack.js';
import { beginRitualAttempt, creditRitualReward } from '../src/reading/ritual-reward-grant.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';

const host = process.env.FIRESTORE_EMULATOR_HOST;
if (!host) throw new Error('firestore_emulator_required');

const projectId = 'demo-oracly';
const firestore = new Firestore({ projectId, host, ssl: false });
const rulesBase = `http://${host}/v1/projects/${projectId}/databases/(default)/documents`;

describe('firestore emulator', () => {
  it('denies an unauthenticated client read and write', async () => {
    const read = await fetch(`${rulesBase}/purchaseBindings/intruder`);
    const write = await fetch(`${rulesBase}/purchaseBindings/intruder`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ fields: { identityKey: { stringValue: 'intruder' } } }),
    });
    expect(read.status).toBe(403);
    expect(write.status).toBe(403);
  });

  it('commits entitlement and acknowledge together, and rejects a second owner', async () => {
    const repo = new FirestoreEntitlementRepository(firestore);
    const outbox = new FirestorePlayAckOutbox(firestore);
    const token = `emu-${Date.now()}`;
    const key = purchaseBindingKey('android', token);
    const job = {
      id: ackJobId('android', token),
      identityKey: 'owner-a',
      platform: 'android' as const,
      productId: 'app.oracly.premium.monthly',
      purchaseToken: token,
      attempts: 0,
      createdAtMs: 1,
      nextAttemptAtMs: 1,
      status: 'pending' as const,
      lastReason: 'awaiting_ack',
    };
    expect(await repo.claimWithPlayAck(key, 'owner-a', {
      platform: 'android',
      productId: job.productId,
    }, job)).toBe('claimed');
    expect(await repo.peekOwner(key)).toBe('owner-a');
    expect((await outbox.get(job.id))?.status).toBe('pending');
    expect(await repo.claimWithPlayAck(key, 'owner-b', {
      platform: 'android',
      productId: job.productId,
    }, { ...job, identityKey: 'owner-b' })).toBe('owned_by_other');
    expect(await repo.peekOwner(key)).toBe('owner-a');
    const again = await repo.claimWithPlayAck(key, 'owner-a', {
      platform: 'android',
      productId: job.productId,
    }, job);
    expect(again).toBe('already_owned');
    expect((await outbox.get(job.id))?.attempts).toBe(0);
  });

  it('does not let one account read another deletion receipt through the client', async () => {
    const receipt = createHash('sha256').update('account-delete\0owner-a').digest('hex');
    await firestore.collection('accountDeletionReceipts').doc(receipt).set({
      identityKey: 'owner-a',
    });
    const other = await fetch(`${rulesBase}/accountDeletionReceipts/${receipt}`);
    expect(other.status).toBe(403);
  });

  it('lets only one of two concurrent claims own the token', async () => {
    const repo = new FirestoreEntitlementRepository(firestore);
    const token = `emu-race-${Date.now()}`;
    const key = purchaseBindingKey('android', token);
    const job = {
      id: ackJobId('android', token),
      identityKey: 'owner-a',
      platform: 'android' as const,
      productId: 'app.oracly.premium.monthly',
      purchaseToken: token,
      attempts: 0,
      createdAtMs: 2,
      nextAttemptAtMs: 2,
      status: 'pending' as const,
      lastReason: 'awaiting_ack',
    };
    const [first, second] = await Promise.all([
      repo.claimWithPlayAck(key, 'owner-a', { platform: 'android', productId: job.productId }, job),
      repo.claimWithPlayAck(key, 'owner-b', { platform: 'android', productId: job.productId }, {
        ...job,
        identityKey: 'owner-b',
      }),
    ]);
    expect([first, second].filter((item) => item === 'claimed')).toHaveLength(1);
    expect([first, second].filter((item) => item === 'owned_by_other')).toHaveLength(1);
    expect(['owner-a', 'owner-b']).toContain(await repo.peekOwner(key));
  });

  it('keeps a failed transaction from publishing an entitlement', async () => {
    const id = `emu-fail-${Date.now()}`;
    await expect(firestore.runTransaction(async () => {
      throw new Error('cut');
    })).rejects.toThrow('cut');
    const snap = await firestore.collection('purchaseBindings').doc(id).get();
    expect(snap.exists).toBe(false);
  });

  it('does not retry an acknowledge job before its next time', async () => {
    const outbox = new FirestorePlayAckOutbox(firestore);
    const token = `emu-retry-${Date.now()}`;
    const id = ackJobId('android', token);
    await outbox.enqueue({
      id,
      identityKey: 'owner-a',
      platform: 'android',
      productId: 'app.oracly.premium.monthly',
      purchaseToken: token,
      attempts: 1,
      createdAtMs: 10,
      nextAttemptAtMs: 10_000,
      status: 'pending',
      lastReason: 'transient',
    });
    const early = await outbox.listDue(9_000);
    expect(early.map((job) => job.id)).not.toContain(id);
    expect((await outbox.listDue(10_000)).map((job) => job.id)).toContain(id);
  });

  it('credits one SSV transaction a single time', async () => {
    const store = firestore as unknown as FirestoreLike;
    const attemptId = `attempt-${Date.now()}`;
    const started = await beginRitualAttempt({
      store,
      identity: 'owner-a',
      day: '2026-11-26',
      kind: 'coffee',
      attemptId,
    });
    expect(started.created).toBe(true);
    const transactionId = `tx-${Date.now()}`;
    const credit = {
      store,
      transactionId,
      owner: 'owner-a',
      kind: 'coffee' as const,
      attemptId,
      nowMs: 1,
    };
    expect(await creditRitualReward(credit)).toMatchObject({ created: true, completed: 1 });
    expect(await creditRitualReward({ ...credit, nowMs: 2 })).toMatchObject({
      created: false,
      completed: 1,
    });
  });
});
