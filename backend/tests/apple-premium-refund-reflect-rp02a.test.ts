/**
 * RP-02a — iOS Premium refund / revoke reflection (App Store Server
 * Notifications V2).
 *
 * Isolation: the real FirestoreEntitlementRepository runs on the in-memory
 * transactional MemoryDocumentStore (plus a local `where == / limit` query
 * shim), the real Apple verifier runs only through its test seams
 * (`getSubscriptionStatuses`, `verifyJws`) with dummy config strings, and the
 * notice signature check is a local fake (`test-signed:` prefix). The real
 * App Store JWS chain (`createAppleNotificationVerifier`) is NOT exercised
 * here. No network, no credentials, no Firestore, no production. Not device
 * or production evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import { Status } from '@apple/app-store-server-library';
import { describe, expect, it, vi } from 'vitest';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import {
  APPLE_BINDING_LOOKUP_LIMIT,
  FailClosedEntitlementRepository,
  FirestoreEntitlementRepository,
  purchaseBindingKey,
  type EntitlementBindingRepository,
  type EntitlementStatusMeta,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { createAppleStoreVerifier, type AppleSubscriptionSnapshot } from '../src/billing/apple-store.js';
import * as reflectModule from '../src/billing/premium-status-reflect.js';
import type { PremiumReflectOutcome } from '../src/billing/premium-status-reflect.js';
import type { VerifiedAppleNotice } from '../src/billing/apple-notification.js';
import {
  handleAppleNotification,
  handlePlayNotification,
  planAppleNotification,
  planPlayNotification,
  premiumProductIds,
  type FortuneNotificationDeps,
} from '../src/billing/fortune-pack-notifications.js';
import type { FortunePackVerifier } from '../src/billing/fortune-pack-store.js';
import type { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreSoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { billingResult, type StoreVerifier } from '../src/billing/types.js';
import { signHs256, testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';
const YEARLY = 'app.oracly.premium.yearly';
const LIFETIME = 'app.oracly.premium.lifetime';
const FORTUNE = 'app.oracly.fortune.pack5';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;

type ReflectApple = (
  originalTransactionId: string,
  productId: string,
) => Promise<PremiumReflectOutcome>;

// ---------------------------------------------------------------- fakes

/** MemoryDocumentStore + the `where == / limit / get` slice a real Firestore has. */
function queryable(
  store: MemoryDocumentStore,
  failQuery = false,
  seen: Array<{ field: string; limit: number; returned: number }> = [],
): FirestoreLike {
  return {
    runTransaction: (fn) => store.runTransaction(fn),
    collection: (name: string) => ({
      ...store.collection(name),
      where: (field: string, _op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => {
            if (failQuery) throw new Error('unavailable');
            const docs = [...store.docs.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
              .slice(0, n)
              .map(([path, data]) => ({ id: path.slice(name.length + 1), data: () => ({ ...data }) }));
            seen.push({ field, limit: n, returned: docs.length });
            return { docs };
          },
        }),
      }),
    }),
  } as unknown as FirestoreLike;
}

/** Real guard query over the in-memory store (where == + limit). */
function guardFirestore(store: MemoryDocumentStore): Firestore {
  return queryable(store) as unknown as Firestore;
}

type AppleAnswer = AppleSubscriptionSnapshot | Error | (() => Promise<AppleSubscriptionSnapshot>);

/** Real apple-store verifier; only the seams answer (no App Store API call). */
function fakeApple() {
  const answers = new Map<string, AppleAnswer>();
  const calls: string[] = [];
  let jwsPayload: Record<string, unknown> | null = null;
  const verifier = createAppleStoreVerifier({
    bundleId: BUNDLE,
    appAppleId: 1,
    issuerId: 'issuer',
    keyId: 'key',
    privateKey: 'pem',
    rootCertificates: [Buffer.from('cert')],
    preferEnvironment: 'Production',
    verifyJws: async () => {
      if (!jwsPayload) throw new Error('VERIFICATION_FAILURE');
      return jwsPayload as never;
    },
    getSubscriptionStatuses: async (originalTransactionId) => {
      calls.push(originalTransactionId);
      const answer = answers.get(originalTransactionId);
      if (!answer) throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
      if (answer instanceof Error) throw answer;
      if (typeof answer === 'function') return answer();
      return answer;
    },
  });
  return {
    verifier,
    calls,
    set(originalTransactionId: string, answer: AppleAnswer) {
      answers.set(originalTransactionId, answer);
    },
    setJws(payload: Record<string, unknown>) {
      jwsPayload = payload;
    },
  };
}

const revoked = (productId = MONTHLY): AppleSubscriptionSnapshot => ({
  statuses: [{ status: Status.REVOKED, productId, revocationDate: Date.now() - 1_000, purchaseDate: Date.now() - 10 * DAY }],
});
const active = (productId = MONTHLY, expiresDate = Date.now() + 20 * DAY): AppleSubscriptionSnapshot => ({
  statuses: [{ status: Status.ACTIVE, productId, expiresDate, purchaseDate: Date.now() - 10 * DAY }],
});

function harness(options: { failQuery?: boolean } = {}) {
  const store = new MemoryDocumentStore();
  const queries: Array<{ field: string; limit: number; returned: number }> = [];
  const repo = new FirestoreEntitlementRepository(queryable(store, options.failQuery, queries));
  const apple = fakeApple();
  const reflectApple = (originalTransactionId: string, productId: string, now?: () => number) =>
    reflectModule.reflectApplePremiumNotice({
      originalTransactionId,
      productId,
      repository: repo,
      read: (original, product) => apple.verifier.readAppleSubscription!(original, product),
      now,
    });
  const premium = (identity: string) =>
    new FirestoreSoulmateEntitlementGuard(guardFirestore(store)).isPremiumActive(identity);
  const bindingDoc = (platform: 'android' | 'ios', token: string) =>
    repo.peekBinding(purchaseBindingKey(platform, token));
  const docs = () => JSON.stringify([...store.docs.entries()]);
  async function seed(
    identity: string,
    token: string,
    productId: string,
    appleOriginalTransactionId: string | null,
    platform: 'android' | 'ios' = 'ios',
    entitlement: Partial<EntitlementStatusMeta> = {},
  ) {
    const kind = productId === LIFETIME ? 'lifetime' : 'subscription';
    const outcome = await repo.claim(purchaseBindingKey(platform, token), identity, {
      platform,
      productId,
      ...(appleOriginalTransactionId ? { appleOriginalTransactionId } : {}),
      entitlement: {
        status: 'active',
        expiryAtMs: kind === 'lifetime' ? null : Date.now() + 20 * DAY,
        verifiedAtMs: Date.now() - 60_000,
        kind,
        ...entitlement,
      },
    } as never);
    expect(outcome).toBe('claimed');
  }
  return { store, repo, apple, reflectApple, premium, bindingDoc, docs, seed, queries };
}

function notice(
  notificationType: string,
  productId: string,
  originalTransactionId: string | null,
  extra: Partial<VerifiedAppleNotice> = {},
): VerifiedAppleNotice {
  return {
    notificationUUID: `uuid-${Math.random()}`,
    notificationType,
    bundleId: BUNDLE,
    environment: 'Production',
    productId,
    transactionId: `tx-${originalTransactionId ?? 'none'}`,
    originalTransactionId,
    revocationDate: notificationType === 'REFUND' || notificationType === 'REVOKE' ? Date.now() : null,
    appAccountToken: null,
    signedDate: Date.now(),
    ...extra,
  } as VerifiedAppleNotice;
}

/** Stand-in for the JWS chain: only `test-signed:` payloads verify. */
const signed = (n: VerifiedAppleNotice) => ({ signedPayload: `test-signed:${JSON.stringify(n)}` });
async function fakeVerify(payload: string) {
  if (!payload.startsWith('test-signed:')) return { ok: false as const, reason: 'signature_invalid' as const };
  return { ok: true as const, notice: JSON.parse(payload.slice('test-signed:'.length)) as VerifiedAppleNotice };
}

function ledgerSpy() {
  return {
    inspectPurchase: vi.fn(async () => null),
    readNotice: vi.fn(async () => null),
    savePendingNotice: vi.fn(async () => undefined),
    markNoticeApplied: vi.fn(async () => undefined),
    applyStoreRevocation: vi.fn(async () => ({ disposition: 'applied', revoked: 1, retained: 0 })),
    restoreRevokedFromPurchase: vi.fn(async () => ({ disposition: 'applied', restored: 1 })),
  };
}

function appleDeps(
  h: ReturnType<typeof harness> | null,
  overrides: Partial<FortuneNotificationDeps> & { reflectApplePremium?: ReflectApple | undefined } = {},
) {
  const ledger = ledgerSpy();
  const fortuneVerify = vi.fn(async () => ({ kind: 'unavailable', reason: 'not_expected' }));
  const reflectPlay = vi.fn(async () => ({ result: 'unowned' as const }));
  const deps = {
    enabled: false,
    ledger: ledger as unknown as FirestoreReadingCreditLedger,
    verifier: { verify: fortuneVerify } as unknown as FortunePackVerifier,
    playPackageName: BUNDLE,
    appleBundleId: BUNDLE,
    appleEnvironment: 'Production' as const,
    premiumProductIds: premiumProductIds(),
    fortuneProductIds: new Set([FORTUNE]),
    authorizePlayPush: async (authorization: string | undefined) => authorization === 'Bearer oidc-ok',
    verifyAppleNotification: fakeVerify,
    reflectPremium: reflectPlay,
    reflectApplePremium: h ? ((o: string, p: string) => h.reflectApple(o, p)) as ReflectApple : undefined,
    ...overrides,
  } as FortuneNotificationDeps;
  return { deps, ledger, fortuneVerify, reflectPlay };
}

function expectLedgerUntouched(ledger: ReturnType<typeof ledgerSpy>, fortuneVerify: ReturnType<typeof vi.fn>) {
  for (const fn of Object.values(ledger)) expect(fn).not.toHaveBeenCalled();
  expect(fortuneVerify).not.toHaveBeenCalled();
}

// ------------------------------------------------------------ the defect

describe('RP-02a plan: Premium REFUND / REVOKE are no longer ignored', () => {
  const plan = (type: string, productId: string) =>
    planAppleNotification(notice(type, productId, 'o-1'), premiumProductIds(), new Set([FORTUNE]));

  it('REFUND / REVOKE of a Premium product → premium_reflect (revoke)', () => {
    expect(plan('REFUND', MONTHLY)).toEqual({ action: 'premium_reflect', intent: 'revoke' });
    expect(plan('REVOKE', YEARLY)).toEqual({ action: 'premium_reflect', intent: 'revoke' });
  });

  it('REFUND_REVERSED of a Premium product → premium_reflect (restore)', () => {
    expect(plan('REFUND_REVERSED', MONTHLY)).toEqual({ action: 'premium_reflect', intent: 'restore' });
  });

  it('other Premium types stay ignored; fortune plans unchanged', () => {
    for (const type of ['DID_RENEW', 'SUBSCRIBED', 'CONSUMPTION_REQUEST', 'REFUND_DECLINED', 'ONE_TIME_CHARGE']) {
      expect(plan(type, MONTHLY)).toEqual({ action: 'ignore', reason: 'premium' });
    }
    expect(plan('REFUND', FORTUNE)).toEqual({ action: 'recheck', intent: 'revoke', productId: FORTUNE });
    expect(plan('REFUND_REVERSED', FORTUNE)).toEqual({ action: 'recheck', intent: 'restore', productId: FORTUNE });
    expect(plan('REFUND', 'unknown.product')).toEqual({ action: 'local', intent: 'revoke' });
  });
});

describe('RP-02a refund / revoke → the bound Premium access is removed', () => {
  for (const type of ['REFUND', 'REVOKE'] as const) {
    for (const enabled of [false, true]) {
      it(`${type} (fortune flag ${enabled ? 'on' : 'off'}), Apple REVOKED → binding inactive, gate denies`, async () => {
        const h = harness();
        const owner = keyOf(`refund-${type}-${enabled}`);
        await h.seed(owner, 'jws-1', MONTHLY, 'orig-1');
        expect(await h.premium(owner)).toBe(true);
        h.apple.set('orig-1', revoked());
        const { deps, ledger, fortuneVerify } = appleDeps(h, { enabled });
        const reply = await handleAppleNotification(deps, signed(notice(type, MONTHLY, 'orig-1')));
        expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
        expect(await h.bindingDoc('ios', 'jws-1')).toMatchObject({ identityKey: owner, status: 'inactive', kind: 'subscription' });
        expect(await h.premium(owner)).toBe(false);
        expect(h.apple.calls).toEqual(['orig-1']);
        expectLedgerUntouched(ledger, fortuneVerify);
      });
    }
  }

  it('every iOS binding of the same original transaction is refreshed (re-verified with another JWS)', async () => {
    const h = harness();
    const owner = keyOf('two-jws');
    await h.seed(owner, 'jws-a', YEARLY, 'orig-2');
    await h.seed(owner, 'jws-b', YEARLY, 'orig-2');
    h.apple.set('orig-2', revoked(YEARLY));
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', YEARLY, 'orig-2')));
    expect(reply.http).toBe(200);
    expect(await h.bindingDoc('ios', 'jws-a')).toMatchObject({ status: 'inactive' });
    expect(await h.bindingDoc('ios', 'jws-b')).toMatchObject({ status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
  });
});

describe('RP-02a idempotency, ordering and concurrency', () => {
  it('the same notice delivered twice → same end state, no error', async () => {
    const h = harness();
    const owner = keyOf('dup');
    await h.seed(owner, 'jws-dup', MONTHLY, 'orig-dup');
    h.apple.set('orig-dup', revoked());
    const { deps } = appleDeps(h);
    const n = notice('REFUND', MONTHLY, 'orig-dup');
    const first = await handleAppleNotification(deps, signed(n));
    const second = await handleAppleNotification(deps, signed(n));
    expect(first).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(second.http).toBe(200);
    expect(await h.bindingDoc('ios', 'jws-dup')).toMatchObject({ status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('REFUND then REFUND_REVERSED → access removed, then restored from the fresh Apple read', async () => {
    const h = harness();
    const owner = keyOf('reversed');
    await h.seed(owner, 'jws-rev', MONTHLY, 'orig-rev');
    const { deps } = appleDeps(h);
    h.apple.set('orig-rev', revoked());
    await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-rev')));
    expect(await h.premium(owner)).toBe(false);
    h.apple.set('orig-rev', active());
    const reply = await handleAppleNotification(deps, signed(notice('REFUND_REVERSED', MONTHLY, 'orig-rev')));
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(await h.bindingDoc('ios', 'jws-rev')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
  });

  it('a delayed REFUND arriving after the reversal: Apple says active → access kept, flagged', async () => {
    const h = harness();
    const owner = keyOf('late-refund');
    await h.seed(owner, 'jws-late', MONTHLY, 'orig-late');
    h.apple.set('orig-late', active());
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(
      deps,
      signed(notice('REFUND', MONTHLY, 'orig-late', { signedDate: Date.now() - 5 * DAY })),
    );
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_voided_still_active' } });
    expect(await h.premium(owner)).toBe(true);
  });

  it('two concurrent notices: an older Apple read finishing last never overwrites the newer one', async () => {
    const h = harness();
    const owner = keyOf('race');
    await h.seed(owner, 'jws-race', MONTHLY, 'orig-race');
    let releaseOld!: () => void;
    const gate = new Promise<void>((resolve) => { releaseOld = resolve; });
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => { entered = resolve; });
    let call = 0;
    h.apple.set('orig-race', async () => {
      call += 1;
      if (call === 1) {
        entered();
        await gate;
        return active();
      }
      return revoked();
    });
    let stamp = Date.now();
    const now = () => (stamp += 1_000);
    const { deps } = appleDeps(h, { reflectApplePremium: (o, p) => h.reflectApple(o, p, now) });
    const older = handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-race')));
    await inside;
    const newer = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-race')));
    releaseOld();
    expect(newer).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(await older).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_stale' } });
    expect(await h.bindingDoc('ios', 'jws-race')).toMatchObject({ status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('two identical concurrent notices both succeed and converge', async () => {
    const h = harness();
    const owner = keyOf('race-same');
    await h.seed(owner, 'jws-same', MONTHLY, 'orig-same');
    h.apple.set('orig-same', revoked());
    const { deps } = appleDeps(h);
    const n = notice('REVOKE', MONTHLY, 'orig-same');
    const replies = await Promise.all([handleAppleNotification(deps, signed(n)), handleAppleNotification(deps, signed(n))]);
    for (const reply of replies) expect(reply.http).toBe(200);
    expect(await h.premium(owner)).toBe(false);
  });
});

describe('RP-02a other Premium access is preserved', () => {
  it('refund of one subscription keeps a second, separately bought one', async () => {
    const h = harness();
    const owner = keyOf('two-subs');
    await h.seed(owner, 'jws-m', MONTHLY, 'orig-m');
    await h.seed(owner, 'jws-y', YEARLY, 'orig-y');
    h.apple.set('orig-m', revoked());
    h.apple.set('orig-y', active(YEARLY));
    const { deps } = appleDeps(h);
    await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-m')));
    expect(await h.bindingDoc('ios', 'jws-m')).toMatchObject({ status: 'inactive' });
    expect(await h.bindingDoc('ios', 'jws-y')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
    expect(h.apple.calls).toEqual(['orig-m']);
  });

  it('an Android Premium binding of the same user is never touched', async () => {
    const h = harness();
    const owner = keyOf('cross-platform');
    await h.seed(owner, 'jws-x', MONTHLY, 'orig-x');
    await h.seed(owner, 'play-token-x', LIFETIME, null, 'android');
    h.apple.set('orig-x', revoked());
    const { deps, reflectPlay } = appleDeps(h);
    await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-x')));
    expect(await h.bindingDoc('ios', 'jws-x')).toMatchObject({ status: 'inactive' });
    expect(await h.bindingDoc('android', 'play-token-x')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
    expect(reflectPlay).not.toHaveBeenCalled();
  });

  it('refund of an older renewal while the current period is active (Apple ACTIVE) → kept', async () => {
    const h = harness();
    const owner = keyOf('older-renewal');
    await h.seed(owner, 'jws-or', MONTHLY, 'orig-or');
    h.apple.set('orig-or', active());
    const { deps } = appleDeps(h);
    await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-or')));
    expect(await h.bindingDoc('ios', 'jws-or')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
  });
});

describe('RP-02a wrong user / product / transaction → nothing written (fail closed)', () => {
  it('unknown original transaction → ignored premium, no Apple read, no write', async () => {
    const h = harness();
    const owner = keyOf('other-user');
    await h.seed(owner, 'jws-o', MONTHLY, 'orig-owned');
    const before = h.docs();
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-unknown')));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(h.apple.calls).toEqual([]);
    expect(h.docs()).toBe(before);
    expect(await h.premium(owner)).toBe(true);
  });

  it('another user\'s binding under a different original transaction is untouched', async () => {
    const h = harness();
    const victim = keyOf('victim');
    const refunder = keyOf('refunder');
    await h.seed(victim, 'jws-v', MONTHLY, 'orig-v');
    await h.seed(refunder, 'jws-r', MONTHLY, 'orig-r');
    h.apple.set('orig-r', revoked());
    h.apple.set('orig-v', revoked());
    const { deps } = appleDeps(h);
    await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-r')));
    expect(await h.premium(refunder)).toBe(false);
    expect(await h.premium(victim)).toBe(true);
    expect(h.apple.calls).toEqual(['orig-r']);
  });

  it('product mismatch (notice yearly, binding monthly) → not touched', async () => {
    const h = harness();
    const owner = keyOf('product-mismatch');
    await h.seed(owner, 'jws-pm', MONTHLY, 'orig-pm');
    h.apple.set('orig-pm', revoked(YEARLY));
    const before = h.docs();
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', YEARLY, 'orig-pm')));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(h.docs()).toBe(before);
    expect(h.apple.calls).toEqual([]);
  });

  it('lifetime (not sold on iOS) → ignored, no Apple read', async () => {
    const h = harness();
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', LIFETIME, 'orig-life')));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(h.apple.calls).toEqual([]);
  });

  it('missing original transaction id → ignored, no write', async () => {
    const h = harness();
    const owner = keyOf('no-orig');
    await h.seed(owner, 'jws-no', MONTHLY, 'orig-no');
    const before = h.docs();
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, null)));
    expect(reply.http).toBe(200);
    expect(reply.body.status).toBe('ignored');
    expect(h.docs()).toBe(before);
  });

  for (const [name, extra, reason] of [
    ['bundle', { bundleId: 'com.other.app' }, 'bundle_mismatch'],
    ['environment', { environment: 'Sandbox' }, 'environment_mismatch'],
  ] as const) {
    it(`${name} mismatch → ${reason}, no Apple read, no write`, async () => {
      const h = harness();
      const owner = keyOf(`mismatch-${name}`);
      await h.seed(owner, 'jws-mm', MONTHLY, 'orig-mm');
      h.apple.set('orig-mm', revoked());
      const before = h.docs();
      const { deps } = appleDeps(h);
      const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-mm', extra)));
      expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason } });
      expect(h.apple.calls).toEqual([]);
      expect(h.docs()).toBe(before);
    });
  }
});

describe('RP-02a unverified notices are refused', () => {
  it('bad signature / missing payload → 401, nothing read or written', async () => {
    const h = harness();
    const owner = keyOf('unsigned');
    await h.seed(owner, 'jws-u', MONTHLY, 'orig-u');
    h.apple.set('orig-u', revoked());
    const before = h.docs();
    const { deps, ledger, fortuneVerify } = appleDeps(h);
    const forged = { signedPayload: `forged:${JSON.stringify(notice('REFUND', MONTHLY, 'orig-u'))}` };
    expect(await handleAppleNotification(deps, forged)).toEqual({ http: 401, body: { status: 'rejected', reason: 'signature_invalid' } });
    expect(await handleAppleNotification(deps, {})).toEqual({ http: 401, body: { status: 'rejected', reason: 'invalid_notification' } });
    const throwing = appleDeps(h, { verifyAppleNotification: async () => { throw new Error('x'); } });
    expect((await handleAppleNotification(throwing.deps, signed(notice('REFUND', MONTHLY, 'orig-u')))).http).toBe(401);
    expect(h.apple.calls).toEqual([]);
    expect(h.docs()).toBe(before);
    expect(await h.premium(owner)).toBe(true);
    expectLedgerUntouched(ledger, fortuneVerify);
  });
});

describe('RP-02a failures are retried safely (503, existing access kept)', () => {
  it('Apple read transient failure → 503, binding unchanged; redelivery then applies', async () => {
    const h = harness();
    const owner = keyOf('transient');
    await h.seed(owner, 'jws-t', MONTHLY, 'orig-t');
    h.apple.set('orig-t', new Error('socket hang up'));
    const { deps } = appleDeps(h);
    const n = notice('REFUND', MONTHLY, 'orig-t');
    const first = await handleAppleNotification(deps, signed(n));
    expect(first).toEqual({ http: 503, body: { status: 'pending', reason: 'premium_retry_provider_unavailable' } });
    expect(await h.bindingDoc('ios', 'jws-t')).toMatchObject({ status: 'active' });
    expect(await h.premium(owner)).toBe(true);
    h.apple.set('orig-t', revoked());
    const second = await handleAppleNotification(deps, signed(n));
    expect(second).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(await h.premium(owner)).toBe(false);
  });

  it('binding lookup failure → 503 (never a silent success)', async () => {
    const h = harness({ failQuery: true });
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-q')));
    expect(reply.http).toBe(503);
    expect(reply.body.status).toBe('pending');
  });

  it('fail-closed repository (storage unconfigured) → 503', async () => {
    const h = harness();
    const repo = new FailClosedEntitlementRepository();
    const reflect: ReflectApple = (o, p) => reflectModule.reflectApplePremiumNotice({
      originalTransactionId: o,
      productId: p,
      repository: repo,
      read: (original, product) => h.apple.verifier.readAppleSubscription!(original, product),
    });
    const { deps } = appleDeps(h, { reflectApplePremium: reflect });
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-fc')));
    expect(reply.http).toBe(503);
  });

  it('a throwing hook → 503 retry', async () => {
    const { deps } = appleDeps(null, { reflectApplePremium: async () => { throw new Error('boom'); } });
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-th')));
    expect(reply.http).toBe(503);
  });
});

describe('RP-02a binding lookup bound: no silent partial revoke', () => {
  async function seedMany(h: ReturnType<typeof harness>, owner: string, count: number, original: string) {
    for (let i = 0; i < count; i += 1) await h.seed(owner, `jws-many-${original}-${i}`, MONTHLY, original);
  }

  it(`more than ${APPLE_BINDING_LOOKUP_LIMIT} bindings → 503 retry, no Apple read, nothing written`, async () => {
    const h = harness();
    const owner = keyOf('overflow');
    await seedMany(h, owner, APPLE_BINDING_LOOKUP_LIMIT + 1, 'orig-over');
    h.apple.set('orig-over', revoked());
    const before = h.docs();
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-over')));
    expect(reply).toEqual({ http: 503, body: { status: 'pending', reason: 'premium_retry_binding_overflow' } });
    expect(h.apple.calls).toEqual([]);
    expect(h.docs()).toBe(before);
    expect(await h.premium(owner)).toBe(true);
    // The lookup really sees the 11th binding: limit asked = 11, rows returned = 11.
    expect(h.queries).toEqual([
      { field: 'appleOriginalTransactionId', limit: APPLE_BINDING_LOOKUP_LIMIT + 1, returned: APPLE_BINDING_LOOKUP_LIMIT + 1 },
    ]);
    // Redelivery keeps failing closed; nothing is ever partially written.
    const again = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-over')));
    expect(again.http).toBe(503);
    expect(h.docs()).toBe(before);
  });

  it('far more bindings (25) → still 503 and still nothing written', async () => {
    const h = harness();
    const owner = keyOf('overflow-25');
    await seedMany(h, owner, 25, 'orig-25');
    h.apple.set('orig-25', revoked());
    const before = h.docs();
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REVOKE', MONTHLY, 'orig-25')));
    expect(reply.http).toBe(503);
    expect(h.apple.calls).toEqual([]);
    expect(h.docs()).toBe(before);
    expect(h.queries[0]).toEqual({ field: 'appleOriginalTransactionId', limit: 11, returned: 11 });
  });

  it(`exactly ${APPLE_BINDING_LOOKUP_LIMIT} bindings → all written, 200`, async () => {
    const h = harness();
    const owner = keyOf('at-limit');
    await seedMany(h, owner, APPLE_BINDING_LOOKUP_LIMIT, 'orig-limit');
    h.apple.set('orig-limit', revoked());
    const { deps } = appleDeps(h);
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-limit')));
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(h.queries).toEqual([
      { field: 'appleOriginalTransactionId', limit: APPLE_BINDING_LOOKUP_LIMIT + 1, returned: APPLE_BINDING_LOOKUP_LIMIT },
    ]);
    expect(h.apple.calls).toEqual(['orig-limit']);
    for (let i = 0; i < APPLE_BINDING_LOOKUP_LIMIT; i += 1) {
      expect(await h.bindingDoc('ios', `jws-many-orig-limit-${i}`)).toMatchObject({ status: 'inactive' });
    }
    expect(await h.premium(owner)).toBe(false);
  });
});

describe('RP-02a fortune packs, credits and Android are unchanged', () => {
  it('fortune REFUND (flag on) still goes to the ledger recheck path; Premium hook not called', async () => {
    const reflectApplePremium = vi.fn(async () => ({ result: 'unowned' as const }));
    const { deps, ledger, fortuneVerify } = appleDeps(null, { enabled: true, reflectApplePremium });
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', FORTUNE, 'orig-f', { transactionId: 'tx-f' })));
    expect(reply).toEqual({ http: 503, body: { status: 'pending', reason: 'not_expected' } });
    expect(fortuneVerify).toHaveBeenCalledTimes(1);
    expect(ledger.savePendingNotice).toHaveBeenCalledWith(expect.objectContaining({
      storeKey: 'ios\0tx-f', platform: 'ios', productId: FORTUNE, intent: 'revoke',
    }));
    expect(reflectApplePremium).not.toHaveBeenCalled();
  });

  it('fortune REFUND (flag off) → fortune_packs_disabled, ledger untouched', async () => {
    const reflectApplePremium = vi.fn(async () => ({ result: 'unowned' as const }));
    const { deps, ledger, fortuneVerify } = appleDeps(null, { enabled: false, reflectApplePremium });
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', FORTUNE, 'orig-f')));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'fortune_packs_disabled' } });
    expectLedgerUntouched(ledger, fortuneVerify);
    expect(reflectApplePremium).not.toHaveBeenCalled();
  });

  it('unknown product REFUND (flag on) still uses the local ledger lookup', async () => {
    const { deps, ledger } = appleDeps(null, { enabled: true });
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', 'unknown.product', 'orig-u', { transactionId: 'tx-u' })));
    expect(reply).toEqual({ http: 200, body: { status: 'ignored', reason: 'unknown_product' } });
    expect(ledger.inspectPurchase).toHaveBeenCalledWith('ios\0tx-u');
  });

  it('non-refund Premium notices and a missing hook keep the previous replies', async () => {
    const reflectApplePremium = vi.fn(async () => ({ result: 'unowned' as const }));
    const on = appleDeps(null, { enabled: true, reflectApplePremium });
    expect(await handleAppleNotification(on.deps, signed(notice('DID_RENEW', MONTHLY, 'o')))).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    const off = appleDeps(null, { enabled: false, reflectApplePremium });
    expect(await handleAppleNotification(off.deps, signed(notice('DID_RENEW', MONTHLY, 'o')))).toEqual({ http: 200, body: { status: 'ignored', reason: 'fortune_packs_disabled' } });
    expect(reflectApplePremium).not.toHaveBeenCalled();
    const noHookOn = appleDeps(null, { enabled: true });
    expect(await handleAppleNotification(noHookOn.deps, signed(notice('REFUND', MONTHLY, 'o')))).toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    const noHookOff = appleDeps(null, { enabled: false });
    expect(await handleAppleNotification(noHookOff.deps, signed(notice('REFUND', MONTHLY, 'o')))).toEqual({ http: 200, body: { status: 'ignored', reason: 'fortune_packs_disabled' } });
  });

  it('Android: voided subscription still plans premium_reflect and uses the Play hook only', async () => {
    expect(planPlayNotification(
      { packageName: BUNDLE, voidedPurchaseNotification: { purchaseToken: 'p', productType: 1 } },
      BUNDLE,
      premiumProductIds(),
      new Set([FORTUNE]),
    )).toEqual({ action: 'premium_reflect', purchaseToken: 'p', eventAtMs: 0 });
    const reflectApplePremium = vi.fn(async () => ({ result: 'unowned' as const }));
    const reflectPremium = vi.fn(async () => ({ result: 'recorded' as const, status: 'inactive' as const }));
    const { deps } = appleDeps(null, { reflectApplePremium, reflectPremium });
    const body = {
      message: {
        messageId: 'm-1',
        data: Buffer.from(JSON.stringify({ packageName: BUNDLE, voidedPurchaseNotification: { purchaseToken: 'p', productType: 1 } })).toString('base64'),
      },
    };
    const reply = await handlePlayNotification(deps, 'Bearer oidc-ok', body);
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(reflectPremium).toHaveBeenCalledWith('p');
    expect(reflectApplePremium).not.toHaveBeenCalled();
  });
});

// ------------------------------- verify route stores the VERIFIED Apple id

const VERIFY_SECRET = 'rp02a-verify-secret';
const bearer = (sub: string) =>
  `Bearer ${signHs256(VERIFY_SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** D-186 — server UUID stand-in for an identity (deterministic, lower-case v4 shape). */
function d186Uuid(identityKey: string): string {
  const h = createHash('sha256').update(`uuid\0${identityKey}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

async function verifyApp(
  repo: EntitlementBindingRepository,
  apple: StoreVerifier,
  options: { appleAccountTokenFor?: (identityKey: string) => Promise<string> } = {},
): Promise<FastifyInstance> {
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
  await registerBillingRoutes(app, config, { apple }, repo, new MemorySharedWindowStore(), undefined, options);
  await app.ready();
  return app;
}

describe('RP-02a end to end: iOS verify → Apple REFUND notice → Premium removed', () => {
  it('the binding is found by the Apple-verified original transaction id, never the client field', async () => {
    const h = harness();
    const owner = keyOf('e2e-ios');
    // D-186 — the verified transaction carries the owner's server UUID (appAccountToken).
    h.apple.setJws({
      bundleId: BUNDLE, productId: MONTHLY, originalTransactionId: 'orig-e2e', transactionId: 'tx-e2e',
      appAccountToken: d186Uuid(owner), inAppOwnershipType: 'PURCHASED',
    });
    // D-186 P1-A — the ownership proof is read from the latest verified status row.
    h.apple.set('orig-e2e', { statuses: [{ ...active().statuses[0], appAccountToken: d186Uuid(owner) }] });
    const app = await verifyApp(h.repo, h.apple.verifier, { appleAccountTokenFor: async (id) => d186Uuid(id) });
    const response = await app.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer('e2e-ios') })
      .payload({ platform: 'ios', productId: MONTHLY, purchaseToken: 'h.p.s', transactionId: 'orig-victim' })
      .end();
    // Internal field never on the wire.
    expect(response.json()).toEqual({ status: 'active', reason: 'subscription_active' });
    expect(await h.premium(owner)).toBe(true);
    await app.close();

    // A notice for the client-claimed id touches nothing.
    const { deps } = appleDeps(h);
    expect(await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-victim'))))
      .toEqual({ http: 200, body: { status: 'ignored', reason: 'premium' } });
    expect(await h.premium(owner)).toBe(true);

    h.apple.set('orig-e2e', revoked());
    const reply = await handleAppleNotification(deps, signed(notice('REFUND', MONTHLY, 'orig-e2e')));
    expect(reply).toEqual({ http: 200, body: { status: 'reflected', reason: 'premium_recorded' } });
    expect(await h.bindingDoc('ios', 'h.p.s')).toMatchObject({ identityKey: owner, status: 'inactive' });
    expect(await h.premium(owner)).toBe(false);
  });

  it('D-186: the same verify without a verified token (or without the UUID source) is not granted and writes nothing', async () => {
    const h = harness();
    const owner = keyOf('e2e-ios-tokenless');
    h.apple.setJws({ bundleId: BUNDLE, productId: MONTHLY, originalTransactionId: 'orig-e2e-nt', transactionId: 'tx-e2e-nt' });
    h.apple.set('orig-e2e-nt', active());
    const noSource = await verifyApp(h.repo, h.apple.verifier);
    const before = h.docs();
    const refused = await noSource.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer('e2e-ios-tokenless') })
      .payload({ platform: 'ios', productId: MONTHLY, purchaseToken: 'h.p.s', transactionId: 'orig-victim' })
      .end();
    expect(refused.json()).toEqual({ status: 'error', reason: 'ownership_check_unavailable' });
    expect(h.docs()).toBe(before);
    await noSource.close();
    const withSource = await verifyApp(h.repo, h.apple.verifier, { appleAccountTokenFor: async (id) => d186Uuid(id) });
    const review = await withSource.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer('e2e-ios-tokenless') })
      .payload({ platform: 'ios', productId: MONTHLY, purchaseToken: 'h.p.s', transactionId: 'orig-victim' })
      .end();
    expect(review.json()).toEqual({ status: 'unverified', reason: 'ownership_review_required' });
    expect(await h.bindingDoc('ios', 'h.p.s')).toBeNull();
    expect(await h.premium(owner)).toBe(false);
    await withSource.close();
  });

  it('an Android claim never stores an Apple id', async () => {
    const h = harness();
    await h.seed(keyOf('android-only'), 'play-tok', MONTHLY, null, 'android');
    const raw = [...h.store.docs.values()][0];
    expect(raw).not.toHaveProperty('appleOriginalTransactionId');
  });

  it('apple verifier: non-active and bundle-mismatch results stay exactly as before', async () => {
    const h = harness();
    h.apple.setJws({ bundleId: 'com.other.app', productId: MONTHLY, originalTransactionId: 'o' });
    expect(await h.apple.verifier.verify({ platform: 'ios', productId: MONTHLY, purchaseToken: 'h.p.s' }))
      .toEqual({ status: 'unverified', reason: 'bundle_mismatch' });
    h.apple.setJws({ bundleId: BUNDLE, productId: MONTHLY, originalTransactionId: 'o-rev' });
    h.apple.set('o-rev', revoked());
    expect(await h.apple.verifier.verify({ platform: 'ios', productId: MONTHLY, purchaseToken: 'h.p.s' }))
      .toEqual({ status: 'inactive', reason: 'revoked' });
    expect(billingResult('active')).toEqual({ status: 'active' });
  });
});
