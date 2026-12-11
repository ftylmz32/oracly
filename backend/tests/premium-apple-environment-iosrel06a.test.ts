/**
 * IOS-REL-06A — Premium financial isolation (App Store environment).
 *
 *  - Production service: ONLY Production transactions; a Sandbox / TestFlight
 *    transaction never creates a Premium entitlement; no fallback to the other
 *    environment (signed data, status rows, SK1 reads).
 *  - Isolated review service (`iosReviewService: true` in the config below):
 *    ONLY Sandbox, from the signed transaction alone (PO decision: no App
 *    Store Server API, no private key; entitlement bounded by the signed
 *    `expiresDate`).
 *  - A configured environment that disagrees with the isolation, or an
 *    ambiguous signed environment, fails closed before anything is called.
 *  - Existing entitlements are never revoked by an environment refusal.
 *  - Android Premium is unchanged; the shared `decodeSignedAppleTransaction`
 *    (energy / reading consumables) keeps its behavior.
 *
 * Fake App Store seams (no signature, no key, no network), fake bundle,
 * in-memory Firestore stand-in, product ids read from the Premium catalog.
 * Not device or production evidence.
 */
import { createHash } from 'node:crypto';
import Fastify from 'fastify';
import type { FastifyInstance } from 'fastify';
import type { Firestore } from '@google-cloud/firestore';
import {
  Environment,
  Status,
  Type,
  VerificationException,
  VerificationStatus,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../src/config.js';
import { PREMIUM_PRODUCTS } from '../src/billing/catalog.js';
import {
  appleJwsOnlyFacts,
  applePremiumStateFromVerifiedNotice,
  createAppleStoreVerifier,
  decodeSignedAppleTransaction,
  premiumAppleEnvironment,
  type AppleStoreConfig,
  type AppleSubscriptionSnapshot,
} from '../src/billing/apple-store.js';
import {
  createBillingProviders,
  premiumAppleAllowedEnvironment,
  premiumAppleJwsOnly,
  verifyPurchase,
} from '../src/billing/verify.js';
import type { VerifiedAppleNotice } from '../src/billing/apple-notification.js';
import {
  handleAppleNotification,
  premiumProductIds,
  type FortuneNotificationDeps,
} from '../src/billing/fortune-pack-notifications.js';
import { reflectApplePremiumNotice } from '../src/billing/premium-status-reflect.js';
import {
  FirestoreEntitlementRepository,
  purchaseBindingKey,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { registerBillingRoutes } from '../src/routes/billing.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { MemoryBillingAccountTagStore } from '../src/billing/billing-account-tags.js';
import {
  FirestoreSoulmateEntitlementGuard,
  isBindingCurrentlyActive,
} from '../src/reading/soulmate-entitlement-guard.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { BillingVerifyResult, StoreVerifier } from '../src/billing/types.js';
import { signHs256, testConfig } from './helpers-core.js';

const BUNDLE = 'com.example.fake.bundle';
const DAY = 86_400_000;
const SECRET = 'iosrel06a-verify-secret';
const ACCOUNT_TOKEN = '11111111-2222-4333-8444-555555555555';

/** Premium ids from the catalog (no literal store id in this file). */
const IOS_SUBS = Object.entries(PREMIUM_PRODUCTS)
  .filter(([, d]) => d.kind === 'subscription' && (d.allowedPlatforms as readonly string[]).includes('ios'))
  .map(([id]) => id);
const SUB = IOS_SUBS[0]!;
const OTHER_SUB = IOS_SUBS[1] ?? `${SUB}.other`;

const J = (name: string) => `h.${name}.s`;
const sha = (value: string) => createHash('sha256').update(value).digest('hex');

type EnvName = 'Production' | 'Sandbox';

function signed(environment: EnvName | undefined, extra: Record<string, unknown> = {}): JWSTransactionDecodedPayload {
  return {
    bundleId: BUNDLE,
    productId: SUB,
    transactionId: 'tx-06a',
    originalTransactionId: 'orig-06a',
    type: Type.AUTO_RENEWABLE_SUBSCRIPTION,
    inAppOwnershipType: 'PURCHASED',
    appAccountToken: ACCOUNT_TOKEN,
    expiresDate: Date.now() + 20 * DAY,
    purchaseDate: Date.now() - DAY,
    signedDate: Date.now() - 1_000,
    ...(environment === undefined ? {} : { environment }),
    ...extra,
  } as JWSTransactionDecodedPayload;
}

const activeRows = (environment?: EnvName): AppleSubscriptionSnapshot => ({
  statuses: [{
    status: Status.ACTIVE,
    productId: SUB,
    expiresDate: Date.now() + 20 * DAY,
    purchaseDate: Date.now() - DAY,
    appAccountToken: ACCOUNT_TOKEN,
    inAppOwnershipType: 'PURCHASED',
    ...(environment ? { environment } : {}),
  }] as AppleSubscriptionSnapshot['statuses'],
});

/**
 * `library`: like SignedDataVerifier — a payload of another environment
 * throws INVALID_ENVIRONMENT. `permissive`: returns the payload whatever the
 * verifier environment (exercises the defence-in-depth check behind it).
 */
function store(opts: {
  payload: JWSTransactionDecodedPayload;
  mode?: 'library' | 'permissive';
  config?: Partial<AppleStoreConfig>;
  statuses?: (environment: Environment) => AppleSubscriptionSnapshot;
}) {
  const calls = { decode: [] as Environment[], status: [] as Environment[], txn: [] as Environment[] };
  const mode = opts.mode ?? 'library';
  const verifier = createAppleStoreVerifier({
    bundleId: BUNDLE,
    appAppleId: 1,
    issuerId: 'fake-issuer',
    keyId: 'fake-key-id',
    privateKey: 'fake-placeholder-not-a-key',
    rootCertificates: [Buffer.from('fake-root')],
    preferEnvironment: 'Production',
    verifyJws: async (_jws, environment) => {
      calls.decode.push(environment);
      if (mode === 'library' && opts.payload.environment !== environment) {
        throw new VerificationException(VerificationStatus.INVALID_ENVIRONMENT);
      }
      return opts.payload;
    },
    getSubscriptionStatuses: async (_orig, environment) => {
      calls.status.push(environment);
      if (opts.statuses) return opts.statuses(environment);
      if (environment !== Environment.PRODUCTION) throw new Error('unexpected environment');
      return activeRows();
    },
    getTransactionInfo: async (_id, environment) => {
      calls.txn.push(environment);
      if (opts.payload.environment !== environment) {
        throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
      }
      return opts.payload;
    },
    extractReceiptTransactionId: () => 'tx-06a',
    ...opts.config,
  });
  return { verifier, calls };
}

/** The isolated review service shape: Sandbox, JWS only, no Server API credentials. */
const REVIEW: Partial<AppleStoreConfig> = {
  preferEnvironment: 'Sandbox',
  allowedEnvironment: 'Sandbox',
  jwsOnlySandbox: true,
  appAppleId: null,
  issuerId: null,
  keyId: null,
  privateKey: null,
};

const ios = (token: string, productId = SUB) => ({ platform: 'ios' as const, productId, purchaseToken: token });

describe('IOS-REL-06A T1 — Production service + Production transaction → PASS', () => {
  it('SK2: active, decoded and read in Production only', async () => {
    const s = store({ payload: signed('Production') });
    const result = await s.verifier.verify(ios(J('t1')));
    expect(result).toMatchObject({ status: 'active', reason: 'subscription_active', appleOriginalTransactionId: 'orig-06a' });
    expect(s.calls.decode).toEqual([Environment.PRODUCTION]);
    expect(s.calls.status).toEqual([Environment.PRODUCTION]);
  });

  it('SK1 receipt: Production transaction read only', async () => {
    const s = store({ payload: signed('Production') });
    expect(await s.verifier.verify(ios('receipt-not-jws'))).toMatchObject({ status: 'active' });
    expect(s.calls.txn).toEqual([Environment.PRODUCTION]);
  });
});

describe('IOS-REL-06A T2 — Production service + Sandbox transaction → REFUSED', () => {
  it('Sandbox JWS: environment_not_allowed, Sandbox never decoded, no status read', async () => {
    const s = store({ payload: signed('Sandbox') });
    expect(await s.verifier.verify(ios(J('t2a')))).toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
    expect(s.calls.decode).toEqual([Environment.PRODUCTION]);
    expect(s.calls.status).toEqual([]);
  });

  it('a payload signed for Sandbox is refused even if a decoder returned it for Production', async () => {
    const s = store({ payload: signed('Sandbox'), mode: 'permissive' });
    expect(await s.verifier.verify(ios(J('t2b')))).toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
    expect(s.calls.status).toEqual([]);
  });

  it('a revoked Sandbox transaction is refused before the revoke branch', async () => {
    const s = store({ payload: signed('Sandbox', { revocationDate: Date.now() }), mode: 'permissive' });
    expect(await s.verifier.verify(ios(J('t2c')))).toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
  });

  it('status rows missing in Production: no Sandbox status read, never active', async () => {
    const s = store({
      payload: signed('Production'),
      statuses: (environment) => {
        if (environment === Environment.PRODUCTION) {
          throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
        }
        return activeRows();
      },
    });
    const result = await s.verifier.verify(ios(J('t2d')));
    expect(result.status).not.toBe('active');
    expect(s.calls.status).toEqual([Environment.PRODUCTION]);
  });

  it('a status row signed for Sandbox is discarded', async () => {
    const s = store({ payload: signed('Production'), statuses: () => activeRows('Sandbox') });
    expect(await s.verifier.verify(ios(J('t2e')))).toEqual({ status: 'unverified', reason: 'no_verified_matching_status' });
  });

  it('SK1 receipt of a Sandbox transaction: Production read only, never active, own reason', async () => {
    const s = store({ payload: signed('Sandbox') });
    const result = await s.verifier.verify(ios('receipt-not-jws'));
    expect(result).toEqual({ status: 'error', reason: 'transaction_not_found_in_environment' });
    expect(s.calls.txn).toEqual([Environment.PRODUCTION]);
  });

  it('SK1 transient failure (5xx) keeps provider_unavailable', async () => {
    const s = store({
      payload: signed('Production'),
      config: {
        getTransactionInfo: async () => {
          throw Object.assign(new Error('server error'), { httpStatusCode: 500, apiError: 5000000 });
        },
      },
    });
    expect(await s.verifier.verify(ios('receipt-not-jws'))).toEqual({ status: 'error', reason: 'provider_unavailable' });
  });

  it('readAppleSubscription (notice read) is Production only', async () => {
    const s = store({
      payload: signed('Production'),
      statuses: (environment) => {
        if (environment === Environment.PRODUCTION) {
          throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 });
        }
        return activeRows();
      },
    });
    const read = await s.verifier.readAppleSubscription!('orig-06a', SUB);
    expect(read.status).not.toBe('active');
    expect(s.calls.status).toEqual([Environment.PRODUCTION]);
  });
});

describe('IOS-REL-06A T3 — review service + Sandbox transaction → PASS (JWS only)', () => {
  it('configured without any Server API credential', () => {
    expect(store({ payload: signed('Sandbox'), config: REVIEW }).verifier.configured).toBe(true);
  });

  it('active until the signed expiresDate; no Server API call', async () => {
    const expires = Date.now() + 3 * DAY;
    const s = store({ payload: signed('Sandbox', { expiresDate: expires }), config: REVIEW });
    const result = await s.verifier.verify(ios(J('t3')));
    expect(result).toEqual({
      status: 'active',
      reason: 'subscription_active',
      expiryAtMs: expires,
      appleOriginalTransactionId: 'orig-06a',
      appleAppAccountToken: ACCOUNT_TOKEN,
      appleInAppOwnershipType: 'PURCHASED',
    });
    expect(s.calls.decode).toEqual([Environment.SANDBOX]);
    expect(s.calls.status).toEqual([]);
    expect(s.calls.txn).toEqual([]);
  });

  it('expired / revoked / not a subscription / wrong product never grant', async () => {
    const past = Date.now() - 1_000;
    expect(await store({ payload: signed('Sandbox', { expiresDate: past }), config: REVIEW }).verifier.verify(ios(J('e'))))
      .toEqual({ status: 'expired', reason: 'subscription_past_expiry', expiryAtMs: past });
    expect(await store({ payload: signed('Sandbox', { revocationDate: Date.now() }), config: REVIEW }).verifier.verify(ios(J('r'))))
      .toEqual({ status: 'inactive', reason: 'revoked' });
    expect(await store({ payload: signed('Sandbox', { type: Type.CONSUMABLE }), config: REVIEW }).verifier.verify(ios(J('c'))))
      .toEqual({ status: 'unverified', reason: 'not_subscription' });
    expect(await store({ payload: signed('Sandbox', { expiresDate: undefined }), config: REVIEW }).verifier.verify(ios(J('x'))))
      .toEqual({ status: 'unverified', reason: 'missing_expiry' });
    expect(await store({ payload: signed('Sandbox', { signedDate: undefined }), config: REVIEW }).verifier.verify(ios(J('sd'))))
      .toEqual({ status: 'unverified', reason: 'missing_signed_date' });
    if (IOS_SUBS.length > 1) {
      expect(await store({ payload: signed('Sandbox'), config: REVIEW }).verifier.verify(ios(J('p'), OTHER_SUB)))
        .toEqual({ status: 'unverified', reason: 'product_mismatch' });
    }
    expect(await store({ payload: signed('Sandbox', { bundleId: 'com.example.other' }), config: REVIEW }).verifier.verify(ios(J('b'))))
      .toEqual({ status: 'unverified', reason: 'bundle_mismatch' });
  });

  it('SK1 receipt needs the Server API → refused; notice read → not definitive', async () => {
    const s = store({ payload: signed('Sandbox'), config: REVIEW });
    expect(await s.verifier.verify(ios('receipt-not-jws'))).toEqual({ status: 'unverified', reason: 'receipt_requires_server_api' });
    expect(await s.verifier.readAppleSubscription!('orig-06a', SUB)).toEqual({ status: 'unverified', reason: 'server_read_unavailable' });
    expect(s.calls.txn).toEqual([]);
    expect(s.calls.status).toEqual([]);
  });
});

describe('IOS-REL-06A T4 — review service + Production transaction → REFUSED', () => {
  it('Production JWS: environment_not_allowed after ONE Sandbox decode', async () => {
    const s = store({ payload: signed('Production'), config: REVIEW });
    expect(await s.verifier.verify(ios(J('t4')))).toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
    expect(s.calls.decode).toEqual([Environment.SANDBOX]);
  });

  it('a payload signed for Production is refused even if a decoder returned it for Sandbox', async () => {
    const s = store({ payload: signed('Production'), mode: 'permissive', config: REVIEW });
    expect(await s.verifier.verify(ios(J('t4b')))).toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
  });
});

describe('IOS-REL-06A T5 — ambiguous environment → REFUSED (fail closed)', () => {
  it('JWS-only: a signed transaction without an environment is refused', async () => {
    const s = store({ payload: signed(undefined), mode: 'permissive', config: REVIEW });
    expect(await s.verifier.verify(ios(J('t5')))).toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
  });

  it.each([
    ['Sandbox configured, Production allowed', { preferEnvironment: 'Sandbox' as const }],
    ['Production configured, Sandbox allowed', { allowedEnvironment: 'Sandbox' as const }],
    ['JWS-only outside Sandbox', { jwsOnlySandbox: true }],
    ['unknown configured value', { preferEnvironment: 'Xcode' as never }],
  ])('%s → apple_environment_misconfigured, nothing called', async (_c, config) => {
    const s = store({ payload: signed('Production'), config });
    expect(await s.verifier.verify(ios(J('t5m')))).toEqual({ status: 'unverified', reason: 'apple_environment_misconfigured' });
    expect(await s.verifier.verify(ios('receipt-not-jws'))).toEqual({ status: 'unverified', reason: 'apple_environment_misconfigured' });
    expect(await s.verifier.readAppleSubscription!('orig-06a', SUB)).toEqual({ status: 'unverified', reason: 'apple_environment_misconfigured' });
    expect(s.calls).toEqual({ decode: [], status: [], txn: [] });
  });

  it('premiumAppleEnvironment: absent allowed environment means Production', () => {
    expect(premiumAppleEnvironment({ preferEnvironment: 'Production' })).toMatchObject({ ok: true, name: 'Production', jwsOnly: false });
    expect(premiumAppleEnvironment({ preferEnvironment: 'Sandbox' })).toEqual({ ok: false });
  });

  function appConfig(isolation: 'production' | 'review' | 'readingQa' | 'playQa', prefer: EnvName): AppConfig {
    return {
      appleBundleId: BUNDLE,
      appleAppAppleId: isolation === 'review' ? null : 1,
      appleIssuerId: isolation === 'review' ? null : 'fake-issuer',
      appleKeyId: isolation === 'review' ? null : 'fake-key-id',
      applePrivateKey: isolation === 'review' ? null : 'fake-placeholder-not-a-key',
      appleRootCertificates: [Buffer.from('fake-root')],
      applePreferEnvironment: prefer,
      iosReviewService: isolation === 'review',
      readingBillingQa: isolation === 'readingQa',
      playQaService: isolation === 'playQa' || isolation === 'readingQa',
      playPackageName: 'com.example.fake.package',
      googlePlayCredentials: null,
      googlePlayUseAdc: false,
    } as unknown as AppConfig;
  }

  it('service isolation decides the allowed environment (verify.ts)', () => {
    expect(premiumAppleAllowedEnvironment(appConfig('production', 'Production'))).toBe('Production');
    expect(premiumAppleAllowedEnvironment(appConfig('playQa', 'Sandbox'))).toBe('Production');
    expect(premiumAppleAllowedEnvironment(appConfig('readingQa', 'Sandbox'))).toBe('Sandbox');
    expect(premiumAppleAllowedEnvironment(appConfig('review', 'Sandbox'))).toBe('Sandbox');
    expect(premiumAppleJwsOnly(appConfig('review', 'Sandbox'))).toBe(true);
    expect(premiumAppleJwsOnly(appConfig('production', 'Production'))).toBe(false);
    expect(premiumAppleJwsOnly(appConfig('readingQa', 'Sandbox'))).toBe(false);
  });

  it('production process configured Sandbox → misconfigured before any App Store call', async () => {
    const apple = createBillingProviders(appConfig('production', 'Sandbox')).apple;
    expect(await apple.verify(ios(J('m1')))).toEqual({ status: 'unverified', reason: 'apple_environment_misconfigured' });
  });

  it('review process configured Production → misconfigured; review Sandbox → JWS-only, keyless', async () => {
    const wrong = createBillingProviders(appConfig('review', 'Production')).apple;
    expect(wrong.configured).toBe(true);
    expect(await wrong.verify(ios(J('m2')))).toEqual({ status: 'unverified', reason: 'apple_environment_misconfigured' });
    const review = createBillingProviders(appConfig('review', 'Sandbox')).apple;
    expect(review.configured).toBe(true);
    expect(await review.readAppleSubscription!('orig-06a', SUB)).toEqual({ status: 'unverified', reason: 'server_read_unavailable' });
  });
});

/** MemoryDocumentStore + the `where == / limit / get` slice a real Firestore has. */
function queryable(memory: MemoryDocumentStore): FirestoreLike {
  return {
    runTransaction: (fn) => memory.runTransaction(fn),
    collection: (name: string) => ({
      ...memory.collection(name),
      where: (field: string, _op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => ({
            docs: [...memory.docs.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && !path.slice(name.length + 1).includes('/') && data[field] === value)
              .slice(0, n)
              .map(([path, data]) => ({ id: path.slice(name.length + 1), data: () => ({ ...data }) })),
          }),
        }),
      }),
    }),
  } as unknown as FirestoreLike;
}

describe('IOS-REL-06A T6 — existing Premium entitlements are KEPT', () => {
  async function harness(apple: StoreVerifier) {
    const memory = new MemoryDocumentStore();
    const firestore = queryable(memory);
    const repo = new FirestoreEntitlementRepository(firestore);
    const app: FastifyInstance = Fastify();
    await registerBillingRoutes(
      app,
      testConfig({
        AI_DEV_AUTH_BYPASS: 'false',
        AI_AUTH_REQUIRED: 'true',
        AI_JWT_SECRET: SECRET,
        AI_JWT_ISSUER: 'https://issuer.example',
        AI_JWT_AUDIENCE: 'oracly-ai',
        FIREBASE_PROJECT_ID: '',
        AI_JWKS_URL: '',
        BILLING_RATE_LIMIT_MAX: '1000',
      }),
      { apple },
      repo,
      new MemorySharedWindowStore(),
      new MemoryBillingAccountTagStore(),
      { appleAccountTokenFor: async () => ACCOUNT_TOKEN },
    );
    await app.ready();
    return { memory, firestore, repo, app };
  }

  async function seed(repo: FirestoreEntitlementRepository, identity: string, token: string) {
    expect(await repo.claim(purchaseBindingKey('ios', token), identity, {
      platform: 'ios',
      productId: SUB,
      appleOriginalTransactionId: 'orig-legacy',
      entitlement: { status: 'active', expiryAtMs: Date.now() + 20 * DAY, verifiedAtMs: Date.now() - 60_000, kind: 'subscription' },
    })).toBe('claimed');
  }

  const bearer = (sub: string) =>
    `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

  it.each([
    ['environment refusal (Sandbox JWS on Production)', {}],
    ['configuration refusal (misconfigured environment)', { preferEnvironment: 'Sandbox' as const }],
  ])('%s on the owner\'s own binding writes nothing; Premium stays active', async (_c, config) => {
    const s = store({ payload: signed('Sandbox'), config });
    const h = await harness(s.verifier);
    const sub = 'iosrel06a-owner';
    const identity = keyOf(sub);
    const token = J('legacy-sandbox-grant');
    await seed(h.repo, identity, token);
    const docPath = `purchaseBindings/${sha(`ios:${token}`)}`;
    const before = JSON.stringify(h.memory.docs.get(docPath));
    const response = await h.app.inject().post('/v1/billing/verify')
      .headers({ authorization: bearer(sub) })
      .payload(ios(token))
      .end();
    expect(response.json().status).toBe('unverified');
    expect(['environment_not_allowed', 'apple_environment_misconfigured']).toContain(response.json().reason);
    expect(JSON.stringify(h.memory.docs.get(docPath))).toBe(before);
    expect(await new FirestoreSoulmateEntitlementGuard(h.firestore as unknown as Firestore).isPremiumActive(identity)).toBe(true);
    await h.app.close();
  });

  it('a stored binding without any environment field is read exactly as before (no migration)', () => {
    const now = Date.now();
    expect(isBindingCurrentlyActive({ productId: SUB, status: 'active', kind: 'subscription', expiryAtMs: now + DAY }, now)).toBe(true);
    expect(isBindingCurrentlyActive({ productId: SUB, status: 'active', kind: 'subscription', expiryAtMs: now - DAY }, now)).toBe(false);
  });
});

describe('IOS-REL-06A T7 — restore and App Store notices in the right environment', () => {
  function notice(environment: EnvName, extra: Partial<VerifiedAppleNotice> = {}): VerifiedAppleNotice {
    return {
      notificationUUID: 'uuid-06a',
      notificationType: 'REFUND',
      bundleId: BUNDLE,
      environment,
      productId: SUB,
      transactionId: 'tx-06a',
      originalTransactionId: 'orig-06a',
      revocationDate: Date.now(),
      appAccountToken: null,
      signedDate: Date.now(),
      ...extra,
    };
  }

  function deps(verified: VerifiedAppleNotice, env: { apple: EnvName | null; premium?: EnvName | null }) {
    const reflectApplePremium = vi.fn(async () => ({ result: 'unowned' as const }));
    const value: FortuneNotificationDeps = {
      enabled: false,
      ledger: null,
      verifier: { verify: vi.fn(), finish: vi.fn() } as never,
      playPackageName: 'com.example.fake.package',
      appleBundleId: BUNDLE,
      appleEnvironment: env.apple,
      ...(env.premium !== undefined ? { applePremiumEnvironment: env.premium } : {}),
      premiumProductIds: premiumProductIds(),
      fortuneProductIds: new Set<string>(),
      authorizePlayPush: async () => false,
      verifyAppleNotification: async () => ({ ok: true, notice: verified }),
      reflectApplePremium,
    };
    return { value, reflectApplePremium };
  }

  it('Production process: a Sandbox Premium notice is ignored before any read', async () => {
    const d = deps(notice('Sandbox'), { apple: 'Sandbox', premium: 'Production' });
    expect(await handleAppleNotification(d.value, { signedPayload: 'p' }))
      .toEqual({ http: 200, body: { status: 'ignored', reason: 'environment_mismatch' } });
    expect(d.reflectApplePremium).not.toHaveBeenCalled();
  });

  it('matching environment: the reflection receives the verified notice', async () => {
    const verified = notice('Sandbox');
    const d = deps(verified, { apple: 'Sandbox', premium: 'Sandbox' });
    await handleAppleNotification(d.value, { signedPayload: 'p' });
    expect(d.reflectApplePremium).toHaveBeenCalledWith('orig-06a', SUB, verified);
  });

  it('JWS-only state from the verified notice', () => {
    const expected = { originalTransactionId: 'orig-06a', productId: SUB, allowedEnvironment: 'Sandbox' as const };
    const now = Date.now();
    expect(applePremiumStateFromVerifiedNotice(notice('Sandbox'), expected, now)).toEqual({ status: 'inactive', reason: 'revoked' });
    expect(applePremiumStateFromVerifiedNotice(notice('Sandbox', { revocationDate: null, expiresDate: now + DAY }), expected, now))
      .toEqual({ status: 'active', reason: 'subscription_active', expiryAtMs: now + DAY });
    expect(applePremiumStateFromVerifiedNotice(notice('Sandbox', { revocationDate: null, expiresDate: now - 1 }), expected, now))
      .toEqual({ status: 'expired', reason: 'subscription_past_expiry', expiryAtMs: now - 1 });
    expect(applePremiumStateFromVerifiedNotice(notice('Production'), expected, now))
      .toEqual({ status: 'unverified', reason: 'environment_not_allowed' });
    expect(applePremiumStateFromVerifiedNotice(notice('Sandbox', { originalTransactionId: 'orig-other' }), expected, now))
      .toEqual({ status: 'unverified', reason: 'product_mismatch' });
  });

  async function boundRepo(identity: string) {
    const memory = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(queryable(memory));
    expect(await repo.claim(purchaseBindingKey('ios', J('bound')), identity, {
      platform: 'ios',
      productId: SUB,
      appleOriginalTransactionId: 'orig-06a',
      entitlement: { status: 'active', expiryAtMs: Date.now() + 20 * DAY, verifiedAtMs: Date.now() - 60_000, kind: 'subscription' },
    })).toBe('claimed');
    return { memory, repo };
  }

  it('review refund notice → existing Sandbox binding becomes inactive (JWS-only reflection)', async () => {
    const identity = keyOf('iosrel06a-review-refund');
    const { repo } = await boundRepo(identity);
    const verified = notice('Sandbox');
    const outcome = await reflectApplePremiumNotice({
      originalTransactionId: 'orig-06a',
      productId: SUB,
      repository: repo,
      read: async (original, product) => applePremiumStateFromVerifiedNotice(verified, {
        originalTransactionId: original, productId: product, allowedEnvironment: 'Sandbox',
      }),
    });
    expect(outcome).toEqual({ result: 'recorded', status: 'inactive' });
    expect(await repo.peekBinding(purchaseBindingKey('ios', J('bound')))).toMatchObject({ identityKey: identity, status: 'inactive' });
  });

  it('Production read that cannot find the transaction → retry, binding untouched', async () => {
    const identity = keyOf('iosrel06a-prod-notfound');
    const { repo } = await boundRepo(identity);
    const s = store({
      payload: signed('Production'),
      statuses: () => { throw Object.assign(new Error('TransactionIdNotFound'), { apiError: 4040010 }); },
    });
    const outcome = await reflectApplePremiumNotice({
      originalTransactionId: 'orig-06a',
      productId: SUB,
      repository: repo,
      read: (o, p) => s.verifier.readAppleSubscription!(o, p),
    });
    expect(outcome.result).toBe('retry');
    expect(await repo.peekBinding(purchaseBindingKey('ios', J('bound')))).toMatchObject({ identityKey: identity, status: 'active' });
    expect(s.calls.status).toEqual([Environment.PRODUCTION]);
  });
});

describe('IOS-REL-06A T8 — Android Premium is unchanged', () => {
  it('android verify goes to Google only, answer passed through verbatim', async () => {
    const answer: BillingVerifyResult = { status: 'active', reason: 'subscription_active', expiryAtMs: Date.now() + DAY };
    const google: StoreVerifier = { configured: true, verify: vi.fn(async () => answer) };
    const apple: StoreVerifier = { configured: true, verify: vi.fn(async () => ({ status: 'error' as const })) };
    const androidSub = Object.entries(PREMIUM_PRODUCTS)
      .find(([, d]) => (d.allowedPlatforms as readonly string[]).includes('android'))![0];
    expect(await verifyPurchase({ platform: 'android', productId: androidSub, purchaseToken: 'play-token' }, { google, apple }))
      .toBe(answer);
    expect(apple.verify).not.toHaveBeenCalled();
  });
});

describe('IOS-REL-06A T9 — shared signed-data decoder (energy / reading) unchanged', () => {
  it('decodeSignedAppleTransaction keeps its environment fallback (callers apply their own policy)', async () => {
    const envs: Environment[] = [];
    const decoded = await decodeSignedAppleTransaction({
      bundleId: BUNDLE,
      appAppleId: 1,
      issuerId: null,
      keyId: null,
      privateKey: null,
      rootCertificates: [Buffer.from('fake-root')],
      preferEnvironment: 'Production',
      verifyJws: async (_jws, environment) => {
        envs.push(environment);
        if (environment === Environment.PRODUCTION) throw new VerificationException(VerificationStatus.INVALID_ENVIRONMENT);
        return signed('Sandbox');
      },
    }, J('t9'));
    expect(decoded).toMatchObject({ ok: true, environment: 'Sandbox' });
    expect(envs).toEqual([Environment.PRODUCTION, Environment.SANDBOX]);
  });
});

// ------------------------------------------------------------ IOS-REL-06A FINAL

const routeBearer = (sub: string) =>
  `Bearer ${signHs256(SECRET, { sub, iss: 'https://issuer.example', aud: 'oracly-ai' })}`;

/** Real billing route + real FirestoreEntitlementRepository on the in-memory store. */
async function routeHarness(apple: StoreVerifier, repoOverride?: (repo: FirestoreEntitlementRepository) => FirestoreEntitlementRepository) {
  const memory = new MemoryDocumentStore();
  const firestore = queryable(memory);
  const realRepo = new FirestoreEntitlementRepository(firestore);
  const repo = repoOverride ? repoOverride(realRepo) : realRepo;
  const app: FastifyInstance = Fastify();
  await registerBillingRoutes(
    app,
    testConfig({
      AI_DEV_AUTH_BYPASS: 'false',
      AI_AUTH_REQUIRED: 'true',
      AI_JWT_SECRET: SECRET,
      AI_JWT_ISSUER: 'https://issuer.example',
      AI_JWT_AUDIENCE: 'oracly-ai',
      FIREBASE_PROJECT_ID: '',
      AI_JWKS_URL: '',
      BILLING_RATE_LIMIT_MAX: '1000',
    }),
    { apple },
    repo,
    new MemorySharedWindowStore(),
    new MemoryBillingAccountTagStore(),
    { appleAccountTokenFor: async () => ACCOUNT_TOKEN },
  );
  await app.ready();
  const verify = async (sub: string, token: string) => (await app.inject().post('/v1/billing/verify')
    .headers({ authorization: routeBearer(sub) })
    .payload(ios(token))
    .end()).json();
  const premium = (identity: string) =>
    new FirestoreSoulmateEntitlementGuard(firestore as unknown as Firestore).isPremiumActive(identity);
  const docPath = (token: string) => `purchaseBindings/${sha(`ios:${token}`)}`;
  return { memory, repo: realRepo, app, verify, premium, docPath };
}

async function seedIos(
  repo: FirestoreEntitlementRepository,
  identity: string,
  token: string,
  entitlement: { status: 'active' | 'inactive'; verifiedAtMs: number },
) {
  expect(await repo.claim(purchaseBindingKey('ios', token), identity, {
    platform: 'ios',
    productId: SUB,
    appleOriginalTransactionId: 'orig-06a',
    entitlement: { ...entitlement, expiryAtMs: Date.now() + 20 * DAY, kind: 'subscription' },
  })).toBe('claimed');
}

describe('IOS-REL-06A FINAL (1) — wrong-environment SK1 receipt mutates nothing', () => {
  it('Production: Sandbox SK1 receipt → error/transaction_not_found_in_environment, owned binding unchanged', async () => {
    const s = store({ payload: signed('Sandbox') });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-sk1-owner';
    const identity = keyOf(sub);
    const receipt = 'legacy-sandbox-receipt';
    await seedIos(h.repo, identity, receipt, { status: 'active', verifiedAtMs: Date.now() - 60_000 });
    const before = JSON.stringify(h.memory.docs.get(h.docPath(receipt)));
    expect(await h.verify(sub, receipt)).toEqual({ status: 'error', reason: 'transaction_not_found_in_environment' });
    expect(JSON.stringify(h.memory.docs.get(h.docPath(receipt)))).toBe(before);
    expect(await h.premium(identity)).toBe(true);
    await h.app.close();
  });

  it('a real transient failure (5xx) is still reflected exactly as before (not covered by the refusal set)', async () => {
    const s = store({
      payload: signed('Production'),
      config: {
        getTransactionInfo: async () => {
          throw Object.assign(new Error('server error'), { httpStatusCode: 500, apiError: 5000000 });
        },
      },
    });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-sk1-transient';
    const identity = keyOf(sub);
    const receipt = 'receipt-transient';
    await seedIos(h.repo, identity, receipt, { status: 'active', verifiedAtMs: Date.now() - 60_000 });
    expect(await h.verify(sub, receipt)).toEqual({ status: 'error', reason: 'provider_unavailable' });
    expect(h.memory.docs.get(h.docPath(receipt))).toMatchObject({ status: 'error' });
    await h.app.close();
  });
});

describe('IOS-REL-06A FINAL (2) — review: a refunded / revoked transaction cannot be re-activated by its old JWS', () => {
  const REFUND_AT = Date.now() - 2 * DAY;

  function reviewStore(extra: Record<string, unknown>) {
    return store({ payload: signed('Sandbox', extra), config: REVIEW });
  }

  it('old JWS (purchased before the recorded revocation) → inactive/revoked, nothing written', async () => {
    const s = reviewStore({ purchaseDate: REFUND_AT - DAY, signedDate: REFUND_AT - 1_000 });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-replay';
    const identity = keyOf(sub);
    await seedIos(h.repo, identity, J('original'), { status: 'inactive', verifiedAtMs: REFUND_AT });
    const before = JSON.stringify([...h.memory.docs.entries()]);
    expect(await h.verify(sub, J('replayed-old'))).toEqual({ status: 'inactive', reason: 'revoked' });
    expect(JSON.stringify([...h.memory.docs.entries()])).toBe(before);
    expect(await h.premium(identity)).toBe(false);
    await h.app.close();
  });

  it('the SAME old JWS on its own binding is blocked too', async () => {
    const s = reviewStore({ purchaseDate: REFUND_AT - DAY, signedDate: REFUND_AT - 1_000 });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-replay-same';
    const identity = keyOf(sub);
    await seedIos(h.repo, identity, J('same'), { status: 'inactive', verifiedAtMs: REFUND_AT });
    expect(await h.verify(sub, J('same'))).toEqual({ status: 'inactive', reason: 'revoked' });
    expect(h.memory.docs.get(h.docPath(J('same')))).toMatchObject({ status: 'inactive', verifiedAtMs: REFUND_AT });
    await h.app.close();
  });

  it('legitimate: a NEW purchase after the refund (same original id) is granted', async () => {
    const s = reviewStore({ purchaseDate: REFUND_AT + 1_000, signedDate: REFUND_AT + 2_000, transactionId: 'tx-new' });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-repurchase';
    const identity = keyOf(sub);
    await seedIos(h.repo, identity, J('refunded'), { status: 'inactive', verifiedAtMs: REFUND_AT });
    expect(await h.verify(sub, J('repurchase'))).toMatchObject({ status: 'active' });
    expect(await h.premium(identity)).toBe(true);
    await h.app.close();
  });

  it('legitimate: after REFUND_REVERSED (binding active again, newer stamp) the JWS is granted', async () => {
    const s = reviewStore({ purchaseDate: REFUND_AT - DAY, signedDate: REFUND_AT + 5_000 });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-reversed';
    const identity = keyOf(sub);
    await seedIos(h.repo, identity, J('reversed'), { status: 'active', verifiedAtMs: REFUND_AT + 3_000 });
    expect(await h.verify(sub, J('reversed'))).toMatchObject({ status: 'active' });
    await h.app.close();
  });

  it('revocation lookup failure → fail closed (no claim, no write)', async () => {
    const s = reviewStore({});
    const h = await routeHarness(s.verifier, (repo) => {
      const failing = Object.create(repo) as FirestoreEntitlementRepository;
      failing.findAppleBindings = async () => { throw new Error('query_unavailable'); };
      return failing;
    });
    const before = h.memory.docs.size;
    expect(await h.verify('iosrel06a-lookup-fail', J('fresh'))).toEqual({ status: 'error', reason: 'revocation_check_unavailable' });
    expect(h.memory.docs.size).toBe(before);
    await h.app.close();
  });

  it('Production (Server API) answers carry no JWS-only facts: the barrier is never consulted', async () => {
    const s = store({ payload: signed('Production') });
    const result = await s.verifier.verify(ios(J('prod')));
    expect(result.status).toBe('active');
    expect(appleJwsOnlyFacts(result)).toBeNull();
    const review = await reviewStore({}).verifier.verify(ios(J('review')));
    expect(appleJwsOnlyFacts(review)).toMatchObject({ originalTransactionId: 'orig-06a' });
  });
});

describe('IOS-REL-06A FINAL (3) — repeated / out-of-order notices never overwrite a newer state', () => {
  function notice(type: string, signedDate: number, extra: Partial<VerifiedAppleNotice> = {}): VerifiedAppleNotice {
    return {
      notificationUUID: `uuid-${type}-${signedDate}`,
      notificationType: type,
      bundleId: BUNDLE,
      environment: 'Sandbox',
      productId: SUB,
      transactionId: 'tx-06a',
      originalTransactionId: 'orig-06a',
      revocationDate: type === 'REFUND' ? signedDate : null,
      expiresDate: Date.now() + 10 * DAY,
      appAccountToken: null,
      signedDate,
      ...extra,
    };
  }

  /** Same stamping as the JWS-only default reflection (routes/fortune-pack-notifications.ts). */
  const reviewReflect = (repo: FirestoreEntitlementRepository, n: VerifiedAppleNotice) => reflectApplePremiumNotice({
    originalTransactionId: 'orig-06a',
    productId: SUB,
    repository: repo,
    now: () => n.signedDate,
    read: async (o, p) => applePremiumStateFromVerifiedNotice(n, { originalTransactionId: o, productId: p, allowedEnvironment: 'Sandbox' }),
  });

  async function bound(identity: string, verifiedAtMs: number) {
    const memory = new MemoryDocumentStore();
    const repo = new FirestoreEntitlementRepository(queryable(memory));
    await seedIos(repo, identity, J('bound'), { status: 'active', verifiedAtMs });
    return repo;
  }

  it('review: REFUND_REVERSED (newer) then a late REFUND (older) → stale, Premium stays active; duplicate is idempotent', async () => {
    const t = Date.now() - DAY;
    const identity = keyOf('iosrel06a-order');
    const repo = await bound(identity, t - 10_000);
    expect(await reviewReflect(repo, notice('REFUND_REVERSED', t + 2_000))).toEqual({ result: 'recorded', status: 'active' });
    expect(await reviewReflect(repo, notice('REFUND', t + 1_000))).toEqual({ result: 'stale' });
    expect(await reviewReflect(repo, notice('REFUND_REVERSED', t + 2_000))).toEqual({ result: 'recorded', status: 'active' });
    expect(await repo.peekBinding(purchaseBindingKey('ios', J('bound')))).toMatchObject({ status: 'active', verifiedAtMs: t + 2_000 });
  });

  it('review: a refund signed AFTER the JWS still wins even if it arrives after a later verify', async () => {
    const jwsSigned = Date.now() - 5 * 60_000;
    const s = store({ payload: signed('Sandbox', { signedDate: jwsSigned, purchaseDate: jwsSigned - DAY }), config: REVIEW });
    const h = await routeHarness(s.verifier);
    const sub = 'iosrel06a-late-refund';
    const identity = keyOf(sub);
    expect(await h.verify(sub, J('late'))).toMatchObject({ status: 'active' });
    // The verify happened "now", but its snapshot carries the JWS signed date.
    expect(h.memory.docs.get(h.docPath(J('late')))).toMatchObject({ status: 'active', verifiedAtMs: jwsSigned });
    expect(await reviewReflect(h.repo, notice('REFUND', jwsSigned + 1_000))).toEqual({ result: 'recorded', status: 'inactive' });
    expect(await h.premium(identity)).toBe(false);
    await h.app.close();
  });

  it('Production (existing protection, unchanged): an older fresh read never overwrites a newer one', async () => {
    const identity = keyOf('iosrel06a-prod-order');
    const repo = await bound(identity, 1_000);
    const reflect = (stamp: number, answer: BillingVerifyResult) => reflectApplePremiumNotice({
      originalTransactionId: 'orig-06a',
      productId: SUB,
      repository: repo,
      now: () => stamp,
      read: async () => answer,
    });
    expect(await reflect(3_000, { status: 'inactive', reason: 'revoked' })).toEqual({ result: 'recorded', status: 'inactive' });
    expect(await reflect(2_000, { status: 'active', reason: 'subscription_active', expiryAtMs: Date.now() + DAY })).toEqual({ result: 'stale' });
    expect(await repo.peekBinding(purchaseBindingKey('ios', J('bound')))).toMatchObject({ status: 'inactive', verifiedAtMs: 3_000 });
  });
});
