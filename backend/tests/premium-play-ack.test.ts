/** Server-first Premium Play acknowledgement. No live store calls. */

import { describe, expect, it } from 'vitest';
import { createGooglePlayVerifier } from '../src/billing/google-play.js';
import { PLAY_ACK_DEADLINE_MS } from '../src/billing/google-play-acknowledge.js';
import {
  FirestorePlayAckOutbox,
  MemoryPlayAckOutbox,
  ackJobId,
  runPremiumAckSweep,
  settlePremiumPlayAck,
} from '../src/billing/premium-play-ack.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, StoreVerifier } from '../src/billing/types.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import { signHs256, testApp, testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';

function request(token = 'token-a') {
  return {
    platform: 'android' as const,
    productId: MONTHLY,
    purchaseToken: token,
  };
}

function active(pending?: boolean): BillingVerifyResult {
  const result = billingResult('active', 'subscription_active');
  if (pending != null) result.acknowledgementPending = pending;
  return result;
}

describe('settlePremiumPlayAck', () => {
  it('does not acknowledge without a pending flag', async () => {
    const calls: string[] = [];
    const outbox = new MemoryPlayAckOutbox();
    const settled = await settlePremiumPlayAck({
      request: request(),
      result: active(),
      identityKey: 'user-a',
      outbox,
      acknowledge: async () => {
        calls.push('ack');
        return { ok: true, permanent: false, already: false };
      },
      nowMs: 1,
    });
    expect(settled).toBe('not_required');
    expect(calls).toEqual([]);
    expect(await outbox.listDue(1)).toEqual([]);
  });

  it('acknowledges after the caller has already claimed entitlement', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const settled = await settlePremiumPlayAck({
      request: request(),
      result: active(true),
      identityKey: 'user-a',
      outbox,
      acknowledge: async () => ({ ok: true, permanent: false, already: false }),
      nowMs: 1,
    });
    expect(settled).toBe('acknowledged');
    expect((await outbox.get(ackJobId('android', 'token-a')))?.status).toBe('done');
  });

  it('keeps the job when acknowledge fails transiently and recovers on retry', async () => {
    const outbox = new MemoryPlayAckOutbox();
    let attempt = 0;
    const acknowledge = async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, permanent: false, already: false };
      return { ok: true, permanent: false, already: false };
    };
    const first = await settlePremiumPlayAck({
      request: request(),
      result: active(true),
      identityKey: 'user-a',
      outbox,
      acknowledge,
      nowMs: 1_000,
    });
    expect(first).toBe('pending');
    const job = await outbox.get(ackJobId('android', 'token-a'));
    expect(job?.status).toBe('pending');
    expect(job?.attempts).toBe(1);
    const sweep = await runPremiumAckSweep({
      outbox,
      nowMs: job!.nextAttemptAtMs,
      reverify: async () => active(true),
      acknowledge,
    });
    expect(sweep.done).toBe(1);
    expect((await outbox.get(job!.id))?.status).toBe('done');
  });

  it('does not acknowledge iOS, pending, or a non-active result', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const acknowledge = async () => {
      throw new Error('should not ack');
    };
    expect(await settlePremiumPlayAck({
      request: { ...request(), platform: 'ios' },
      result: active(true),
      identityKey: 'user-a',
      outbox,
      acknowledge,
      nowMs: 1,
    })).toBe('not_required');
    expect(await settlePremiumPlayAck({
      request: request(),
      result: billingResult('pending', 'subscription_pending'),
      identityKey: 'user-a',
      outbox,
      acknowledge,
      nowMs: 1,
    })).toBe('not_required');
  });

  it('closes a sweep past the three-day deadline without a second grant hook', async () => {
    const outbox = new MemoryPlayAckOutbox();
    await settlePremiumPlayAck({
      request: request(),
      result: active(true),
      identityKey: 'user-a',
      outbox,
      acknowledge: async () => ({ ok: false, permanent: false, already: false }),
      nowMs: 10,
    });
    let revoked = 0;
    const sweep = await runPremiumAckSweep({
      outbox,
      nowMs: 10 + PLAY_ACK_DEADLINE_MS + 1,
      reverify: async () => {
        revoked += 1;
        return active(true);
      },
      acknowledge: async () => ({ ok: true, permanent: false, already: false }),
    });
    expect(sweep.closed).toBe(1);
    expect(revoked).toBe(0);
  });

  it('closes canceled or already-acknowledged jobs on sweep', async () => {
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue({
      id: ackJobId('android', 'gone'),
      identityKey: 'user-a',
      platform: 'android',
      productId: MONTHLY,
      purchaseToken: 'gone',
      attempts: 0,
      createdAtMs: 1,
      nextAttemptAtMs: 1,
      status: 'pending',
      lastReason: 'awaiting_ack',
    });
    const canceled = await runPremiumAckSweep({
      outbox,
      nowMs: 1,
      reverify: async () => billingResult('inactive', 'product_canceled'),
    });
    expect(canceled.closed).toBe(1);
    await outbox.enqueue({
      id: ackJobId('android', 'done-already'),
      identityKey: 'user-a',
      platform: 'android',
      productId: MONTHLY,
      purchaseToken: 'done-already',
      attempts: 0,
      createdAtMs: 1,
      nextAttemptAtMs: 1,
      status: 'pending',
      lastReason: 'awaiting_ack',
    });
    const done = await runPremiumAckSweep({
      outbox,
      nowMs: 1,
      reverify: async () => active(false),
    });
    expect(done.done).toBe(1);
  });

  it('a duplicate enqueue does not create a second job', async () => {
    const outbox = new MemoryPlayAckOutbox();
    const job = {
      id: ackJobId('android', 'same'),
      identityKey: 'user-a',
      platform: 'android' as const,
      productId: MONTHLY,
      purchaseToken: 'same',
      attempts: 0,
      createdAtMs: 1,
      nextAttemptAtMs: 1,
      status: 'pending' as const,
      lastReason: 'awaiting_ack',
    };
    expect(await outbox.enqueue(job)).toBe('enqueued');
    let calls = 0;
    const raced = await Promise.all([
      runPremiumAckSweep({
        outbox,
        nowMs: 1,
        reverify: async () => active(true),
        acknowledge: async () => {
          calls += 1;
          return { ok: true, permanent: false, already: calls > 1 };
        },
      }),
      runPremiumAckSweep({
        outbox,
        nowMs: 1,
        reverify: async () => active(true),
        acknowledge: async () => {
          calls += 1;
          return { ok: true, permanent: false, already: true };
        },
      }),
    ]);
    expect(raced.reduce((sum, item) => sum + item.done, 0)).toBeGreaterThan(0);
    expect((await outbox.get(job.id))?.status).toBe('done');
    expect(await outbox.enqueue({ ...job, identityKey: 'user-b' })).toBe('duplicate');
    expect((await outbox.get(job.id))?.identityKey).toBe('user-a');
  });
});

describe('FirestorePlayAckOutbox', () => {
  it('survives a second instance on the same store and ignores a duplicate', async () => {
    const store = fakeFirestore();
    const first = new FirestorePlayAckOutbox(store);
    const second = new FirestorePlayAckOutbox(store);
    const job = {
      id: ackJobId('android', 'durable'),
      identityKey: 'user-a',
      platform: 'android' as const,
      productId: MONTHLY,
      purchaseToken: 'durable',
      attempts: 0,
      createdAtMs: 5,
      nextAttemptAtMs: 5,
      status: 'pending' as const,
      lastReason: 'awaiting_ack',
    };
    expect(await first.enqueue(job)).toBe('enqueued');
    expect(await second.enqueue(job)).toBe('duplicate');
    expect((await second.listDue(5)).map((item) => item.id)).toEqual([job.id]);
  });
});

describe('Play acknowledgement parsing', () => {
  it('marks an active subscription pending until Play says acknowledged', async () => {
    const seen: string[] = [];
    const verifier = createGooglePlayVerifier({
      packageName: 'app.oracly',
      credentials: null,
      useApplicationDefaultCredentials: true,
      getAccessToken: async () => 'test-token',
      fetchImpl: async (input, init) => {
        const url = String(input);
        seen.push(`${init?.method ?? 'GET'} ${url}`);
        if (url.includes(':acknowledge')) {
          return new Response(null, { status: 204 });
        }
        return new Response(JSON.stringify({
          subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE',
          acknowledgementState: 'ACKNOWLEDGEMENT_STATE_PENDING',
          lineItems: [{ productId: MONTHLY, expiryTime: new Date(Date.now() + 86_400_000).toISOString() }],
        }), { status: 200 });
      },
    });
    const result = await verifier.verify(request('play-token'));
    expect(result.status).toBe('active');
    expect(result.acknowledgementPending).toBe(true);
    const acked = await verifier.acknowledge!(request('play-token'));
    expect(acked.ok).toBe(true);
    expect(seen.some((line) => line.startsWith('POST ') && line.includes('/purchases/subscriptions/'))).toBe(true);
  });
});

describe('POST /v1/billing/verify server-first ack', () => {
  const authed = () => testConfig({
    AI_DEV_AUTH_BYPASS: 'false',
    AI_AUTH_REQUIRED: 'true',
    AI_JWT_SECRET: 'billing-test-secret',
    AI_JWT_ISSUER: 'https://issuer.example',
    AI_JWT_AUDIENCE: 'oracly-ai',
    FIREBASE_PROJECT_ID: '',
    AI_JWKS_URL: '',
  });

  function token(sub: string) {
    return signHs256('billing-test-secret', {
      sub,
      iss: 'https://issuer.example',
      aud: 'oracly-ai',
    });
  }

  function google(verify: StoreVerifier['verify'], acknowledge?: StoreVerifier['acknowledge']): StoreVerifier {
    return {
      get configured() { return true; },
      verify,
      acknowledge,
    };
  }

  async function post(app: Awaited<ReturnType<typeof testApp>>, sub: string, body: Record<string, unknown>) {
    return app.inject({
      method: 'POST',
      url: '/v1/billing/verify',
      headers: { authorization: `Bearer ${token(sub)}` },
      payload: body,
    });
  }

  it('claims then acknowledges, and a failed ack still leaves entitlement active', async () => {
    let acks = 0;
    const app = await testApp(authed(), undefined, {
      billing: {
        google: google(
          async () => active(true),
          async () => {
            acks += 1;
            if (acks === 1) return { ok: false, permanent: false, already: false };
            return { ok: true, permanent: false, already: true };
          },
        ),
      },
    });
    const body = { platform: 'android', productId: MONTHLY, purchaseToken: 'paid' };
    const first = await post(app, 'user-a', body);
    const second = await post(app, 'user-a', body);
    expect(first.json()).toMatchObject({ status: 'active' });
    expect(second.json()).toMatchObject({ status: 'active' });
    expect(acks).toBe(2);
    await app.close();
  });

  it('does not acknowledge when the claim fails or the token is another user', async () => {
    let acks = 0;
    const { InMemoryEntitlementRepository } = await import('../src/billing/entitlement-repository.js');
    const repository = new InMemoryEntitlementRepository();
    const app = await testApp(authed(), undefined, {
      entitlementRepository: repository,
      billing: {
        google: google(async () => active(true), async () => {
          acks += 1;
          return { ok: true, permanent: false, already: false };
        }),
      },
    });
    const body = { platform: 'android', productId: MONTHLY, purchaseToken: 'owned' };
    expect((await post(app, 'user-a', body)).json().status).toBe('active');
    expect((await post(app, 'user-b', body)).json()).toMatchObject({
      status: 'unverified',
      reason: 'purchase_bound_to_other_account',
    });
    expect(acks).toBe(1);
    await app.close();
  });

  it('does not acknowledge a pending purchase or an already acknowledged one just because Play finished it', async () => {
    let acks = 0;
    const states: BillingVerifyResult[] = [
      billingResult('pending', 'subscription_pending'),
      active(false),
    ];
    const app = await testApp(authed(), undefined, {
      billing: {
        google: google(async () => states.shift() ?? active(false), async () => {
          acks += 1;
          return { ok: true, permanent: false, already: false };
        }),
      },
    });
    const body = { platform: 'android', productId: MONTHLY, purchaseToken: 'later' };
    expect((await post(app, 'user-a', body)).json().status).toBe('pending');
    expect((await post(app, 'user-a', body)).json().status).toBe('active');
    expect(acks).toBe(0);
    await app.close();
  });

  it('does not acknowledge iOS through the Play client', async () => {
    let acks = 0;
    const app = await testApp(authed(), undefined, {
      billing: {
        apple: google(async () => active(true)),
        google: google(async () => active(true), async () => {
          acks += 1;
          return { ok: true, permanent: false, already: false };
        }),
      },
    });
    const res = await post(app, 'user-a', {
      platform: 'ios',
      productId: MONTHLY,
      purchaseToken: 'apple-jws',
    });
    expect(res.json().status).toBe('active');
    expect(acks).toBe(0);
    await app.close();
  });

  it('a storage failure does not acknowledge', async () => {
    let acks = 0;
    const app = await testApp(authed(), undefined, {
      entitlementRepository: {
        async peekOwner() { return null; },
        async claim() { return 'error' as const; },
        async recordStatus() { return 'error' as const; },
      },
      billing: {
        google: google(async () => active(true), async () => {
          acks += 1;
          return { ok: true, permanent: false, already: false };
        }),
      },
    });
    const res = await post(app, 'user-a', {
      platform: 'android',
      productId: MONTHLY,
      purchaseToken: 'unstored',
    });
    expect(res.json()).toMatchObject({ status: 'error', reason: 'entitlement_binding_unavailable' });
    expect(acks).toBe(0);
    await app.close();
  });
});

function fakeFirestore(): FirestoreLike {
  const docs = new Map<string, Record<string, unknown>>();
  const ids = new WeakMap<object, string>();
  const ref = (id: string) => {
    const doc = {
      async get() {
        const data = docs.get(id);
        return { exists: data != null, data: () => data };
      },
    };
    ids.set(doc, id);
    return doc;
  };
  const idOf = (docRef: object) => ids.get(docRef) ?? '';
  return {
    collection() {
      return { doc: (id: string) => ref(id) };
    },
    async runTransaction(fn) {
      return fn({
        async get(docRef) {
          return docRef.get();
        },
        set(docRef, data) {
          docs.set(idOf(docRef), { ...data });
        },
        update(docRef, data) {
          const id = idOf(docRef);
          docs.set(id, { ...(docs.get(id) ?? {}), ...data });
        },
        delete(docRef) {
          docs.delete(idOf(docRef));
        },
      });
    },
  };
}
