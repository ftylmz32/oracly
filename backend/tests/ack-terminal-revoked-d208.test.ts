/**
 * D-208 §6 — terminal close of Play acknowledge jobs whose purchase the
 * provider DEFINITIVELY ended (classifyReverify === 'terminal'), and the
 * effect on the existing outbox / retry guarantees. NO code change: this pins
 * the existing behaviour (premium-play-ack.ts sweep / recover paths).
 *
 * No real Play call: reverify / acknowledge are injected fakes. Outboxes are
 * the in-process MemoryPlayAckOutbox and FirestorePlayAckOutbox on the
 * in-memory MemoryDocumentStore (not Firestore, not emulator, not production).
 */
import { describe, expect, it } from 'vitest';
import type { PlayAckDeliveryEvidence } from '../src/billing/entitlement-repository.js';
import {
  ackJobId,
  classifyReverify,
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  recoverPremiumAck,
  runPremiumAckRecovery,
  runPremiumAckSweep,
  settlePremiumPlayAck,
  type AckJob,
  type PremiumAckOutbox,
} from '../src/billing/premium-play-ack.js';
import type { BillingVerifyResult, PlayAcknowledgeResult } from '../src/billing/types.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';

const T0 = Date.parse('2026-12-09T09:00:00Z');
const TOKEN = 'synthetic-play-token-d208';
const PRODUCT = 'synthetic_premium_monthly';
const ID = ackJobId('android', TOKEN);

const TERMINAL: Array<[string, BillingVerifyResult]> = [
  ['product_canceled', { status: 'inactive', reason: 'product_canceled' }],
  ['subscription_expired', { status: 'expired', reason: 'subscription_expired' }],
  ['canceled_expired', { status: 'expired', reason: 'canceled_expired' }],
  ['not_found (404/410)', { status: 'inactive', reason: 'not_found' }],
  ['pending_purchase_canceled', { status: 'inactive', reason: 'subscription_state_pending_purchase_canceled' }],
  ['unknown_product', { status: 'unverified', reason: 'unknown_product' }],
  ['product_mismatch', { status: 'unverified', reason: 'product_mismatch' }],
];

const NOT_DEFINITIVE: Array<[string, BillingVerifyResult | 'timeout']> = [
  ['5xx', { status: 'error', reason: 'play_http_503' }],
  ['429', { status: 'error', reason: 'play_http_429' }],
  ['on_hold', { status: 'inactive', reason: 'subscription_state_on_hold' }],
  ['paused', { status: 'inactive', reason: 'subscription_state_paused' }],
  ['subscription pending', { status: 'pending', reason: 'subscription_pending' }],
  ['product pending', { status: 'pending', reason: 'product_pending' }],
  ['unknown_subscription_state', { status: 'unverified', reason: 'unknown_subscription_state' }],
  ['unknown_purchase_state', { status: 'unverified', reason: 'unknown_purchase_state' }],
  ['missing_expiry', { status: 'unverified', reason: 'missing_expiry' }],
  ['provider_not_configured (config)', { status: 'unverified', reason: 'provider_not_configured' }],
  ['401 (config)', { status: 'error', reason: 'play_http_401' }],
  ['timeout / throw', 'timeout'],
];

type Kit = { name: string; outbox: () => PremiumAckOutbox };
const kits: Kit[] = [
  { name: 'memory outbox', outbox: () => new MemoryPlayAckOutbox() },
  { name: 'firestore outbox (in-memory store)', outbox: () => new FirestorePlayAckOutbox(new MemoryDocumentStore()) },
];

function job(nowMs = T0): AckJob {
  return {
    id: ID, identityKey: 'sub:ack-owner', platform: 'android', productId: PRODUCT, purchaseToken: TOKEN,
    attempts: 0, createdAtMs: nowMs, nextAttemptAtMs: nowMs, status: 'pending', lastReason: 'awaiting_ack',
  };
}

function fakes(answer: BillingVerifyResult | 'timeout') {
  const calls = { reverify: 0, ack: 0, terminal: 0 };
  return {
    calls,
    reverify: async (): Promise<BillingVerifyResult> => {
      calls.reverify += 1;
      if (answer === 'timeout') return new Promise<BillingVerifyResult>(() => undefined);
      return { ...answer };
    },
    acknowledge: async (): Promise<PlayAcknowledgeResult> => {
      calls.ack += 1;
      return { ok: true, permanent: false, already: false } as PlayAcknowledgeResult;
    },
    onTerminal: async () => {
      calls.terminal += 1;
      return { result: 'written' };
    },
  };
}

describe('D-208 §6 — classification of definitive provider answers (unchanged)', () => {
  it('terminal set == definitive Play end; nothing ambiguous is terminal', () => {
    for (const [name, verified] of TERMINAL) expect(classifyReverify(verified), name).toBe('terminal');
    for (const [name, verified] of NOT_DEFINITIVE) {
      if (verified === 'timeout') {
        expect(classifyReverify({ status: 'error', reason: 'provider_unavailable' }), name).toBe('retry');
      } else {
        expect(classifyReverify(verified), name).not.toBe('terminal');
      }
    }
  });
});

for (const kit of kits) {
  describe(`D-208 §6 — ${kit.name}`, () => {
    it.each(TERMINAL)('sweep: %s → closed recoverable:false, never acknowledged, never taken again', async (_n, verified) => {
      const outbox = kit.outbox();
      await outbox.enqueue(job());
      const f = fakes(verified);
      const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: f.reverify, acknowledge: f.acknowledge, onTerminal: f.onTerminal });
      expect(tally.closed).toBe(1);
      const closed = await outbox.get(ID);
      expect(closed).toMatchObject({ status: 'closed', recoverable: false, lastReason: verified.status });
      // D-216 (P-2) — tightened: the definitive close removed the lease, the
      // raw token and the owner in the same write (was `leaseOwner: null`).
      expect(closed?.leaseOwner).toBeUndefined();
      expect(closed?.purchaseToken).toBeUndefined();
      expect(closed?.identityKey).toBeUndefined();
      expect(f.calls).toEqual({ reverify: 1, ack: 0, terminal: 1 });
      // Neither the sweep (pending only) nor recovery (closed + recoverable only) takes it again.
      const later = T0 + 7 * 86_400_000;
      expect(await runPremiumAckSweep({ outbox, nowMs: later, reverify: f.reverify, acknowledge: f.acknowledge }))
        .toEqual({ done: 0, closed: 0, pending: 0, attention: 0 });
      expect(await runPremiumAckRecovery({ outbox, nowMs: later, reverify: f.reverify, acknowledge: f.acknowledge }))
        .toEqual({ done: 0, terminal: 0, stalled: 0, skipped: 0 });
      expect(await recoverPremiumAck({ outbox, id: ID, nowMs: later, reverify: f.reverify, acknowledge: f.acknowledge })).toBe('skipped');
      expect(await outbox.listRecoverable()).toEqual([]);
      expect(await outbox.listDue(later)).toEqual([]);
      expect(f.calls.reverify).toBe(1);
      expect(await outbox.get(ID)).toEqual(closed);
    });

    it.each(TERMINAL)('recover of a stalled job: %s → terminal, recoverable:false, not recovered again', async (_n, verified) => {
      const outbox = kit.outbox();
      await outbox.enqueue(job());
      const lease = await outbox.claim(ID, { nowMs: T0, mode: 'due' });
      expect(await outbox.close(ID, 'deadline', lease!.lease, { recoverable: true })).toBe(true);
      const f = fakes(verified);
      expect(await recoverPremiumAck({ outbox, id: ID, nowMs: T0 + 1, reverify: f.reverify, acknowledge: f.acknowledge })).toBe('terminal');
      expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: false, lastReason: verified.status });
      expect(await recoverPremiumAck({ outbox, id: ID, nowMs: T0 + 2, reverify: f.reverify, acknowledge: f.acknowledge })).toBe('skipped');
      expect(f.calls).toMatchObject({ reverify: 1, ack: 0 });
    });

    it.each(NOT_DEFINITIVE)('sweep: %s → NOT terminal; stays pending on the time budget (fenced failure + backoff)', async (_n, answer) => {
      const outbox = kit.outbox();
      await outbox.enqueue(job());
      const f = fakes(answer);
      const tally = await runPremiumAckSweep({
        outbox, nowMs: T0, reverify: f.reverify, acknowledge: f.acknowledge, callTimeoutMs: 5,
      });
      expect(tally).toMatchObject({ closed: 0, pending: 1 });
      const current = await outbox.get(ID);
      expect(current).toMatchObject({ status: 'pending', attempts: 1, leaseOwner: null });
      expect(current!.lastReason.startsWith('reverify_')).toBe(true);
      expect(current!.nextAttemptAtMs).toBeGreaterThan(T0);
      expect(current!.recoverable).toBeUndefined();
      expect(f.calls.ack).toBe(0);
    });

    it.each(NOT_DEFINITIVE)('recover: %s → stays stalled (closed, recoverable:true)', async (_n, answer) => {
      const outbox = kit.outbox();
      await outbox.enqueue(job());
      const lease = await outbox.claim(ID, { nowMs: T0, mode: 'due' });
      await outbox.close(ID, 'deadline', lease!.lease, { recoverable: true });
      const f = fakes(answer);
      expect(await recoverPremiumAck({ outbox, id: ID, nowMs: T0 + 1, reverify: f.reverify, acknowledge: f.acknowledge, callTimeoutMs: 5 }))
        .toBe('stalled');
      expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: true, leaseOwner: null });
      expect((await outbox.listRecoverable()).map((j) => j.id)).toEqual([ID]);
    });

    it('a fresh active verify re-opens a terminal job (reopenCount+1, oldest budget kept) and it can then be acknowledged', async () => {
      const outbox = kit.outbox();
      await outbox.enqueue(job());
      const f = fakes({ status: 'inactive', reason: 'product_canceled' });
      await runPremiumAckSweep({ outbox, nowMs: T0, reverify: f.reverify, acknowledge: f.acknowledge });
      expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: false });
      const later = T0 + 60_000;
      const outcome = await settlePremiumPlayAck({
        request: { platform: 'android', productId: PRODUCT, purchaseToken: TOKEN },
        result: { status: 'active', reason: 'product_purchased', acknowledgementPending: true } as BillingVerifyResult,
        identityKey: 'sub:ack-owner', outbox, acknowledge: f.acknowledge, nowMs: later,
      });
      expect(outcome).toBe('acknowledged');
      expect(await outbox.get(ID)).toMatchObject({ status: 'done', reopenCount: 1, createdAtMs: T0, recoverable: false });
    });

    it('a done job is never overwritten by a terminal answer (fenced; claim refuses done)', async () => {
      const outbox = kit.outbox();
      await outbox.enqueue(job());
      const lease = await outbox.claim(ID, { nowMs: T0, mode: 'due' });
      expect(await outbox.markDone(ID, lease!.lease)).toBe(true);
      // The old lease can no longer close it.
      expect(await outbox.close(ID, 'expired', lease!.lease, { recoverable: false })).toBe(false);
      const f = fakes({ status: 'expired', reason: 'subscription_expired' });
      await runPremiumAckSweep({ outbox, nowMs: T0 + 1, reverify: f.reverify, acknowledge: f.acknowledge });
      expect(await recoverPremiumAck({ outbox, id: ID, nowMs: T0 + 2, reverify: f.reverify })).toBe('skipped');
      expect(await outbox.get(ID)).toMatchObject({ status: 'done', lastReason: 'acknowledged' });
      expect(f.calls.reverify).toBe(0);
      expect(await outbox.enqueue(job(T0 + 3))).toBe('duplicate');
    });
  });
}

describe('D-208 §6 — binding state is not a definitive provider answer', () => {
  const withEvidence = (evidence: PlayAckDeliveryEvidence) => new MemoryPlayAckOutbox(async () => evidence);

  it.each(['revoked', 'not_entitled', 'missing'] as const)(
    'binding %s + transient reverify → NOT terminal (pending, retry budget)',
    async (evidence) => {
      const outbox = withEvidence(evidence);
      await outbox.enqueue(job());
      const f = fakes({ status: 'error', reason: 'play_http_503' });
      await runPremiumAckSweep({ outbox, nowMs: T0, reverify: f.reverify, acknowledge: f.acknowledge });
      expect(await outbox.get(ID)).toMatchObject({ status: 'pending', attempts: 1, lastReason: 'reverify_play_http_503' });
      expect(f.calls.ack).toBe(0);
    },
  );

  it.each(['revoked', 'not_entitled', 'missing'] as const)(
    'binding %s + active pending reverify → stalled (closed recoverable:true), never acknowledged',
    async (evidence) => {
      const outbox = withEvidence(evidence);
      await outbox.enqueue(job());
      const f = fakes({ status: 'active', reason: 'product_purchased', acknowledgementPending: true } as BillingVerifyResult);
      await runPremiumAckSweep({ outbox, nowMs: T0, reverify: f.reverify, acknowledge: f.acknowledge });
      expect(await outbox.get(ID)).toMatchObject({
        status: 'closed', recoverable: true, lastReason: 'delivery_unproven', lastFailure: `delivery_${evidence}`,
      });
      expect(f.calls.ack).toBe(0);
      expect((await outbox.listRecoverable()).map((j) => j.id)).toEqual([ID]);
    },
  );

  it('binding revoked + definitive provider end → terminal (decided by the provider answer, not the binding)', async () => {
    const outbox = withEvidence('revoked');
    await outbox.enqueue(job());
    const f = fakes({ status: 'inactive', reason: 'product_canceled' });
    await runPremiumAckSweep({ outbox, nowMs: T0, reverify: f.reverify, acknowledge: f.acknowledge });
    expect(await outbox.get(ID)).toMatchObject({ status: 'closed', recoverable: false, lastReason: 'inactive' });
    expect(f.calls.ack).toBe(0);
  });
});
