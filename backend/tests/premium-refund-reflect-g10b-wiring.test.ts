/**
 * G10B — positive paths through the REAL production wiring:
 *  - server.ts `reflectPremium` on the Play RTDN route (OIDC accepted),
 *  - routes/billing.ts `premiumTerminalReflect` → `onTerminal` on the
 *    authenticated sweep and recover routes,
 *  - routes/billing.ts timer sweep (`onTerminal` passed to the 5 min timer).
 *
 * Test seams only: the Google OIDC verifier (`OAuth2Client.verifyIdToken`)
 * is replaced by a scripted fake, and `new Firestore()` returns an in-memory
 * transactional store while `injected.firestore` is set (same seam as G10A).
 * Play is a scripted fake verifier. No network, no credentials, no
 * production. Not production evidence.
 */
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const injected = vi.hoisted(() => ({ firestore: null as unknown }));
vi.mock('@google-cloud/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google-cloud/firestore')>();
  function Firestore(this: unknown, ...args: unknown[]) {
    if (injected.firestore) return injected.firestore;
    return new (actual.Firestore as unknown as new (...a: unknown[]) => object)(...args);
  }
  return { ...actual, Firestore };
});

const OIDC = vi.hoisted(() => ({
  rtdnToken: 'rtdn-oidc-good',
  taskToken: 'task.oidc.good',
  rtdnAudience: 'https://rtdn.example/push',
  rtdnAccount: 'rtdn-push@example.test',
  taskAudience: 'https://tasks.example/aud',
  taskAccount: 'tasks@example.test',
}));
vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  class OAuth2Client {
    async verifyIdToken(input: { idToken: string; audience: string }) {
      if (input.idToken === OIDC.rtdnToken && input.audience === OIDC.rtdnAudience) {
        return { getPayload: () => ({ email: OIDC.rtdnAccount, email_verified: true }) };
      }
      if (input.idToken === OIDC.taskToken && input.audience === OIDC.taskAudience) {
        return {
          getPayload: () => ({
            iss: 'https://accounts.google.com',
            aud: OIDC.taskAudience,
            email: OIDC.taskAccount,
            email_verified: true,
            sub: 'task-sub',
          }),
        };
      }
      throw new Error('invalid_token');
    }
  }
  return { ...actual, OAuth2Client };
});

import type { AppConfig } from '../src/config.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  FirestoreEntitlementRepository,
  InMemoryEntitlementRepository,
  purchaseBindingKey,
} from '../src/billing/entitlement-repository.js';
import { FirestorePlayAckOutbox, ackJobId } from '../src/billing/premium-play-ack.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, StoreVerifier } from '../src/billing/types.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { signHs256, testApp, testConfig } from './helpers.js';

const LIFETIME = 'app.oracly.premium.lifetime';
const MONTHLY = 'app.oracly.premium.monthly';
const SECRET = 'g10b-wiring-secret';
const RTDN_URL = '/v1/billing/fortune-packs/notifications/google';

function wiredConfig(): AppConfig {
  return {
    ...testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: SECRET,
      AI_JWT_ISSUER: 'https://issuer.example',
      AI_JWT_AUDIENCE: 'oracly-ai',
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
    }),
    playRtdnAudience: OIDC.rtdnAudience,
    playRtdnPushServiceAccount: OIDC.rtdnAccount,
    readingTaskAudience: OIDC.taskAudience,
    readingTaskServiceAccount: OIDC.taskAccount,
    readingTaskQueue: null,
  } as AppConfig;
}

const bearer = (sub: string) => `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** In-process Fastify inject only; never a network call. */
function postJson(app: FastifyInstance, url: string, authorization: string, payload?: object) {
  const chain = app.inject().post(url).headers({ authorization });
  return (payload ? chain.payload(payload) : chain).end();
}

function voided(token: string, productType: 1 | 2) {
  return {
    message: {
      messageId: `m-${token}-${Math.random()}`,
      data: Buffer.from(JSON.stringify({
        packageName: 'app.oracly',
        eventTimeMillis: String(Date.now()),
        voidedPurchaseNotification: { purchaseToken: token, orderId: 'GPA.1', productType, refundType: 1 },
      })).toString('base64'),
    },
  };
}

/** Scripted Play: `state` decides the answer; acknowledge fails transiently. */
function scriptedPlay() {
  const play = {
    state: 'active' as 'active' | 'canceled',
    verifyCalls: 0,
    verifier: null as unknown as StoreVerifier,
  };
  play.verifier = {
    configured: true,
    verify: async (): Promise<BillingVerifyResult> => {
      play.verifyCalls += 1;
      return play.state === 'active'
        ? { ...billingResult('active', 'product_purchased'), acknowledgementPending: true }
        : billingResult('inactive', 'product_canceled');
    },
    acknowledge: async () => ({ ok: false, permanent: false, already: false }),
  };
  return play;
}

afterEach(() => {
  injected.firestore = null;
  vi.useRealTimers();
});

describe('G10B server wiring: RTDN route → reflectPremium', () => {
  it('valid OIDC + voided lifetime: the real server reflect writes the binding (fortune flag off)', async () => {
    const repo = new InMemoryEntitlementRepository();
    const owner = keyOf('wired-rtdn');
    await repo.claim(purchaseBindingKey('android', 'wired-tok'), owner, {
      platform: 'android',
      productId: LIFETIME,
      entitlement: { status: 'active', expiryAtMs: null, verifiedAtMs: Date.now() - 1_000, kind: 'lifetime' },
    });
    const play = scriptedPlay();
    play.state = 'canceled';
    const config = wiredConfig();
    expect(config.paidReadingCreditsRequired).toBe(false);
    const app = await testApp(config, undefined, { billing: { google: play.verifier }, entitlementRepository: repo });
    const forged = await postJson(app, RTDN_URL, 'Bearer not-the-push-account', voided('wired-tok', 2));
    expect(forged.statusCode).toBe(401);
    expect(play.verifyCalls).toBe(0);
    const response = await postJson(app, RTDN_URL, `Bearer ${OIDC.rtdnToken}`, voided('wired-tok', 2));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'reflected', reason: 'premium_recorded' });
    expect(await repo.peekBinding(purchaseBindingKey('android', 'wired-tok'))).toMatchObject({ identityKey: owner, status: 'inactive' });
    await app.close();
  });
});

describe('G10B billing route wiring: sweep / recover terminal close → premiumTerminalReflect', () => {
  async function verifiedWithPendingAck(repo: InMemoryEntitlementRepository, play: ReturnType<typeof scriptedPlay>, sub: string, token: string) {
    const app = await testApp(wiredConfig(), undefined, { billing: { google: play.verifier }, entitlementRepository: repo });
    const verify = await postJson(app, '/v1/billing/verify', bearer(sub), { platform: 'android', productId: LIFETIME, purchaseToken: token });
    expect(verify.json()).toMatchObject({ status: 'active' });
    expect(await repo.peekBinding(purchaseBindingKey('android', token))).toMatchObject({ status: 'active' });
    return app;
  }

  it('authenticated sweep route: Play now canceled → terminal close → binding inactive', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const repo = new InMemoryEntitlementRepository();
    const play = scriptedPlay();
    const app = await verifiedWithPendingAck(repo, play, 'wired-sweep', 'sweep-tok');
    play.state = 'canceled';
    vi.setSystemTime(Date.now() + 60 * 60 * 1000); // past the first backoff slot
    expect((await postJson(app, '/v1/billing/premium-ack/sweep', 'Bearer x')).statusCode).toBe(401);
    const sweep = await postJson(app, '/v1/billing/premium-ack/sweep', `Bearer ${OIDC.taskToken}`);
    expect(sweep.json()).toMatchObject({ status: 'ok', closed: 1 });
    expect(await repo.peekBinding(purchaseBindingKey('android', 'sweep-tok'))).toMatchObject({ status: 'inactive' });
    await app.close();
  });

  it('authenticated recover route: stalled job, Play now canceled (auto refund) → terminal → binding inactive', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const repo = new InMemoryEntitlementRepository();
    const play = scriptedPlay();
    const app = await verifiedWithPendingAck(repo, play, 'wired-recover', 'recover-tok');
    vi.setSystemTime(Date.now() + 3 * 24 * 60 * 60 * 1000); // ack budget spent
    const stall = await postJson(app, '/v1/billing/premium-ack/sweep', `Bearer ${OIDC.taskToken}`);
    expect(stall.json()).toMatchObject({ status: 'ok', closed: 1 });
    // Budget close (recoverable) never reflects: still active.
    expect(await repo.peekBinding(purchaseBindingKey('android', 'recover-tok'))).toMatchObject({ status: 'active' });
    play.state = 'canceled';
    const recover = await postJson(app, '/v1/billing/premium-ack/recover', `Bearer ${OIDC.taskToken}`);
    expect(recover.json()).toMatchObject({ status: 'ok', terminal: 1 });
    expect(await repo.peekBinding(purchaseBindingKey('android', 'recover-tok'))).toMatchObject({ status: 'inactive' });
    await app.close();
  });
});

describe('G10B billing route wiring: 5 min timer sweep → onTerminal', () => {
  it('timer tick (durable config, injected store): terminal close reflects onto the binding', async () => {
    vi.useFakeTimers();
    const store = new MemoryDocumentStore();
    injected.firestore = store;
    const repo = new FirestoreEntitlementRepository(store);
    const owner = keyOf('wired-timer');
    const now = Date.now();
    await repo.claim(purchaseBindingKey('android', 'timer-tok'), owner, {
      platform: 'android',
      productId: MONTHLY,
      entitlement: { status: 'active', expiryAtMs: now + 86_400_000, verifiedAtMs: now - 1_000, kind: 'subscription' },
    });
    await new FirestorePlayAckOutbox(store).enqueue({
      id: ackJobId('android', 'timer-tok'), identityKey: owner, platform: 'android', productId: MONTHLY,
      purchaseToken: 'timer-tok', attempts: 0, createdAtMs: now, nextAttemptAtMs: now, status: 'pending', lastReason: 'awaiting_ack',
    });
    const google: StoreVerifier = { configured: true, verify: async () => billingResult('expired', 'subscription_expired') };
    const config = { ...wiredConfig(), entitlementDurableRequired: true, firebaseProjectId: 'demo-oracly' } as AppConfig;
    const app = Fastify();
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production'; // the timer is only armed outside tests
    try {
      await registerBillingRoutes(app, config, { google }, repo, new MemorySharedWindowStore());
    } finally {
      process.env.NODE_ENV = previous;
    }
    await app.ready();
    await vi.advanceTimersByTimeAsync(5 * 60 * 1000);
    await vi.waitFor(async () => {
      expect(await repo.peekBinding(purchaseBindingKey('android', 'timer-tok'))).toMatchObject({ status: 'expired' });
    });
    expect(await new FirestorePlayAckOutbox(store).get(ackJobId('android', 'timer-tok'))).toMatchObject({ status: 'closed', recoverable: false });
    await app.close();
  });
});
