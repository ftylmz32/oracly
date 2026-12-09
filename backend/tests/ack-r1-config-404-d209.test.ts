/**
 * D-209 (KOL F, ACK R1) — a single Play 404 is never a terminal close.
 *
 * google-play.ts notFoundResult separates: `applicationNotFound` (wrong
 * package / application → configuration), `410 Gone` (definitive → terminal,
 * unchanged), any other 404 (body, no body, unparsable → unconfirmed, retried,
 * stalled at the end of the existing budget, never written onto an
 * entitlement). 401 / 403 stay configuration. Retry / outbox / idempotency
 * contracts are checked as regressions on the in-memory outbox.
 *
 * Scripted fetch + in-memory outbox only. No real Play call, no network, no
 * credentials, no Firestore. Not production evidence.
 */
import { describe, expect, it } from 'vitest';
import {
  PLAY_APPLICATION_NOT_FOUND_REASON,
  PLAY_NOT_FOUND_UNCONFIRMED_REASON,
  createGooglePlayVerifier,
} from '../src/billing/google-play.js';
import {
  MemoryPlayAckOutbox,
  ackBudgetEndMs,
  ackJobId,
  classifyReverify,
  recoverPremiumAck,
  reflectDisposition,
  runPremiumAckSweep,
  type AckJob,
} from '../src/billing/premium-play-ack.js';
import { billingResult, type BillingVerifyResult } from '../src/billing/types.js';

const MONTHLY = 'app.oracly.premium.monthly';
const LIFETIME = 'app.oracly.premium.lifetime';
const T0 = 1_000_000;
const HOUR = 3_600_000;

type Step = { status: number; body?: unknown; raw?: string };

function googleError(code: number, reason: string, via: 'errors' | 'details' = 'errors') {
  return { error: { code, message: 'redacted', status: 'NOT_FOUND', [via]: [{ reason, domain: 'androidpublisher' }] } };
}

function fakePlay(verifySteps: Step[]) {
  const steps = [...verifySteps];
  const calls = { verify: 0, ack: 0, urls: [] as string[] };
  const respond = (step: Step): Response => {
    const body = step.raw ?? (step.body == null ? null : JSON.stringify(step.body));
    return new Response(body, { status: step.status });
  };
  const verifier = createGooglePlayVerifier({
    packageName: 'app.oracly',
    credentials: null,
    useApplicationDefaultCredentials: true,
    getAccessToken: async () => 'fake-access-token',
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.includes(':acknowledge')) {
        calls.ack += 1;
        return new Response(null, { status: 204 });
      }
      calls.verify += 1;
      calls.urls.push(url);
      return respond(steps.length > 1 ? steps.shift()! : steps[0]);
    },
  });
  return {
    calls,
    verifier,
    reverify: (job: AckJob) => verifier.verify({ platform: 'android', productId: job.productId, purchaseToken: job.purchaseToken }),
    acknowledge: verifier.acknowledge!.bind(verifier),
  };
}

function job(token: string, overrides: Partial<AckJob> = {}): AckJob {
  return {
    id: ackJobId('android', token),
    identityKey: 'user-a',
    platform: 'android',
    productId: MONTHLY,
    purchaseToken: token,
    attempts: 0,
    createdAtMs: T0,
    nextAttemptAtMs: T0,
    status: 'pending',
    lastReason: 'awaiting_ack',
    ...overrides,
  };
}

async function verifyWith(step: Step, productId = MONTHLY): Promise<BillingVerifyResult> {
  const play = fakePlay([step]);
  return play.verifier.verify({ platform: 'android', productId, purchaseToken: 'tok-d209' });
}

describe('D-209 R1 — Play 404 / 410 classification (verifier → classifyReverify → reflectDisposition)', () => {
  const rows: Array<[string, Step, BillingVerifyResult['status'], string, 'terminal' | 'retry' | 'config', 'write' | 'retry']> = [
    ['404 applicationNotFound (errors[].reason) → config', { status: 404, body: googleError(404, 'applicationNotFound') }, 'error', PLAY_APPLICATION_NOT_FOUND_REASON, 'config', 'retry'],
    ['404 applicationNotFound (details[].reason) → config', { status: 404, body: googleError(404, 'applicationNotFound', 'details') }, 'error', PLAY_APPLICATION_NOT_FOUND_REASON, 'config', 'retry'],
    ['410 applicationNotFound → config (configuration wins)', { status: 410, body: googleError(410, 'applicationNotFound') }, 'error', PLAY_APPLICATION_NOT_FOUND_REASON, 'config', 'retry'],
    ['404 no body → unconfirmed, retry', { status: 404 }, 'error', PLAY_NOT_FOUND_UNCONFIRMED_REASON, 'retry', 'retry'],
    ['404 unparsable body → unconfirmed, retry', { status: 404, raw: '<html>not found</html>' }, 'error', PLAY_NOT_FOUND_UNCONFIRMED_REASON, 'retry', 'retry'],
    ['404 token-looking reason → still unconfirmed (wrong package can produce it)', { status: 404, body: googleError(404, 'purchaseTokenNotFound') }, 'error', PLAY_NOT_FOUND_UNCONFIRMED_REASON, 'retry', 'retry'],
    ['404 generic notFound → unconfirmed', { status: 404, body: googleError(404, 'notFound') }, 'error', PLAY_NOT_FOUND_UNCONFIRMED_REASON, 'retry', 'retry'],
    ['410 Gone (no body) → definitive terminal', { status: 410 }, 'inactive', 'not_found', 'terminal', 'write'],
    ['410 Gone with a token reason → definitive terminal', { status: 410, body: googleError(410, 'purchaseTokenNoLongerValid') }, 'inactive', 'not_found', 'terminal', 'write'],
    ['401 → config (unchanged)', { status: 401 }, 'error', 'play_http_401', 'config', 'retry'],
    ['403 → config (unchanged)', { status: 403, body: googleError(403, 'permissionDenied') }, 'error', 'play_http_403', 'config', 'retry'],
  ];
  for (const [label, step, status, reason, outcome, reflect] of rows) {
    for (const productId of [MONTHLY, LIFETIME]) {
      it(`${label} [${productId === MONTHLY ? 'subscription' : 'one-time'}]`, async () => {
        const verified = await verifyWith(step, productId);
        expect(verified).toEqual(billingResult(status, reason));
        expect(classifyReverify(verified)).toBe(outcome);
        expect(reflectDisposition(verified)).toBe(reflect);
      });
    }
  }

  it('classifyReverify: the unconfirmed reason is never terminal whatever status carries it (fail-closed)', () => {
    for (const status of ['inactive', 'expired', 'unverified', 'error'] as const) {
      expect(classifyReverify(billingResult(status, PLAY_NOT_FOUND_UNCONFIRMED_REASON))).toBe('retry');
    }
    // Existing definitive contract unchanged (ack-terminal-revoked-d208 rows).
    expect(classifyReverify(billingResult('inactive', 'not_found'))).toBe('terminal');
    expect(classifyReverify(billingResult('error', PLAY_APPLICATION_NOT_FOUND_REASON))).toBe('config');
  });
});

describe('D-209 R1 — outbox / retry / idempotency regressions', () => {
  it('sweep: a single 404 keeps the job pending with backoff, no ack, no close', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const entry = job('tok-404-once');
    await outbox.enqueue(entry);
    const play = fakePlay([{ status: 404 }]);
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally).toMatchObject({ done: 0, closed: 0, pending: 1 });
    expect(play.calls.ack).toBe(0);
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.attempts).toBe(1);
    expect(stored!.nextAttemptAtMs).toBeGreaterThan(T0);
    expect(stored?.lastReason).toBe(`reverify_${PLAY_NOT_FOUND_UNCONFIRMED_REASON}`);
  });

  it('sweep: applicationNotFound → pending, attention (config), no ack, no close', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const entry = job('tok-app-404');
    await outbox.enqueue(entry);
    const play = fakePlay([{ status: 404, body: googleError(404, 'applicationNotFound') }]);
    const tally = await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally).toMatchObject({ done: 0, closed: 0, pending: 1, attention: 1 });
    expect(play.calls.ack).toBe(0);
    expect((await outbox.get(entry.id))?.status).toBe('pending');
  });

  it('sweep: repeated 404 until the existing budget ends → stalled recoverable (deadline), never terminal, never acknowledged', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const entry = job('tok-404-budget');
    await outbox.enqueue(entry);
    const play = fakePlay([{ status: 404 }]);
    let now = T0;
    for (let i = 0; i < 3; i += 1) {
      const stored = await outbox.get(entry.id);
      now = Math.max(now + 1, stored!.nextAttemptAtMs);
      await runPremiumAckSweep({ outbox, nowMs: now, reverify: play.reverify, acknowledge: play.acknowledge });
      expect((await outbox.get(entry.id))?.status).toBe('pending');
    }
    const end = ackBudgetEndMs(entry);
    const tally = await runPremiumAckSweep({ outbox, nowMs: end, dueAtMs: end, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(tally).toMatchObject({ closed: 1, attention: 1 });
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'closed', recoverable: true, lastReason: 'deadline' });
    expect(play.calls.ack).toBe(0);
  });

  it('recovery: a stalled job reading 404 stays stalled (recoverable); a later 410 closes it terminally once (idempotent skip after)', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const entry = job('tok-404-recover');
    await outbox.enqueue(entry);
    const end = ackBudgetEndMs(entry);
    await runPremiumAckSweep({ outbox, nowMs: end, dueAtMs: end, reverify: async () => { throw new Error('must not reverify past the budget'); } });
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'closed', recoverable: true });

    const unconfirmed = fakePlay([{ status: 404 }]);
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: end + HOUR, ...unconfirmed })).toBe('stalled');
    expect(unconfirmed.calls.ack).toBe(0);
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'closed', recoverable: true });

    const gone = fakePlay([{ status: 410 }]);
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: end + 2 * HOUR, ...gone })).toBe('terminal');
    expect(await outbox.get(entry.id)).toMatchObject({ status: 'closed', recoverable: false });
    expect(await recoverPremiumAck({ outbox, id: entry.id, nowMs: end + 3 * HOUR, ...gone })).toBe('skipped');
    expect(gone.calls.verify).toBe(1);
    expect(gone.calls.ack).toBe(0);
  });

  it('idempotency: re-enqueueing the same purchase keeps one job id; a 404 never creates a second job', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const entry = job('tok-idem');
    await outbox.enqueue(entry);
    await outbox.enqueue({ ...entry });
    const play = fakePlay([{ status: 404 }]);
    await runPremiumAckSweep({ outbox, nowMs: T0, reverify: play.reverify, acknowledge: play.acknowledge });
    expect(entry.id).toBe(ackJobId('android', 'tok-idem'));
    const stored = await outbox.get(entry.id);
    expect(stored?.status).toBe('pending');
    expect(stored?.attempts).toBe(1);
    expect(play.calls.verify).toBe(1);
  });

  it('no secret / token in the classification reasons', async () => {
    const verified = await verifyWith({ status: 404, body: googleError(404, 'applicationNotFound') });
    expect(JSON.stringify(verified)).not.toContain('tok-d209');
    expect(JSON.stringify(verified)).not.toContain('fake-access-token');
  });
});
