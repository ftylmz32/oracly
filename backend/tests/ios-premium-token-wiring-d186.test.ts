/**
 * D-186 — iOS Premium single ownership: server.ts wiring of the Apple
 * appAccountToken provider into registerBillingRoutes.
 *
 * Checks, with the fortune pack flag OFF (paidReadingCreditsRequired=false):
 *  - buildServer passes a token provider to registerBillingRoutes,
 *  - two calls for the same account return the same UUID,
 *  - the UUID is the one the fortune pack ledger reads for that account
 *    (same document: readingCreditAccountTags / "apple-account\0" + owner),
 *  - without a store the provider is not passed (economy fails closed).
 *
 * Test seams only: `@google-cloud/firestore` is mocked so no real client can
 * be built, and the store is the in-memory MemoryDocumentStore. Fastify is
 * never listened on. No network, no credentials, no production. Not
 * production evidence.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@google-cloud/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@google-cloud/firestore')>();
  function Firestore() {
    throw new Error('d186_test_no_real_firestore');
  }
  return { ...actual, Firestore };
});

const captured = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../src/routes/billing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/routes/billing.js')>();
  return {
    ...actual,
    registerBillingRoutes: async (...args: Parameters<typeof actual.registerBillingRoutes>) => {
      captured.calls.push(args);
      return actual.registerBillingRoutes(...args);
    },
  };
});

import { buildServer } from '../src/server.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { systemClock } from '../src/reading/clock.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import { identityKeyFromSubject as keyOf } from '../src/auth/identity.js';
import { createFakePremiumAckTimer, testConfig, testOnlyNoReviewAccessRoutes } from './helpers.js';

type TokenFor = (identityKey: string) => Promise<string>;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Finds the provider wherever registerBillingRoutes receives it (options bag). */
function capturedTokenFor(): TokenFor | undefined {
  const args = captured.calls.at(-1) ?? [];
  for (const arg of args) {
    if (arg && typeof arg === 'object' && 'appleAccountTokenFor' in arg) {
      const fn = (arg as { appleAccountTokenFor?: unknown }).appleAccountTokenFor;
      if (typeof fn === 'function') return fn as TokenFor;
    }
  }
  return undefined;
}

async function build(store: MemoryDocumentStore | undefined) {
  const config = testConfig({ FIREBASE_PROJECT_ID: '', AI_JWKS_URL: '' });
  expect(config.paidReadingCreditsRequired).toBe(false);
  return buildServer({
    config,
    logger: false,
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    premiumAckTimer: createFakePremiumAckTimer().scheduler,
    registerReviewAccess: testOnlyNoReviewAccessRoutes,
    // D-186 — durable store for the Apple account token (index.ts passes
    // readingWiring.firestore). Spread so the test file itself stays
    // unchanged between the FAIL (before wiring) and PASS runs.
    ...({ appleAccountTokenStore: store } as object),
  });
}

afterEach(() => {
  captured.calls.length = 0;
});

describe('D-186 server wiring: Apple appAccountToken provider, fortune flag off', () => {
  it('passes a provider; same account → same UUID; same document as the fortune pack ledger', async () => {
    const store = new MemoryDocumentStore();
    const app = await build(store);
    const tokenFor = capturedTokenFor();
    expect(typeof tokenFor).toBe('function');
    const owner = keyOf('d186-owner');
    const first = await tokenFor!(owner);
    const second = await tokenFor!(owner);
    expect(first).toMatch(UUID);
    expect(second).toBe(first);
    const other = await tokenFor!(keyOf('d186-other'));
    expect(other).toMatch(UUID);
    expect(other).not.toBe(first);
    // Fortune pack path (ledger.ensureAppleAccountToken) on the same store
    // reads the same document and therefore the same UUID.
    const fortuneLedger = new FirestoreReadingCreditLedger(store, systemClock());
    expect(await fortuneLedger.ensureAppleAccountToken(owner)).toBe(first);
    await app.close();
  });

  it('no store → no provider is passed (billing fails closed)', async () => {
    const app = await build(undefined);
    expect(captured.calls.length).toBeGreaterThan(0);
    expect(capturedTokenFor()).toBeUndefined();
    await app.close();
  });
});
