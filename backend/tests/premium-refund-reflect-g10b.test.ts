/**
 * G10B — Android Premium refund / cancel / revoke reflection and Premium
 * RTDN independent of the fortune-pack flag.
 *
 * Fake Play (scripted fetch through the REAL google-play.ts verifier), the
 * real FirestoreEntitlementRepository on the in-memory transactional
 * document store, and the real FirestoreSoulmateEntitlementGuard over a
 * query shim. No live call, no credentials, no production. Not production
 * evidence; Firestore transaction semantics under real concurrency are
 * covered only by `emulator/premium-refund-reflect.test.ts` (separately run).
 */
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  FirestoreEntitlementRepository,
  InMemoryEntitlementRepository,
  FailClosedEntitlementRepository,
  purchaseBindingKey,
  type EntitlementBindingRepository,
  type EntitlementStatusMeta,
} from '../src/billing/entitlement-repository.js';
import { createGooglePlayVerifier } from '../src/billing/google-play.js';
import { verifyPurchase } from '../src/billing/verify.js';
import { billingResult } from '../src/billing/types.js';
import type { BillingVerifyResult, StoreVerifier } from '../src/billing/types.js';
import { reflectPremiumStatus } from '../src/billing/premium-status-reflect.js';
import {
  MemoryPlayAckOutbox,
  ackJobId,
  reflectDisposition,
  recoverPremiumAck,
  runPremiumAckRecovery,
  runPremiumAckSweep,
} from '../src/billing/premium-play-ack.js';
import type { AckJob } from '../src/billing/premium-play-ack.js';
import {
  handlePlayNotification,
  planPlayNotification,
  premiumProductIds,
  type FortuneNotificationDeps,
} from '../src/billing/fortune-pack-notifications.js';
import type { FortunePackVerifier } from '../src/billing/fortune-pack-store.js';
import type { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { registerFortunePackNotificationRoutes } from '../src/routes/fortune-pack-notifications.js';
import { premiumTerminalReflect, registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreSoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { ACCOUNT_DELETION_RECEIPTS, accountDeletionReceiptId } from '../src/account/deletion-barrier.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { signHs256, testApp, testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';
const YEARLY = 'app.oracly.premium.yearly';
const LIFETIME = 'app.oracly.premium.lifetime';
const FORTUNE = 'app.oracly.fortune.pack5';
const DAY = 86_400_000;
const PACKAGE = 'app.oracly';

// ---------------------------------------------------------------- fakes

type PlayStep =
  | { kind: 'status'; status: number; body?: unknown }
  | { kind: 'throw'; error: Error };

/** Scripted Play: one current answer per token; counts calls. */
function fakePlay() {
  const answers = new Map<string, PlayStep>();
  const calls: string[] = [];
  let tokenFailure: Error | null = null;
  const verifier = createGooglePlayVerifier({
    packageName: PACKAGE,
    credentials: null,
    useApplicationDefaultCredentials: true,
    getAccessToken: async () => {
      if (tokenFailure) throw tokenFailure;
      return 'fake-access-token';
    },
    fetchImpl: async (input) => {
      const url = decodeURIComponent(String(input));
      const token = url.slice(url.lastIndexOf('/tokens/') + '/tokens/'.length);
      calls.push(token);
      const step = answers.get(token);
      if (!step) return new Response(null, { status: 404 });
      if (step.kind === 'throw') throw step.error;
      return new Response(step.body == null ? null : JSON.stringify(step.body), { status: step.status });
    },
  });
  return {
    verifier,
    calls,
    set(token: string, step: PlayStep) {
      answers.set(token, step);
    },
    failAccessToken(error: Error | null) {
      tokenFailure = error;
    },
  };
}

function subscription(state: string, expiryMs: number, productId = MONTHLY): PlayStep {
  return {
    kind: 'status',
    status: 200,
    body: {
      subscriptionState: state,
      acknowledgementState: 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED',
      lineItems: [{ productId, expiryTime: new Date(expiryMs).toISOString() }],
    },
  };
}

function product(purchaseState: 0 | 1 | 2): PlayStep {
  return { kind: 'status', status: 200, body: { purchaseState, acknowledgementState: 1 } };
}

const unconfiguredApple: StoreVerifier = {
  configured: false,
  verify: async () => billingResult('unverified', 'provider_not_configured'),
};

/** Real guard query over the in-memory store (where == + limit). */
function guardFirestore(store: MemoryDocumentStore): Firestore {
  return {
    collection: (name: string) => ({
      where: (field: string, _op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => ({
            docs: [...store.docs.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
              .slice(0, n)
              .map(([, data]) => ({ data: () => ({ ...data }) })),
          }),
        }),
      }),
    }),
  } as unknown as Firestore;
}

function harness() {
  const store = new MemoryDocumentStore();
  const repo = new FirestoreEntitlementRepository(store);
  const play = fakePlay();
  const providers = { google: play.verifier, apple: unconfiguredApple };
  const verify = (productId: string, token: string) =>
    verifyPurchase({ platform: 'android', productId, purchaseToken: token }, providers);
  const reflect = (token: string, now?: () => number) =>
    reflectPremiumStatus({ purchaseToken: token, repository: repo, verify, now });
  const premiumAt = (identity: string, atMs: number) =>
    new FirestoreSoulmateEntitlementGuard(guardFirestore(store), { now: () => new Date(atMs) })
      .isPremiumActive(identity);
  const premium = (identity: string) => premiumAt(identity, Date.now());
  const docs = () => JSON.stringify([...store.docs.entries()]);
  // Doc IDs are hashed: read back through the repository's read-only lookup.
  const bindingDoc = (platform: 'android' | 'ios', token: string) =>
    repo.peekBinding(purchaseBindingKey(platform, token));
  async function seed(
    identity: string,
    token: string,
    productId: string,
    entitlement: Partial<EntitlementStatusMeta> = {},
    platform: 'android' | 'ios' = 'android',
  ) {
    const kind = productId === LIFETIME ? 'lifetime' : 'subscription';
    const outcome = await repo.claim(purchaseBindingKey(platform, token), identity, {
      platform,
      productId,
      entitlement: {
        status: 'active',
        expiryAtMs: kind === 'lifetime' ? null : Date.now() + 20 * DAY,
        verifiedAtMs: Date.now() - 60_000,
        kind,
        ...entitlement,
      },
    });
    expect(outcome).toBe('claimed');
  }
  return { store, repo, play, providers, verify, reflect, premium, premiumAt, docs, bindingDoc, seed };
}

function rtdn(payload: Record<string, unknown>, messageId = `m-${Math.random()}`) {
  return {
    message: {
      messageId,
      data: Buffer.from(JSON.stringify({ packageName: PACKAGE, eventTimeMillis: String(Date.now()), ...payload })).toString('base64'),
    },
  };
}

const subNotice = (token: string, notificationType: number, subscriptionId = MONTHLY) =>
  rtdn({ subscriptionNotification: { version: '1.0', notificationType, purchaseToken: token, subscriptionId } });
const oneTimeNotice = (token: string, notificationType: number, sku: string) =>
  rtdn({ oneTimeProductNotification: { version: '1.0', notificationType, purchaseToken: token, sku } });
const voidedNotice = (token: string, productType: 1 | 2, refundType: 1 | 2 = 1) =>
  rtdn({ voidedPurchaseNotification: { purchaseToken: token, orderId: 'GPA.0000-0000', productType, refundType } });

function notificationDeps(
  h: ReturnType<typeof harness>,
  overrides: Partial<FortuneNotificationDeps> = {},
): FortuneNotificationDeps & { fortuneVerify: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> } {
  const fortuneVerify = vi.fn(async () => ({ kind: 'unavailable', reason: 'not_expected' }));
  const inspect = vi.fn(async () => null);
  return {
    enabled: false,
    ledger: { inspectPurchase: inspect } as unknown as FirestoreReadingCreditLedger,
    verifier: { verify: fortuneVerify } as unknown as FortunePackVerifier,
    playPackageName: PACKAGE,
    appleBundleId: null,
    appleEnvironment: null,
    premiumProductIds: premiumProductIds(),
    fortuneProductIds: new Set([FORTUNE]),
    authorizePlayPush: async (authorization) => authorization === 'Bearer oidc-ok',
    verifyAppleNotification: async () => ({ ok: false as const, reason: 'signature_invalid' as const }),
    reflectPremium: (token) => h.reflect(token),
    fortuneVerify,
    inspect,
    ...overrides,
  } as FortuneNotificationDeps & { fortuneVerify: ReturnType<typeof vi.fn>; inspect: ReturnType<typeof vi.fn> };
}

const OIDC = 'Bearer oidc-ok';
const RTDN_URL = '/v1/billing/fortune-packs/notifications/google';

/** In-process Fastify inject only (light-my-request); never a network call. */
function postJson(
  app: FastifyInstance,
  url: string,
  authorization: string,
  payload: object,
) {
  return app.inject().post(url).headers({ authorization }).payload(payload).end();
}

// ------------------------------------------------- lifetime / subscriptions

describe('G10B lifetime refund', () => {
  it('voided one-time (productType 2) + Play purchaseState 1 → binding inactive, gate denies', async () => {
    const h = harness();
    const owner = keyOf('life-user');
    await h.seed(owner, 'life-tok', LIFETIME);
    expect(await h.premium(owner)).toBe(true);
    h.play.set('life-tok', product(1));
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('life-tok', 2));
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(await h.bindingDoc('android', 'life-tok')).toMatchObject({ identityKey: owner, status: 'inactive', kind: 'lifetime' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('ONE_TIME_PRODUCT_CANCELED (type 2) for the lifetime SKU → reflected the same way', async () => {
    const h = harness();
    const owner = keyOf('life-user-2');
    await h.seed(owner, 'life-tok-2', LIFETIME);
    h.play.set('life-tok-2', product(1));
    const seen: string[] = [];
    const reply = await handlePlayNotification(
      notificationDeps(h, { onPremiumPurchase: async (token) => { seen.push(token); } }),
      OIDC,
      oneTimeNotice('life-tok-2', 2, LIFETIME),
    );
    expect(reply.http).toBe(200);
    expect(seen).toEqual(['life-tok-2']); // existing ack/recovery hook still runs
    expect(await h.premium(owner)).toBe(false);
  });

  it('refund without revoke (Play still Purchased, state 0): access kept', async () => {
    const h = harness();
    const owner = keyOf('life-keep');
    await h.seed(owner, 'life-keep-tok', LIFETIME);
    h.play.set('life-keep-tok', product(0));
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('life-keep-tok', 2));
    // P1-1(c): access kept, but never a silent success.
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_voided_still_active' } });
    expect(await h.bindingDoc('android', 'life-keep-tok')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
  });

  it('P1-1(c): voided subscription (productType 1) while Play is still ACTIVE → kept, premium_voided_still_active', async () => {
    const h = harness();
    const owner = keyOf('voided-active-sub');
    await h.seed(owner, 'va-sub', MONTHLY);
    h.play.set('va-sub', subscription('SUBSCRIPTION_STATE_ACTIVE', Date.now() + 20 * DAY));
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('va-sub', 1));
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_voided_still_active' } });
    expect(await h.bindingDoc('android', 'va-sub')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
  });

  it('P1-1(c): a non-voided notice with Play active keeps the plain premium_recorded reason', async () => {
    const h = harness();
    await h.seed(keyOf('plain-active'), 'pa-sub', MONTHLY);
    h.play.set('pa-sub', subscription('SUBSCRIPTION_STATE_ACTIVE', Date.now() + 20 * DAY));
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, subNotice('pa-sub', 2));
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
  });
});

describe('G10B subscriptions: cancel, expire, revoke, grace, hold, recover', () => {
  for (const productId of [MONTHLY, YEARLY]) {
    it(`${productId}: SUBSCRIPTION_CANCELED (Play CANCELED, expiry in future) → access until expiry, then none`, async () => {
      const h = harness();
      const owner = keyOf(`cancel-${productId}`);
      const token = `cancel-tok-${productId}`;
      const expiry = Date.now() + 5 * DAY;
      await h.seed(owner, token, productId, { expiryAtMs: Date.now() + 30 * DAY });
      h.play.set(token, subscription('SUBSCRIPTION_STATE_CANCELED', expiry, productId));
      const reply = await handlePlayNotification(notificationDeps(h), OIDC, subNotice(token, 3, productId));
      expect(reply.http).toBe(200);
      const stored = await h.bindingDoc('android', token);
      expect(stored).toMatchObject({ status: 'active', identityKey: owner });
      const raw = [...h.store.docs.values()].find((d) => d.identityKey === owner)!;
      expect(raw.expiryAtMs).toBe(expiry);
      expect(await h.premiumAt(owner, Date.now())).toBe(true);
      expect(await h.premiumAt(owner, expiry - 1)).toBe(true);
      expect(await h.premiumAt(owner, expiry + 1)).toBe(false);
    });
  }

  it('SUBSCRIPTION_EXPIRED (13) → expired, gate denies', async () => {
    const h = harness();
    const owner = keyOf('expired-user');
    await h.seed(owner, 'exp-tok', MONTHLY);
    h.play.set('exp-tok', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - DAY));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('exp-tok', 13));
    expect(await h.bindingDoc('android', 'exp-tok')).toMatchObject({ status: 'expired' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('SUBSCRIPTION_REVOKED (12) / chargeback (voided productType 1) → Play EXPIRED → access removed at once', async () => {
    for (const notice of ['revoked', 'voided'] as const) {
      const h = harness();
      const owner = keyOf(`revoke-${notice}`);
      const token = `revoke-tok-${notice}`;
      await h.seed(owner, token, YEARLY, { expiryAtMs: Date.now() + 200 * DAY });
      // Revoked before expiry: Play reports the subscription EXPIRED.
      h.play.set(token, subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1, YEARLY));
      const body = notice === 'revoked' ? subNotice(token, 12, YEARLY) : voidedNotice(token, 1);
      const reply = await handlePlayNotification(notificationDeps(h), OIDC, body);
      expect(reply.body).toMatchObject({ status: 'reflected', reason: 'premium_recorded' });
      expect(await h.bindingDoc('android', token)).toMatchObject({
        identityKey: owner,
        productId: YEARLY,
        status: 'expired',
        kind: 'subscription',
      });
      expect(await h.premium(owner)).toBe(false);
    }
  });

  it('grace period (IN_GRACE_PERIOD) → access kept; account hold (ON_HOLD) → none; RECOVERED / RESTARTED → access back', async () => {
    const h = harness();
    const owner = keyOf('grace-user');
    await h.seed(owner, 'grace-tok', MONTHLY);
    h.play.set('grace-tok', subscription('SUBSCRIPTION_STATE_IN_GRACE_PERIOD', Date.now() - 1));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('grace-tok', 6));
    expect(await h.bindingDoc('android', 'grace-tok')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);

    h.play.set('grace-tok', subscription('SUBSCRIPTION_STATE_ON_HOLD', Date.now() - 1));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('grace-tok', 5));
    expect(await h.bindingDoc('android', 'grace-tok')).toMatchObject({ status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);

    for (const type of [1, 7]) { // RECOVERED, RESTARTED
      h.play.set('grace-tok', subscription('SUBSCRIPTION_STATE_ON_HOLD', Date.now() - 1));
      await handlePlayNotification(notificationDeps(h), OIDC, subNotice('grace-tok', 5));
      expect(await h.premium(owner)).toBe(false);
      h.play.set('grace-tok', subscription('SUBSCRIPTION_STATE_ACTIVE', Date.now() + 30 * DAY));
      await handlePlayNotification(notificationDeps(h), OIDC, subNotice('grace-tok', type));
      expect(await h.bindingDoc('android', 'grace-tok')).toMatchObject({ status: 'active' });
      expect(await h.premium(owner)).toBe(true);
    }
  });

  it('PAUSED → no access', async () => {
    const h = harness();
    const owner = keyOf('paused-user');
    await h.seed(owner, 'paused-tok', MONTHLY);
    h.play.set('paused-tok', subscription('SUBSCRIPTION_STATE_PAUSED', Date.now() - 1));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('paused-tok', 10));
    expect(await h.premium(owner)).toBe(false);
  });
});

// --------------------------------------------- auto refund via ack close

describe('G10B automatic ack-deadline refund: sweep / recover terminal close reflects', () => {
  function ackJob(token: string, productId: string, overrides: Partial<AckJob> = {}): AckJob {
    const now = Date.now();
    return {
      id: ackJobId('android', token),
      identityKey: 'owner-of-job',
      platform: 'android',
      productId,
      purchaseToken: token,
      attempts: 0,
      createdAtMs: now,
      nextAttemptAtMs: now,
      status: 'pending',
      lastReason: 'awaiting_ack',
      ...overrides,
    };
  }

  it('sweep: Play says canceled (auto refund) → close + reflect of the SAME answer (one Play call) → gate denies', async () => {
    const h = harness();
    const owner = keyOf('auto-refund');
    await h.seed(owner, 'auto-tok', LIFETIME);
    h.play.set('auto-tok', product(1));
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(ackJob('auto-tok', LIFETIME));
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: Date.now(),
      reverify: (job) => h.verify(job.productId, job.purchaseToken),
      onTerminal: premiumTerminalReflect(h.repo),
    });
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 0 });
    expect(h.play.calls).toEqual(['auto-tok']); // reverify only: no second Play read
    expect(await outbox.get(ackJobId('android', 'auto-tok'))).toMatchObject({ status: 'closed', recoverable: false });
    expect(await h.bindingDoc('android', 'auto-tok')).toMatchObject({ identityKey: owner, status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('P2-1: definitive close, Play would answer 503 on any second read → binding still inactive', async () => {
    const h = harness();
    const owner = keyOf('auto-refund-503');
    await h.seed(owner, 'p21-tok', LIFETIME);
    h.play.set('p21-tok', product(1));
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(ackJob('p21-tok', LIFETIME));
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: Date.now(),
      reverify: async (job) => {
        const answer = await h.verify(job.productId, job.purchaseToken);
        h.play.set('p21-tok', { kind: 'status', status: 503 }); // Play degrades right after
        return answer;
      },
      onTerminal: premiumTerminalReflect(h.repo),
    });
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 0 });
    expect(h.play.calls).toHaveLength(1);
    expect(await h.bindingDoc('android', 'p21-tok')).toMatchObject({ status: 'inactive' });
  });

  it('P2-1: snapshot time is when the definitive reverify started', async () => {
    const h = harness();
    const owner = keyOf('auto-refund-time');
    await h.seed(owner, 'p21-time', LIFETIME, { verifiedAtMs: 1 });
    h.play.set('p21-time', product(1));
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(ackJob('p21-time', LIFETIME));
    const before = Date.now();
    let entered = 0;
    await runPremiumAckSweep({
      outbox,
      nowMs: Date.now(),
      reverify: async (job) => {
        entered = Date.now();
        await new Promise((resolve) => setTimeout(resolve, 15));
        return h.verify(job.productId, job.purchaseToken);
      },
      onTerminal: premiumTerminalReflect(h.repo),
    });
    const stored = await h.bindingDoc('android', 'p21-time');
    expect(stored?.verifiedAtMs).toBeGreaterThanOrEqual(before);
    expect(stored?.verifiedAtMs).toBeLessThanOrEqual(entered);
  });

  it('P2-1: reflection cannot be written (storage) → sweep attention +1 and a warn log with counts only', async () => {
    const h = harness();
    const owner = keyOf('auto-refund-storage');
    await h.seed(owner, 'p21-store', LIFETIME);
    h.play.set('p21-store', product(1));
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(ackJob('p21-store', LIFETIME));
    const failing: EntitlementBindingRepository = {
      peekOwner: (k) => h.repo.peekOwner(k),
      peekBinding: (k) => h.repo.peekBinding(k),
      claim: async () => 'error',
      recordStatus: async () => 'error',
    };
    const entries: Array<{ level: string; fields: Record<string, unknown>; message: string }> = [];
    const log = {
      warn: (fields: Record<string, unknown>, message: string) => entries.push({ level: 'warn', fields, message }),
      info: () => undefined,
      error: () => undefined,
    } as unknown as import('fastify').FastifyBaseLogger;
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: Date.now(),
      reverify: (job) => h.verify(job.productId, job.purchaseToken),
      onTerminal: premiumTerminalReflect(failing, log),
    });
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
    expect(await outbox.get(ackJobId('android', 'p21-store'))).toMatchObject({ status: 'closed', recoverable: false });
    expect(entries).toEqual([{
      level: 'warn',
      message: 'premium_terminal_reflect',
      fields: expect.objectContaining({ errorCode: 'retry_binding_write_failed', ackAttention: 1 }),
    }]);
    expect(JSON.stringify(entries)).not.toContain('p21-store');
    expect(JSON.stringify(entries)).not.toContain(owner);
  });

  it('recover: stalled job, Play now refunded/revoked → terminal + reflect; budget-deadline close does NOT reflect', async () => {
    const h = harness();
    const owner = keyOf('auto-refund-2');
    await h.seed(owner, 'auto-tok-2', MONTHLY);
    const outbox = new MemoryPlayAckOutbox();
    const old = Date.now() - 4 * DAY;
    await outbox.enqueue(ackJob('auto-tok-2', MONTHLY, { createdAtMs: old, nextAttemptAtMs: old }));
    const real = premiumTerminalReflect(h.repo);
    const hook = vi.fn(real);
    // 1) Budget spent: closed + recoverable (no Play state yet) → no reflect.
    const first = await runPremiumAckSweep({ outbox, nowMs: Date.now(), reverify: async () => billingResult('active'), onTerminal: hook });
    expect(first.closed).toBe(1);
    expect(hook).not.toHaveBeenCalled();
    expect(await h.premium(owner)).toBe(true);
    // 2) Play revoked it (automatic refund): recovery reverifies → terminal → reflect.
    h.play.set('auto-tok-2', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    const recovered = await runPremiumAckRecovery({
      outbox,
      nowMs: Date.now(),
      reverify: (job) => h.verify(job.productId, job.purchaseToken),
      onTerminal: hook,
    });
    expect(recovered).toEqual({ done: 0, terminal: 1, stalled: 0, skipped: 0 });
    expect(hook).toHaveBeenCalledTimes(1);
    expect(h.play.calls).toEqual(['auto-tok-2']); // recover reverify only
    expect(await h.bindingDoc('android', 'auto-tok-2')).toMatchObject({ status: 'expired' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('a failing onTerminal hook never changes the close / recover result (sweep flags attention)', async () => {
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(ackJob('boom-tok', MONTHLY));
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: Date.now(),
      reverify: async () => billingResult('expired', 'subscription_expired'),
      onTerminal: async () => { throw new Error('reflect exploded'); },
    });
    // G10B P2-1 — the close stands; the lost reflection is visible as attention.
    expect(tally).toEqual({ done: 0, closed: 1, pending: 0, attention: 1 });
    expect(await outbox.get(ackJobId('android', 'boom-tok'))).toMatchObject({ status: 'closed', recoverable: false });
    const outbox2 = new MemoryPlayAckOutbox();
    await outbox2.enqueue(ackJob('boom-tok-2', MONTHLY));
    const lease = await outbox2.claim(ackJobId('android', 'boom-tok-2'), { nowMs: Date.now(), mode: 'due' });
    await outbox2.close(ackJobId('android', 'boom-tok-2'), 'deadline', lease!.lease, { recoverable: true });
    expect(await recoverPremiumAck({
      outbox: outbox2,
      id: ackJobId('android', 'boom-tok-2'),
      nowMs: Date.now(),
      reverify: async () => billingResult('inactive', 'product_canceled'),
      onTerminal: async () => { throw new Error('reflect exploded'); },
    })).toBe('terminal');
  });

  it('transient reverify (no terminal close) never calls the hook', async () => {
    const outbox = new MemoryPlayAckOutbox();
    await outbox.enqueue(ackJob('tr-tok', MONTHLY));
    const hook = vi.fn(async () => undefined);
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: Date.now(),
      reverify: async () => billingResult('error', 'play_http_503'),
      onTerminal: hook,
    });
    expect(tally.pending).toBe(1);
    expect(hook).not.toHaveBeenCalled();
  });
});

// ------------------------------------------------ isolation: tokens, Apple

describe('G10B only the notified binding changes', () => {
  it('old token refund does not remove a newer valid Premium binding', async () => {
    const h = harness();
    const owner = keyOf('two-tokens');
    await h.seed(owner, 'old-tok', MONTHLY);
    await h.seed(owner, 'new-tok', YEARLY, { expiryAtMs: Date.now() + 300 * DAY });
    const before = await h.bindingDoc('android', 'new-tok');
    h.play.set('old-tok', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('old-tok', 1));
    expect(await h.bindingDoc('android', 'old-tok')).toMatchObject({ status: 'expired' });
    expect(await h.bindingDoc('android', 'new-tok')).toEqual(before);
    expect(h.play.calls).toEqual(['old-tok']);
    expect(await h.premium(owner)).toBe(true);
  });

  it('Apple-sourced Premium is kept when an Android lifetime is refunded', async () => {
    const h = harness();
    const owner = keyOf('apple-and-android');
    await h.seed(owner, 'ios-tx-1', MONTHLY, {}, 'ios');
    await h.seed(owner, 'droid-life', LIFETIME);
    const appleBefore = await h.bindingDoc('ios', 'ios-tx-1');
    h.play.set('droid-life', product(1));
    await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('droid-life', 2));
    expect(await h.bindingDoc('android', 'droid-life')).toMatchObject({ status: 'inactive' });
    expect(await h.bindingDoc('ios', 'ios-tx-1')).toEqual(appleBefore);
    expect(await h.premium(owner)).toBe(true);
  });

  it('another user\'s binding is never touched; reflect never claims', async () => {
    const h = harness();
    const a = keyOf('owner-a');
    const b = keyOf('owner-b');
    await h.seed(a, 'tok-a', MONTHLY);
    await h.seed(b, 'tok-b', MONTHLY);
    const bBefore = await h.bindingDoc('android', 'tok-b');
    const claim = vi.spyOn(h.repo, 'claim');
    const claimAck = vi.spyOn(h.repo, 'claimWithPlayAck');
    h.play.set('tok-a', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('tok-a', 13));
    expect(await h.bindingDoc('android', 'tok-b')).toEqual(bBefore);
    expect(claim).not.toHaveBeenCalled();
    expect(claimAck).not.toHaveBeenCalled();
    expect(await h.bindingDoc('android', 'tok-a')).toMatchObject({ identityKey: a });
  });

  it('unbound token: no Play call, nothing written, active Play state grants nothing', async () => {
    const h = harness();
    h.play.set('stranger-tok', subscription('SUBSCRIPTION_STATE_ACTIVE', Date.now() + DAY));
    const before = h.docs();
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, subNotice('stranger-tok', 4));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(h.play.calls).toEqual([]);
    expect(h.docs()).toBe(before);
  });
});

// --------------------------------------------- forged / unauthorized RTDN

describe('G10B forged or unauthorized RTDN writes nothing', () => {
  it('OIDC rejected → 401, no Play call, no write (flag on or off)', async () => {
    for (const enabled of [true, false]) {
      const h = harness();
      await h.seed(keyOf('victim'), 'victim-tok', MONTHLY);
      h.play.set('victim-tok', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
      const before = h.docs();
      for (const auth of [undefined, 'Bearer forged', 'Basic x']) {
        const reply = await handlePlayNotification(notificationDeps(h, { enabled }), auth, voidedNotice('victim-tok', 1));
        expect(reply).toEqual({ http: 401, body: { status: 'rejected', reason: 'push_unauthorized' } });
      }
      const throwing = await handlePlayNotification(
        notificationDeps(h, { enabled, authorizePlayPush: async () => { throw new Error('jwks down'); } }),
        OIDC,
        voidedNotice('victim-tok', 1),
      );
      expect(throwing.http).toBe(401);
      expect(h.play.calls).toEqual([]);
      expect(h.docs()).toBe(before);
    }
  });

  it('package mismatch → ignored, no Play call, no write', async () => {
    for (const enabled of [true, false]) {
      const h = harness();
      await h.seed(keyOf('victim-2'), 'victim-tok-2', LIFETIME);
      h.play.set('victim-tok-2', product(1));
      const before = h.docs();
      const forged = {
        message: {
          messageId: 'forged-1',
          data: Buffer.from(JSON.stringify({
            packageName: 'com.attacker',
            voidedPurchaseNotification: { purchaseToken: 'victim-tok-2', productType: 2, refundType: 1 },
          })).toString('base64'),
        },
      };
      const reply = await handlePlayNotification(notificationDeps(h, { enabled }), OIDC, forged);
      expect(reply.http).toBe(200);
      expect(reply.body.status).toBe('ignored');
      expect(h.play.calls).toEqual([]);
      expect(h.docs()).toBe(before);
    }
  });
});

// --------------------------------------- repeated / reordered / raced

describe('G10B repeated and reordered notices; reflect vs verify race (monotonic)', () => {
  it('the same RTDN delivered twice: same final state, no second owner, no claim', async () => {
    const h = harness();
    const owner = keyOf('dup-user');
    await h.seed(owner, 'dup-tok', LIFETIME);
    h.play.set('dup-tok', product(1));
    const notice = voidedNotice('dup-tok', 2);
    const r1 = await handlePlayNotification(notificationDeps(h), OIDC, notice);
    const after1 = await h.bindingDoc('android', 'dup-tok');
    const r2 = await handlePlayNotification(notificationDeps(h), OIDC, notice);
    const after2 = await h.bindingDoc('android', 'dup-tok');
    expect(r1.http).toBe(200);
    expect(r2.http).toBe(200);
    expect(after2).toMatchObject({ identityKey: owner, status: 'inactive', productId: LIFETIME });
    expect({ ...after2, verifiedAtMs: 0 }).toEqual({ ...after1, verifiedAtMs: 0 });
    expect([...h.store.docs.keys()].filter((k) => k.startsWith('purchaseBindings/'))).toHaveLength(1);
  });

  it('reordered notices (RECOVERED before ON_HOLD arrives): the body is ignored, the current Play state wins', async () => {
    const h = harness();
    const owner = keyOf('order-user');
    await h.seed(owner, 'order-tok', MONTHLY);
    // Play is ACTIVE again now; the late ON_HOLD notice must not remove access.
    h.play.set('order-tok', subscription('SUBSCRIPTION_STATE_ACTIVE', Date.now() + 30 * DAY));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('order-tok', 1)); // RECOVERED
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('order-tok', 5)); // late ON_HOLD
    expect(await h.bindingDoc('android', 'order-tok')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
  });

  it('two reflections racing: the older Play read finishing last is rejected as stale', async () => {
    const h = harness();
    const owner = keyOf('race-user');
    await h.seed(owner, 'race-tok', MONTHLY);
    let releaseOld!: () => void;
    const oldGate = new Promise<void>((resolve) => { releaseOld = resolve; });
    const t = Date.now();
    // Old read (active) answers late; new read (expired) answers first.
    const oldRead = reflectPremiumStatus({
      purchaseToken: 'race-tok',
      repository: h.repo,
      verify: async () => { await oldGate; return billingResult('active', 'subscription_active', t + 30 * DAY); },
      now: () => t + 1_000,
    });
    const newRead = await reflectPremiumStatus({
      purchaseToken: 'race-tok',
      repository: h.repo,
      verify: async () => billingResult('expired', 'subscription_expired'),
      now: () => t + 2_000,
    });
    releaseOld();
    expect(newRead).toEqual({ result: 'recorded', status: 'expired' });
    expect(await oldRead).toEqual({ result: 'stale' });
    expect(await h.bindingDoc('android', 'race-tok')).toMatchObject({ status: 'expired', verifiedAtMs: t + 2_000 });
  });

  const authed = () => testConfig({
    AI_DEV_AUTH_BYPASS: 'false',
    AI_AUTH_REQUIRED: 'true',
    AI_JWT_SECRET: 'g10b-test-secret',
    AI_JWT_ISSUER: 'https://issuer.example',
    AI_JWT_AUDIENCE: 'oracly-ai',
    FIREBASE_PROJECT_ID: '',
    AI_JWKS_URL: '',
  });
  const bearer = (sub: string) => `Bearer ${signHs256('g10b-test-secret', { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

  async function verifyApp(repo: EntitlementBindingRepository, google: StoreVerifier) {
    const app = Fastify();
    await registerBillingRoutes(app, authed(), { google }, repo, new MemorySharedWindowStore());
    await app.ready();
    return app;
  }

  it('user verify (older Play read, active) racing a newer RTDN reflect (revoked): revoke is kept', async () => {
    const h = harness();
    const owner = keyOf('race-verify');
    await h.seed(owner, 'rv-tok', MONTHLY);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const google: StoreVerifier = {
      configured: true,
      verify: async () => {
        const stale = billingResult('active', 'subscription_active', Date.now() + 30 * DAY);
        entered();
        await gate;
        return stale;
      },
    };
    const app = await verifyApp(h.repo, google);
    const pending = postJson(app, '/v1/billing/verify', bearer('race-verify'), { platform: 'android', productId: MONTHLY, purchaseToken: 'rv-tok' });
    await inside;
    // Newer Play read (stamped later than the verify will be).
    const reflected = await reflectPremiumStatus({
      purchaseToken: 'rv-tok',
      repository: h.repo,
      verify: async () => billingResult('expired', 'subscription_expired'),
      now: () => Date.now() + 60_000,
    });
    expect(reflected).toEqual({ result: 'recorded', status: 'expired' });
    release();
    const response = await pending;
    expect(response.statusCode).toBe(200);
    expect(await h.bindingDoc('android', 'rv-tok')).toMatchObject({ identityKey: owner, status: 'expired' });
    expect(await h.premium(owner)).toBe(false);
    await app.close();
  });

  it('newer user verify (non-active) after an older reflect: verify recordStatus still writes (existing caller unchanged)', async () => {
    const h = harness();
    const owner = keyOf('verify-newer');
    await h.seed(owner, 'vn-tok', MONTHLY);
    expect(await reflectPremiumStatus({
      purchaseToken: 'vn-tok',
      repository: h.repo,
      verify: async () => billingResult('active', 'subscription_active', Date.now() + 10 * DAY),
      now: () => Date.now() - 5_000,
    })).toEqual({ result: 'recorded', status: 'active' });
    const google: StoreVerifier = { configured: true, verify: async () => billingResult('expired', 'subscription_expired') };
    const app = await verifyApp(h.repo, google);
    const response = await postJson(app, '/v1/billing/verify', bearer('verify-newer'), { platform: 'android', productId: MONTHLY, purchaseToken: 'vn-tok' });
    expect(response.json()).toEqual({ status: 'expired', reason: 'subscription_expired' });
    expect(await h.bindingDoc('android', 'vn-tok')).toMatchObject({ status: 'expired' });
    await app.close();
  });
});

// --------------------------------------------------- transient failures

describe('G10B transient / uncertain Play answers: no write, retryable', () => {
  const cases: Array<[string, (play: ReturnType<typeof fakePlay>, token: string) => void]> = [
    ['429', (p, t) => p.set(t, { kind: 'status', status: 429 })],
    ['500', (p, t) => p.set(t, { kind: 'status', status: 500 })],
    ['503', (p, t) => p.set(t, { kind: 'status', status: 503 })],
    ['network', (p, t) => p.set(t, { kind: 'throw', error: new TypeError('fetch failed') })],
    ['timeout', (p, t) => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      p.set(t, { kind: 'throw', error });
    }],
    ['401', (p, t) => p.set(t, { kind: 'status', status: 401 })],
    ['403', (p, t) => p.set(t, { kind: 'status', status: 403 })],
    ['missing_credentials', (p) => p.failAccessToken(new Error('missing_credentials'))],
    ['unknown state', (p, t) => p.set(t, subscription('SUBSCRIPTION_STATE_SOMETHING_NEW', Date.now() - 1))],
  ];
  for (const [name, arrange] of cases) {
    it(`${name}: binding unchanged, reflect → retry, RTDN → 503 pending`, async () => {
      const h = harness();
      const owner = keyOf(`transient-${name}`);
      await h.seed(owner, 'tr-tok', LIFETIME);
      arrange(h.play, 'tr-tok');
      const before = h.docs();
      const direct = await h.reflect('tr-tok');
      expect(direct.result).toBe('retry');
      const reply = await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('tr-tok', 2));
      expect(reply.http).toBe(503);
      expect(reply.body.status).toBe('pending');
      expect(String(reply.body.reason)).toMatch(/^premium_retry_/);
      expect(h.docs()).toBe(before);
      expect(await h.premium(owner)).toBe(true);
    });
  }

  it('provider not configured → retry, no write', async () => {
    const h = harness();
    await h.seed(keyOf('noconf'), 'nc-tok', MONTHLY);
    const before = h.docs();
    const outcome = await reflectPremiumStatus({
      purchaseToken: 'nc-tok',
      repository: h.repo,
      verify: (productId, token) => verifyPurchase(
        { platform: 'android', productId, purchaseToken: token },
        { google: { configured: false, verify: async () => billingResult('active') }, apple: unconfiguredApple },
      ),
    });
    expect(outcome).toEqual({ result: 'retry', reason: 'provider_not_configured' });
    expect(h.docs()).toBe(before);
  });

  it('binding storage unavailable → retry (FailClosed repository), no Play call', async () => {
    const play = fakePlay();
    const outcome = await reflectPremiumStatus({
      purchaseToken: 'any',
      repository: new FailClosedEntitlementRepository(),
      verify: (productId, token) => verifyPurchase({ platform: 'android', productId, purchaseToken: token }, { google: play.verifier, apple: unconfiguredApple }),
    });
    expect(outcome).toEqual({ result: 'retry', reason: 'binding_unavailable' });
    expect(play.calls).toEqual([]);
  });

  it('a throwing reflect hook answers 503 (redelivery), never 2xx', async () => {
    const h = harness();
    const reply = await handlePlayNotification(
      notificationDeps(h, { reflectPremium: async () => { throw new Error('boom'); } }),
      OIDC,
      subNotice('x-tok', 3),
    );
    expect(reply).toEqual({ http: 503, body: { status: 'pending', reason: 'premium_retry_reflect_failed' } });
  });

  it('reflectDisposition reuses the G10A classification (terminal + no-access states write; the rest retries)', () => {
    expect(reflectDisposition(billingResult('active'))).toBe('write');
    expect(reflectDisposition(billingResult('expired', 'subscription_expired'))).toBe('write');
    expect(reflectDisposition(billingResult('inactive', 'product_canceled'))).toBe('write');
    expect(reflectDisposition(billingResult('inactive', 'not_found'))).toBe('write');
    expect(reflectDisposition(billingResult('inactive', 'subscription_state_on_hold'))).toBe('write');
    expect(reflectDisposition(billingResult('inactive', 'subscription_state_paused'))).toBe('write');
    expect(reflectDisposition(billingResult('pending', 'subscription_pending'))).toBe('write');
    expect(reflectDisposition(billingResult('error', 'provider_unavailable'))).toBe('retry');
    expect(reflectDisposition(billingResult('error', 'play_http_429'))).toBe('retry');
    expect(reflectDisposition(billingResult('error', 'play_http_401'))).toBe('retry');
    expect(reflectDisposition(billingResult('unverified', 'provider_not_configured'))).toBe('retry');
    expect(reflectDisposition(billingResult('unverified', 'unknown_subscription_state'))).toBe('retry');
    expect(reflectDisposition(billingResult('unverified', 'missing_expiry'))).toBe('retry');
    expect(reflectDisposition({ status: 'inactive', reason: 'something_new' } as BillingVerifyResult)).toBe('retry');
  });
});

// ------------------------------------------------------ account deletion

describe('G10B account deletion barrier', () => {
  it('deleting identity (barrier present): Play read, nothing written', async () => {
    const h = harness();
    const owner = keyOf('deleting-user');
    await h.seed(owner, 'del-tok', LIFETIME);
    h.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(owner)}`, { status: 'deleting' });
    h.play.set('del-tok', product(1));
    const before = h.docs();
    expect(await h.reflect('del-tok')).toEqual({ result: 'skipped', reason: 'account_deleted' });
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, voidedNotice('del-tok', 2));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium_account_deleted' } });
    expect(h.docs()).toBe(before);
  });

  it('deleted identity (anonymized binding, identityKey null): no Play call, nothing written', async () => {
    const h = harness();
    const owner = keyOf('deleted-user');
    await h.seed(owner, 'anon-tok', LIFETIME);
    const [path, data] = [...h.store.docs.entries()].find(([, d]) => d.identityKey === owner)!;
    h.store.docs.set(path, { ...data, identityKey: null, rebindEligible: true, previousOwnerHash: 'h' });
    h.play.set('anon-tok', product(1));
    const before = h.docs();
    expect(await h.reflect('anon-tok')).toEqual({ result: 'unowned' });
    expect(h.play.calls).toEqual([]);
    expect(h.docs()).toBe(before);
  });
});

describe('G10B account deletion barrier on every write path', () => {
  const barrier = (h: ReturnType<typeof harness>, owner: string) =>
    h.store.docs.set(`${ACCOUNT_DELETION_RECEIPTS}/${accountDeletionReceiptId(owner)}`, { status: 'deleting' });

  it('RTDN path alone: deleting owner → 200 premium_account_deleted, binding unchanged', async () => {
    const h = harness();
    const owner = keyOf('deleting-rtdn');
    await h.seed(owner, 'del-rtdn-tok', MONTHLY);
    barrier(h, owner);
    h.play.set('del-rtdn-tok', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    const before = h.docs();
    const reply = await handlePlayNotification(notificationDeps(h), OIDC, subNotice('del-rtdn-tok', 12));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium_account_deleted' } });
    expect(h.docs()).toBe(before);
  });

  it('user verify path: deleting owner, definitive expired verify → nothing written', async () => {
    const h = harness();
    const owner = keyOf('deleting-verify');
    await h.seed(owner, 'del-verify-tok', MONTHLY);
    barrier(h, owner);
    h.play.set('del-verify-tok', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    const before = h.docs();
    const app = await verifyRouteApp(h.repo, h.play.verifier);
    const response = await postJson(app, '/v1/billing/verify', verifyBearer('deleting-verify'), { platform: 'android', productId: MONTHLY, purchaseToken: 'del-verify-tok' });
    expect(response.json()).toMatchObject({ status: 'expired' });
    expect(h.docs()).toBe(before);
    await app.close();
  });

  it('ack sweep terminal close path: deleting owner → reflect skipped, binding unchanged', async () => {
    const h = harness();
    const owner = keyOf('deleting-sweep');
    await h.seed(owner, 'del-sweep-tok', LIFETIME);
    barrier(h, owner);
    h.play.set('del-sweep-tok', product(1));
    const outbox = new MemoryPlayAckOutbox();
    const now = Date.now();
    await outbox.enqueue({
      id: ackJobId('android', 'del-sweep-tok'), identityKey: owner, platform: 'android', productId: LIFETIME,
      purchaseToken: 'del-sweep-tok', attempts: 0, createdAtMs: now, nextAttemptAtMs: now, status: 'pending', lastReason: 'awaiting_ack',
    });
    const before = h.docs();
    const outcomes: unknown[] = [];
    const tally = await runPremiumAckSweep({
      outbox,
      nowMs: now,
      reverify: (job) => h.verify(job.productId, job.purchaseToken),
      onTerminal: async (job, verified, readStartedAtMs) => {
        const outcome = await premiumTerminalReflect(h.repo)(job, verified, readStartedAtMs);
        outcomes.push(outcome);
        return outcome;
      },
    });
    expect(tally.closed).toBe(1);
    expect(outcomes).toEqual([{ result: 'skipped', reason: 'account_deleted' }]);
    expect(h.docs()).toBe(before);
  });
});

// ------------------------------- verify route: only definitive writes (K3)

const VERIFY_SECRET = 'g10b-verify-secret';
function verifyBearer(sub: string) {
  return `Bearer ${signHs256(VERIFY_SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;
}
async function verifyRouteApp(repo: EntitlementBindingRepository, google: StoreVerifier) {
  const config = testConfig({
    AI_DEV_AUTH_BYPASS: 'false',
    AI_AUTH_REQUIRED: 'true',
    AI_JWT_SECRET: VERIFY_SECRET,
    AI_JWT_ISSUER: 'https://issuer.example',
    AI_JWT_AUDIENCE: 'oracly-ai',
    FIREBASE_PROJECT_ID: '',
    AI_JWKS_URL: '',
  });
  const app = Fastify();
  await registerBillingRoutes(app, config, { google }, repo, new MemorySharedWindowStore());
  await app.ready();
  return app;
}

describe('G10B verify route (SMD1-E1 branch): a transient answer never removes an owned Premium binding', () => {
  const transient: Array<[string, (h: ReturnType<typeof harness>, token: string) => StoreVerifier]> = [
    ['429', (h, t) => { h.play.set(t, { kind: 'status', status: 429 }); return h.play.verifier; }],
    ['500', (h, t) => { h.play.set(t, { kind: 'status', status: 500 }); return h.play.verifier; }],
    ['503', (h, t) => { h.play.set(t, { kind: 'status', status: 503 }); return h.play.verifier; }],
    ['network', (h, t) => { h.play.set(t, { kind: 'throw', error: new TypeError('fetch failed') }); return h.play.verifier; }],
    ['timeout', (h, t) => {
      const error = new Error('The operation was aborted due to timeout');
      error.name = 'TimeoutError';
      h.play.set(t, { kind: 'throw', error });
      return h.play.verifier;
    }],
    ['401', (h, t) => { h.play.set(t, { kind: 'status', status: 401 }); return h.play.verifier; }],
    ['403', (h, t) => { h.play.set(t, { kind: 'status', status: 403 }); return h.play.verifier; }],
    // D-209 R1 — a bodyless Play 404 can come from a wrong package / target: not definitive, never written.
    ['not found (404, unconfirmed)', (h, t) => { h.play.set(t, { kind: 'status', status: 404 }); return h.play.verifier; }],
    ['missing_credentials', (h) => { h.play.failAccessToken(new Error('missing_credentials')); return h.play.verifier; }],
    ['unknown subscription state', (h, t) => { h.play.set(t, subscription('SUBSCRIPTION_STATE_SOMETHING_NEW', Date.now() + DAY)); return h.play.verifier; }],
    ['missing expiry', (h, t) => {
      h.play.set(t, { kind: 'status', status: 200, body: { subscriptionState: 'SUBSCRIPTION_STATE_ACTIVE', lineItems: [{ productId: MONTHLY }] } });
      return h.play.verifier;
    }],
    ['provider_not_configured', () => ({ configured: false, verify: async () => billingResult('active') })],
    ['verifier throws', () => ({ configured: true, verify: async () => { throw new Error('boom'); } })],
    ['purchase_bound_to_other_account (Play account tag mismatch)', () => ({
      configured: true,
      verify: async () => ({ ...billingResult('active', 'subscription_active', Date.now() + DAY), playAccountTag: 'someone-else-tag' }),
    })],
  ];
  for (const [name, arrange] of transient) {
    it(`${name}: owner's active binding byte-identical, gate still true, wire response unchanged shape`, async () => {
      const h = harness();
      const owner = keyOf('verify-transient');
      await h.seed(owner, 'vt-tok', MONTHLY);
      const google = arrange(h, 'vt-tok');
      const before = h.docs();
      const app = await verifyRouteApp(h.repo, google);
      const response = await postJson(app, '/v1/billing/verify', verifyBearer('verify-transient'), { platform: 'android', productId: MONTHLY, purchaseToken: 'vt-tok' });
      const wire = response.json() as Record<string, unknown>;
      expect(response.statusCode).toBe(200);
      expect(wire.status).not.toBe('active');
      expect(Object.keys(wire).sort()).toEqual(wire.reason ? ['reason', 'status'] : ['status']);
      expect(h.docs()).toBe(before);
      expect(await h.premium(owner)).toBe(true);
      await app.close();
    });
  }

  const definitive: Array<[string, string, PlayStep, string]> = [
    ['expired', MONTHLY, subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - DAY), 'expired'],
    ['revoked (Play EXPIRED before term end)', YEARLY, subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1, YEARLY), 'expired'],
    ['canceled past expiry', MONTHLY, subscription('SUBSCRIPTION_STATE_CANCELED', Date.now() - 1), 'expired'],
    ['lifetime canceled/refunded', LIFETIME, product(1), 'inactive'],
    ['account hold', MONTHLY, subscription('SUBSCRIPTION_STATE_ON_HOLD', Date.now() - 1), 'inactive'],
    ['gone (410)', MONTHLY, { kind: 'status', status: 410 }, 'inactive'],
  ];
  for (const [name, productId, step, status] of definitive) {
    it(`definitive ${name}: still written (SMD1-E1 regression), gate false`, async () => {
      const h = harness();
      const owner = keyOf('verify-definitive');
      await h.seed(owner, 'vd-tok', productId);
      h.play.set('vd-tok', step);
      const app = await verifyRouteApp(h.repo, h.play.verifier);
      const response = await postJson(app, '/v1/billing/verify', verifyBearer('verify-definitive'), { platform: 'android', productId, purchaseToken: 'vd-tok' });
      expect(response.json()).toMatchObject({ status });
      expect(await h.bindingDoc('android', 'vd-tok')).toMatchObject({ identityKey: owner, status });
      expect(await h.premium(owner)).toBe(false);
      await app.close();
    });
  }

  it('iOS branch unchanged: Apple revoked verify still written', async () => {
    const h = harness();
    const owner = keyOf('verify-ios');
    await h.seed(owner, 'ios-tx', MONTHLY, {}, 'ios');
    const config = testConfig({
      AI_DEV_AUTH_BYPASS: 'false', AI_AUTH_REQUIRED: 'true', AI_JWT_SECRET: VERIFY_SECRET,
      AI_JWT_ISSUER: 'https://issuer.example', AI_JWT_AUDIENCE: 'oracly-ai', FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '',
    });
    const app = Fastify();
    const apple: StoreVerifier = { configured: true, verify: async () => billingResult('inactive', 'revoked') };
    await registerBillingRoutes(app, config, { apple }, h.repo, new MemorySharedWindowStore());
    await app.ready();
    const response = await postJson(app, '/v1/billing/verify', verifyBearer('verify-ios'), { platform: 'ios', productId: MONTHLY, purchaseToken: 'ios-tx' });
    expect(response.json()).toEqual({ status: 'inactive', reason: 'revoked' });
    expect(await h.bindingDoc('ios', 'ios-tx')).toMatchObject({ status: 'inactive' });
    await app.close();
  });
});

// ------------------------------------------ flag off: Premium still works

describe('G10B fortune-pack flag OFF: Premium RTDN processed, fortune path still ignored', () => {
  it('Premium voided / subscription notices are reflected while the flag is off', async () => {
    const h = harness();
    const owner = keyOf('flag-off');
    await h.seed(owner, 'fo-life', LIFETIME);
    await h.seed(owner, 'fo-sub', MONTHLY);
    h.play.set('fo-life', product(1));
    h.play.set('fo-sub', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    const deps = notificationDeps(h, { enabled: false });
    expect((await handlePlayNotification(deps, OIDC, voidedNotice('fo-life', 2))).body.reason).toBe('premium_recorded');
    expect((await handlePlayNotification(deps, OIDC, subNotice('fo-sub', 13))).body.reason).toBe('premium_recorded');
    expect(await h.premium(owner)).toBe(false);
  });

  it('fortune notices still answer fortune_packs_disabled; ledger and fortune verifier untouched', async () => {
    const h = harness();
    const deps = notificationDeps(h, { enabled: false });
    const replies = [
      await handlePlayNotification(deps, OIDC, oneTimeNotice('f-tok', 2, FORTUNE)),
      await handlePlayNotification(deps, OIDC, oneTimeNotice('f-tok', 1, FORTUNE)),
      await handlePlayNotification(deps, OIDC, voidedNotice('f-tok', 2)), // not a Premium binding
      await handlePlayNotification(deps, OIDC, { message: { messageId: 'x' } }),
      await handlePlayNotification(deps, OIDC, rtdn({ testNotification: { version: '1.0' } })),
    ];
    for (const reply of replies) {
      expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'fortune_packs_disabled' } });
    }
    expect(deps.fortuneVerify).not.toHaveBeenCalled();
    expect(deps.inspect).not.toHaveBeenCalled();
  });

  it('flag ON: a voided one-time token that is not a Premium binding reaches the existing fortune revoke path', async () => {
    const h = harness();
    const deps = notificationDeps(h, { enabled: true });
    const reply = await handlePlayNotification(deps, OIDC, voidedNotice('fortune-only-tok', 2));
    expect(deps.inspect).toHaveBeenCalledWith('android\0fortune-only-tok');
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'unknown_product' } });
    expect(h.play.calls).toEqual([]);
  });

  it('without a reflect hook the Premium paths keep the pre-G10B replies', async () => {
    const h = harness();
    const deps = notificationDeps(h, { enabled: true, reflectPremium: undefined });
    expect(await handlePlayNotification(deps, OIDC, subNotice('t', 3))).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(await handlePlayNotification(deps, OIDC, voidedNotice('t', 1))).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
  });
});

// ------------------------------------------------ body never trusted

describe('G10B the notice body never decides the state', () => {
  it('EXPIRED notice while Play says ACTIVE → stays active (refreshed)', async () => {
    const h = harness();
    const owner = keyOf('body-user');
    await h.seed(owner, 'body-tok', MONTHLY);
    const expiry = Date.now() + 25 * DAY;
    h.play.set('body-tok', subscription('SUBSCRIPTION_STATE_ACTIVE', expiry));
    await handlePlayNotification(notificationDeps(h), OIDC, subNotice('body-tok', 13));
    const raw = [...h.store.docs.values()].find((d) => d.identityKey === owner)!;
    expect(raw).toMatchObject({ status: 'active', expiryAtMs: expiry });
    expect(await h.premium(owner)).toBe(true);
  });

  it('the plan carries only the token: no state field from the body is forwarded', () => {
    const plan = planPlayNotification(
      { packageName: PACKAGE, voidedPurchaseNotification: { purchaseToken: 'p', productType: 2, refundType: 1, status: 'refunded' } },
      PACKAGE,
      premiumProductIds(),
      new Set([FORTUNE]),
    );
    expect(plan).toEqual({ action: 'voided_one_time', purchaseToken: 'p', eventAtMs: 0 });
    expect(planPlayNotification(
      { packageName: PACKAGE, voidedPurchaseNotification: { purchaseToken: 'p', productType: 1 } },
      PACKAGE,
      premiumProductIds(),
      new Set([FORTUNE]),
    )).toEqual({ action: 'premium_reflect', purchaseToken: 'p', eventAtMs: 0 });
  });
});

// ----------------------------------------------------------------- logs

describe('G10B logs carry no token or identity', () => {
  it('RTDN route log: reason code only', async () => {
    const h = harness();
    const owner = keyOf('log-user-secret');
    const token = 'tok-LOGLEAK-9f8e7d6c5b4a';
    await h.seed(owner, token, LIFETIME);
    h.play.set(token, product(1));
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const app = Fastify({ logger: { level: 'info', stream } });
    const config = { ...testConfig(), paidReadingCreditsRequired: false } as AppConfig;
    await registerFortunePackNotificationRoutes(app, config, {
      authorizePlayPush: async (a) => a === OIDC,
      reflectPremium: (t) => h.reflect(t),
      sharedWindowStore: new MemorySharedWindowStore(),
    });
    await app.ready();
    const ok = await postJson(app, RTDN_URL, OIDC, voidedNotice(token, 2));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ status: 'reflected', reason: 'premium_recorded' });
    h.play.set(token, { kind: 'status', status: 503 });
    const retry = await postJson(app, RTDN_URL, OIDC, voidedNotice(token, 2));
    expect(retry.statusCode).toBe(503);
    await app.close();
    const all = lines.join('\n');
    expect(all).toContain('premium_recorded');
    expect(all).toContain('premium_retry_play_http_503');
    expect(all).not.toContain(token);
    expect(all).not.toContain('LOGLEAK');
    expect(all).not.toContain(owner);
    expect(await h.premium(owner)).toBe(false);
  });

  it('server wiring: the real Play push authorizer (no OIDC config) refuses → 401, no write', async () => {
    const repo = new InMemoryEntitlementRepository();
    const owner = keyOf('server-user');
    await repo.claim(purchaseBindingKey('android', 'srv-tok'), owner, {
      platform: 'android',
      productId: LIFETIME,
      entitlement: { status: 'active', expiryAtMs: null, verifiedAtMs: Date.now(), kind: 'lifetime' },
    });
    const google: StoreVerifier = { configured: true, verify: vi.fn(async () => billingResult('inactive', 'product_canceled')) };
    const app = await testApp(testConfig(), undefined, { billing: { google }, entitlementRepository: repo });
    const response = await postJson(app, RTDN_URL, 'Bearer forged', voidedNotice('srv-tok', 2));
    expect(response.statusCode).toBe(401);
    expect(google.verify).not.toHaveBeenCalled();
    expect(await repo.peekBinding(purchaseBindingKey('android', 'srv-tok'))).toMatchObject({ status: 'active' });
    await app.close();
  });
});

// ------------------------------------- repository contract (monotonic)

describe('G10B recordStatus / claim monotonic contract', () => {
  const meta = (status: EntitlementStatusMeta['status'], verifiedAtMs: number): EntitlementStatusMeta => ({
    status, expiryAtMs: null, verifiedAtMs, kind: 'lifetime',
  });

  for (const [name, make] of [
    ['Firestore', () => new FirestoreEntitlementRepository(new MemoryDocumentStore())],
    ['InMemory', () => new InMemoryEntitlementRepository()],
  ] as const) {
    it(`${name}: older read → stale (kept); equal → recorded; newer → recorded`, async () => {
      const repo: EntitlementBindingRepository = make();
      const key = purchaseBindingKey('android', `mono-${name}`);
      await repo.claim(key, 'u', { platform: 'android', productId: LIFETIME, entitlement: meta('active', 1_000) });
      expect(await repo.recordStatus(key, 'u', meta('inactive', 999))).toBe('stale');
      expect(await repo.peekBinding!(key)).toMatchObject({ status: 'active', verifiedAtMs: 1_000 });
      expect(await repo.recordStatus(key, 'u', meta('inactive', 1_000))).toBe('recorded');
      expect(await repo.recordStatus(key, 'u', meta('active', 2_000))).toBe('recorded');
      expect(await repo.peekBinding!(key)).toMatchObject({ status: 'active', verifiedAtMs: 2_000 });
      // claim (already_owned) with an older snapshot keeps the newer one.
      expect(await repo.claim(key, 'u', { platform: 'android', productId: LIFETIME, entitlement: meta('active', 1_500) })).toBe('already_owned');
      expect(await repo.recordStatus(key, 'u', meta('inactive', 3_000))).toBe('recorded');
      expect(await repo.claim(key, 'u', { platform: 'android', productId: LIFETIME, entitlement: meta('active', 2_500) })).toBe('already_owned');
      expect(await repo.peekBinding!(key)).toMatchObject({ status: 'inactive', verifiedAtMs: 3_000 });
      // Other owner: never.
      expect(await repo.recordStatus(key, 'other', meta('active', 9_000))).toBe('not_owned');
    });
  }

  it('legacy binding without verifiedAtMs accepts the first snapshot', async () => {
    const store = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(store);
    const key = purchaseBindingKey('android', 'legacy');
    await repo.claim(key, 'u', { platform: 'android', productId: MONTHLY });
    expect(await repo.recordStatus(key, 'u', meta('expired', 5))).toBe('recorded');
  });
});

// ------------------- P2-2: snapshot time = request start (real clock, no now())

describe('G10B P2-2 snapshot time is taken before the store request', () => {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  it('verify route: a slow active read that started before a newer RTDN revoke cannot overwrite it; a later recovery still re-activates', async () => {
    const h = harness();
    const owner = keyOf('p22-verify');
    await h.seed(owner, 'p22-v-tok', MONTHLY);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const google: StoreVerifier = {
      configured: true,
      verify: async () => {
        entered();
        await gate; // answers only after the refund was processed
        return billingResult('active', 'subscription_active', Date.now() + 30 * DAY);
      },
    };
    const app = await verifyRouteApp(h.repo, google);
    const pending = postJson(app, '/v1/billing/verify', verifyBearer('p22-verify'), { platform: 'android', productId: MONTHLY, purchaseToken: 'p22-v-tok' });
    await inside;
    await sleep(10);
    h.play.set('p22-v-tok', subscription('SUBSCRIPTION_STATE_EXPIRED', Date.now() - 1));
    expect(await h.reflect('p22-v-tok')).toEqual({ result: 'recorded', status: 'expired' });
    await sleep(10);
    release();
    expect((await pending).json()).toMatchObject({ status: 'active' }); // wire unchanged
    expect(await h.bindingDoc('android', 'p22-v-tok')).toMatchObject({ identityKey: owner, status: 'expired' });
    expect(await h.premium(owner)).toBe(false);
    // Legitimate re-activation (RECOVERED / RESTARTED) started later still writes.
    await sleep(5);
    h.play.set('p22-v-tok', subscription('SUBSCRIPTION_STATE_ACTIVE', Date.now() + 30 * DAY));
    expect(await h.reflect('p22-v-tok')).toEqual({ result: 'recorded', status: 'active' });
    expect(await h.premium(owner)).toBe(true);
    await app.close();
  });

  it('reflect vs reflect: the slow read started first finishes last → stale (no injected clock)', async () => {
    const h = harness();
    const owner = keyOf('p22-reflect');
    await h.seed(owner, 'p22-r-tok', LIFETIME);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    const slow = reflectPremiumStatus({
      purchaseToken: 'p22-r-tok',
      repository: h.repo,
      verify: async () => { entered(); await gate; return billingResult('active', 'product_purchased'); },
    });
    await inside;
    await sleep(10);
    const fresh = await reflectPremiumStatus({
      purchaseToken: 'p22-r-tok',
      repository: h.repo,
      verify: async () => billingResult('inactive', 'product_canceled'),
    });
    await sleep(10);
    release();
    expect(fresh).toEqual({ result: 'recorded', status: 'inactive' });
    expect(await slow).toEqual({ result: 'stale' });
    expect(await h.bindingDoc('android', 'p22-r-tok')).toMatchObject({ status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
  });
});

describe('G10B P1-1(c) warn log for a voided purchase still active at Play', () => {
  it('route: 200 premium_voided_still_active + one warn line with the reason code and a count, no token or identity', async () => {
    const h = harness();
    const owner = keyOf('voided-log-user');
    const token = 'tok-VOIDLEAK-1a2b3c4d5e';
    await h.seed(owner, token, LIFETIME);
    h.play.set(token, product(0));
    const lines: string[] = [];
    const stream = new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } });
    const app = Fastify({ logger: { level: 'info', stream } });
    const config = { ...testConfig(), paidReadingCreditsRequired: false } as AppConfig;
    await registerFortunePackNotificationRoutes(app, config, {
      authorizePlayPush: async (a) => a === OIDC,
      reflectPremium: (t) => h.reflect(t),
      sharedWindowStore: new MemorySharedWindowStore(),
    });
    await app.ready();
    const response = await postJson(app, RTDN_URL, OIDC, voidedNotice(token, 2));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'reflected', reason: 'premium_voided_still_active' });
    await app.close();
    const warns = lines.map((l) => JSON.parse(l) as Record<string, unknown>).filter((l) => l.level === 40);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toMatchObject({ msg: 'play_rtdn_premium_voided_still_active', errorCode: 'premium_voided_still_active', ackAttention: 1 });
    const all = lines.join('\n');
    expect(all).not.toContain(token);
    expect(all).not.toContain('VOIDLEAK');
    expect(all).not.toContain(owner);
    expect(await h.premium(owner)).toBe(true);
  });
});
