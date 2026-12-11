/**
 * RP-02a / D-182 — QA gaps:
 *  (a) `createAppleNotificationVerifier` takes `originalTransactionId` from the
 *      VERIFIED signed transaction;
 *  (b) `registerFortunePackNotificationRoutes` wires the default iOS Premium
 *      reflection when no option is given (real route, real verifiers, real
 *      FirestoreEntitlementRepository from `createEntitlementRepository`).
 *
 * Test seams only: `@apple/app-store-server-library` keeps every real export
 * except `SignedDataVerifier` (scripted decode, no certificate chain) and
 * `AppStoreServerAPIClient` (scripted status rows, no network). `new
 * Firestore()` returns an in-memory transactional store with a `where ==`
 * shim (same seam as the G10B wiring test). Dummy config strings only — no
 * Apple certificate, key, credential, Firestore or network. Not production
 * evidence; the real JWS chain is not exercised.
 */
import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

const scripted = vi.hoisted(() => ({
  firestore: null as unknown,
  notifications: new Map<string, unknown>(),
  transactions: new Map<string, unknown>(),
  statuses: new Map<string, unknown>(),
  statusCalls: [] as string[],
  firestoreCalls: [] as unknown[],
}));

vi.mock('@google-cloud/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google-cloud/firestore')>();
  // D-196: never the real constructor — no scripted store → throw (counted).
  function Firestore(this: unknown, settings?: unknown) {
    scripted.firestoreCalls.push(settings);
    if (scripted.firestore) return scripted.firestore;
    throw new Error('rp02a_test_no_real_firestore');
  }
  return { ...actual, Firestore };
});

vi.mock('@apple/app-store-server-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@apple/app-store-server-library')>();
  class SignedDataVerifier {
    async verifyAndDecodeNotification(payload: string) {
      const decoded = scripted.notifications.get(payload);
      if (!decoded) throw new Error('VERIFICATION_FAILURE');
      return decoded;
    }
    async verifyAndDecodeTransaction(jws: string) {
      const decoded = scripted.transactions.get(jws);
      if (!decoded) throw new Error('VERIFICATION_FAILURE');
      return decoded;
    }
  }
  class AppStoreServerAPIClient {
    async getAllSubscriptionStatuses(originalTransactionId: string) {
      scripted.statusCalls.push(originalTransactionId);
      const response = scripted.statuses.get(originalTransactionId);
      if (!response) throw new Error('unexpected status call');
      return response;
    }
  }
  return { ...actual, SignedDataVerifier, AppStoreServerAPIClient };
});

import { Status } from '@apple/app-store-server-library';
import type { AppConfig } from '../src/config.js';
import { createAppleNotificationVerifier } from '../src/billing/apple-notification.js';
import {
  FirestoreEntitlementRepository,
  purchaseBindingKey,
  type FirestoreLike,
} from '../src/billing/entitlement-repository.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { testConfig } from './helpers.js';

const MONTHLY = 'app.oracly.premium.monthly';
const BUNDLE = 'app.oracly';
const DAY = 86_400_000;

/**
 * IOS-REL-06A — (b) runs as a Production service (Production notice,
 * Production status read): a Sandbox notice is no longer a Premium notice on
 * a non-isolated service. (a) keeps the Sandbox notification verifier.
 */
function appleConfig(environment: 'Production' | 'Sandbox' = 'Sandbox'): AppConfig {
  return {
    ...testConfig(),
    appleBundleId: BUNDLE,
    appleAppAppleId: environment === 'Production' ? 1 : null,
    appleIssuerId: 'issuer',
    appleKeyId: 'key',
    applePrivateKey: 'pem',
    appleRootCertificates: [Buffer.from('cert')],
    applePreferEnvironment: environment,
    entitlementDurableRequired: true,
    // D-196: the approved emulator project; the client exists only for the
    // target the WP2 gate accepted (see gatedRoutes below).
    firebaseProjectId: 'demo-oracly',
    firestoreDatabaseId: '(default)',
    paidReadingCreditsRequired: false,
  } as AppConfig;
}

const GATE_EMULATOR_HOST = '127.0.0.1:8080';

/**
 * D-196 (WP2 + WP3): a fresh module graph per test (one target per process,
 * no reset). With `gate` the WP2 startup gate accepts the emulator target
 * before the routes are imported; without it no durable client can exist.
 */
const GATE_KEYS = ['APP_ENV', 'K_SERVICE', 'CLOUD_RUN_JOB', 'FIREBASE_PROJECT_ID', 'FIRESTORE_DATABASE_ID', 'FIRESTORE_EMULATOR_HOST', 'GOOGLE_CLOUD_UNIVERSE_DOMAIN'] as const;
const GATE_ENV: Record<string, string> = {
  APP_ENV: 'development',
  FIREBASE_PROJECT_ID: 'demo-oracly',
  FIRESTORE_DATABASE_ID: '(default)',
  FIRESTORE_EMULATOR_HOST: GATE_EMULATOR_HOST,
};
const savedGateEnv: Record<string, string | undefined> = {};
for (const key of GATE_KEYS) savedGateEnv[key] = process.env[key];

async function gatedRoutes(gate: boolean) {
  vi.resetModules();
  for (const key of GATE_KEYS) {
    if (GATE_ENV[key] === undefined) delete process.env[key];
    else process.env[key] = GATE_ENV[key];
  }
  if (gate) {
    // D-197: the real startup path — process.env read by the gate's reader,
    // frozen config, one-shot registration in this module graph.
    const startupGate = await import('../src/firestore-target-startup-gate.js');
    startupGate.assertFirestoreStartupTarget({
      snapshot: startupGate.readFirestoreEnvSnapshot(process.env),
      config: Object.freeze(appleConfig()),
      recheck: startupGate.readFirestoreEnvSnapshot(process.env),
    });
    expect(startupGate.acceptedFirestoreTarget()).not.toBeNull();
  }
  return import('../src/routes/fortune-pack-notifications.js');
}

function queryable(store: MemoryDocumentStore): FirestoreLike {
  return {
    runTransaction: (fn) => store.runTransaction(fn),
    collection: (name: string) => ({
      ...store.collection(name),
      where: (field: string, _op: string, value: unknown) => ({
        limit: (n: number) => ({
          get: async () => ({
            docs: [...store.docs.entries()]
              .filter(([path, data]) => path.startsWith(`${name}/`) && data[field] === value)
              .slice(0, n)
              .map(([path, data]) => ({ id: path.slice(name.length + 1), data: () => ({ ...data }) })),
          }),
        }),
      }),
    }),
  } as unknown as FirestoreLike;
}

function scriptNotice(
  payload: string,
  type: string,
  tx: Record<string, unknown>,
  environment: 'Production' | 'Sandbox' = 'Sandbox',
) {
  scripted.notifications.set(payload, {
    notificationUUID: `uuid-${payload}`,
    notificationType: type,
    signedDate: Date.now(),
    data: { signedTransactionInfo: `${payload}-tx`, environment },
  });
  scripted.transactions.set(`${payload}-tx`, tx);
}

afterEach(() => {
  scripted.firestore = null;
  scripted.notifications.clear();
  scripted.transactions.clear();
  scripted.statuses.clear();
  scripted.statusCalls.length = 0;
  scripted.firestoreCalls.length = 0;
  for (const key of GATE_KEYS) {
    if (savedGateEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedGateEnv[key];
  }
});

describe('RP-02a (a) createAppleNotificationVerifier reads the original transaction id', () => {
  it('verified transaction → notice carries originalTransactionId and transactionId', async () => {
    scriptNotice('good', 'REFUND', {
      bundleId: BUNDLE, productId: MONTHLY, transactionId: 'tx-renewal-2', originalTransactionId: 'orig-a',
      environment: 'Sandbox', revocationDate: 1_700_000_000_000, signedDate: 1_700_000_000_500,
    });
    const verify = createAppleNotificationVerifier(appleConfig());
    const result = await verify('good');
    expect(result).toEqual({
      ok: true,
      notice: {
        notificationUUID: 'uuid-good',
        notificationType: 'REFUND',
        bundleId: BUNDLE,
        environment: 'Sandbox',
        productId: MONTHLY,
        transactionId: 'tx-renewal-2',
        originalTransactionId: 'orig-a',
        revocationDate: 1_700_000_000_000,
        appAccountToken: null,
        signedDate: 1_700_000_000_500,
      },
    });
  });

  it('no originalTransactionId in the verified transaction → null (never the notice body)', async () => {
    scriptNotice('no-orig', 'REFUND', {
      bundleId: BUNDLE, productId: MONTHLY, transactionId: 'tx-1', environment: 'Sandbox', signedDate: 1,
    });
    const result = await createAppleNotificationVerifier(appleConfig())('no-orig');
    expect(result.ok && result.notice.originalTransactionId).toBeNull();
  });

  it('unverifiable payload → signature_invalid; other bundle → bundle_mismatch', async () => {
    const verify = createAppleNotificationVerifier(appleConfig());
    expect(await verify('forged')).toEqual({ ok: false, reason: 'signature_invalid' });
    scriptNotice('other-bundle', 'REFUND', {
      bundleId: 'com.other.app', productId: MONTHLY, transactionId: 't', originalTransactionId: 'o', environment: 'Sandbox',
    });
    expect(await verify('other-bundle')).toEqual({ ok: false, reason: 'bundle_mismatch' });
  });
});

describe('RP-02a (b) default route wiring (no reflectApplePremium option)', () => {
  async function wiredApp(gate = true) {
    const { registerFortunePackNotificationRoutes } = await gatedRoutes(gate);
    const app = Fastify();
    await registerFortunePackNotificationRoutes(app, appleConfig('Production'), {
      ledger: null,
      sharedWindowStore: new MemorySharedWindowStore(),
    });
    await app.ready();
    return app;
  }

  it('REFUND → default repository + App Store read → binding inactive (200)', async () => {
    const store = new MemoryDocumentStore();
    scripted.firestore = queryable(store);
    const repo = new FirestoreEntitlementRepository(queryable(store));
    const owner = keyOf('wired-ios');
    expect(await repo.claim(purchaseBindingKey('ios', 'client-jws'), owner, {
      platform: 'ios',
      productId: MONTHLY,
      appleOriginalTransactionId: 'orig-wired',
      entitlement: { status: 'active', expiryAtMs: Date.now() + 20 * DAY, verifiedAtMs: Date.now() - 60_000, kind: 'subscription' },
    })).toBe('claimed');
    scriptNotice('wired', 'REFUND', {
      bundleId: BUNDLE, productId: MONTHLY, transactionId: 'tx-w', originalTransactionId: 'orig-wired',
      environment: 'Production', revocationDate: Date.now(), signedDate: Date.now(),
    }, 'Production');
    scripted.statuses.set('orig-wired', {
      data: [{ lastTransactions: [{ status: Status.REVOKED, signedTransactionInfo: 'status-jws' }] }],
    });
    scripted.transactions.set('status-jws', {
      bundleId: BUNDLE, productId: MONTHLY, revocationDate: Date.now() - 1_000, purchaseDate: Date.now() - 10 * DAY,
    });
    const app = await wiredApp();
    const response = await app.inject().post('/v1/billing/fortune-packs/notifications/apple')
      .payload({ signedPayload: 'wired' }).end();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'reflected', reason: 'premium_recorded' });
    expect(scripted.statusCalls).toEqual(['orig-wired']);
    expect(await repo.peekBinding(purchaseBindingKey('ios', 'client-jws'))).toMatchObject({ identityKey: owner, status: 'inactive' });
    // D-196: the default repository's client came from the gate-accepted target only.
    expect(scripted.firestoreCalls).toEqual([{ projectId: 'demo-oracly', databaseId: '(default)' }]);
    await app.close();
  });

  it('D-196 / D-197: no gate registration → default repository fails closed (503 premium_retry_binding_lookup_unavailable): no SDK constructor, binding untouched, no Apple status read', async () => {
    const store = new MemoryDocumentStore();
    scripted.firestore = queryable(store);
    const repo = new FirestoreEntitlementRepository(queryable(store));
    const owner = keyOf('wired-ios-nogate');
    expect(await repo.claim(purchaseBindingKey('ios', 'client-jws-ng'), owner, {
      platform: 'ios',
      productId: MONTHLY,
      appleOriginalTransactionId: 'orig-nogate',
      entitlement: { status: 'active', expiryAtMs: Date.now() + 20 * DAY, verifiedAtMs: Date.now() - 60_000, kind: 'subscription' },
    })).toBe('claimed');
    scriptNotice('nogate', 'REFUND', {
      bundleId: BUNDLE, productId: MONTHLY, transactionId: 'tx-ng', originalTransactionId: 'orig-nogate',
      environment: 'Production', revocationDate: Date.now(), signedDate: Date.now(),
    }, 'Production');
    const app = await wiredApp(false);
    const response = await app.inject().post('/v1/billing/fortune-packs/notifications/apple')
      .payload({ signedPayload: 'nogate' }).end();
    // FailClosedEntitlementRepository has no findAppleBindings →
    // premium-status-reflect.ts:174-175 retry 'binding_lookup_unavailable' →
    // fortune-pack-notifications.ts:262-263 → 503 (redelivery), fixed body.
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'pending', reason: 'premium_retry_binding_lookup_unavailable' });
    expect(scripted.statusCalls).toEqual([]);
    expect(scripted.firestoreCalls).toEqual([]);
    expect(await repo.peekBinding(purchaseBindingKey('ios', 'client-jws-ng'))).toMatchObject({ identityKey: owner, status: 'active' });
    await app.close();
  });

  it('forged payload on the wired route → 401, no store or Apple call', async () => {
    const store = new MemoryDocumentStore();
    scripted.firestore = queryable(store);
    const app = await wiredApp();
    const response = await app.inject().post('/v1/billing/fortune-packs/notifications/apple')
      .payload({ signedPayload: 'forged' }).end();
    expect(response.statusCode).toBe(401);
    expect(scripted.statusCalls).toEqual([]);
    expect(store.docs.size).toBe(0);
    await app.close();
  });
});
