/**
 * Paid route uses the ledger only when one is injected.
 * No provider call. Production stays closed when the flag is off.
 */
import { describe, expect, it } from 'vitest';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import type { ServerClock } from '../src/reading/clock.js';
import {
  StaticAppCheckVerifier,
  appCheckHeader,
  authHeader,
  signHs256,
  testApp,
  testConfig,
} from './helpers.js';

const SECRET = 'unit-test-jwt-secret';

class FixedClock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

function headers() {
  return {
    ...authHeader(signHs256(SECRET, { sub: 'user-a' })),
    ...appCheckHeader('good-token'),
  };
}

describe('paid reading route ledger', () => {
  it('stays closed when no ledger is injected', async () => {
    const app = await testApp(
      testConfig({ AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true' }),
      async () => {
        throw new Error('provider must not be called');
      },
      { appCheck: new StaticAppCheckVerifier('good-token') },
    );
    const res = await app.inject({
      method: 'POST',
      url: '/v1/reading-operations/paid',
      headers: headers(),
      payload: { readingType: 'palm', sourceRequestId: 'paid-closed-01' },
    });
    expect(res.statusCode).toBe(503);
    await app.close();
  });

  it('reserves one shared credit for coffee and refunds it without a provider call', async () => {
    const clock = new FixedClock(Date.parse('2026-11-09T00:00:00.000Z'));
    const store = new MemoryDocumentStore();
    const ledger = new FirestoreReadingCreditLedger(store, clock);
    const owner = identityKeyFromSubject('user-a');
    await ledger.grant({ ownerUserId: owner, units: 1, grantKey: 'fake-store-1' });
    const app = await testApp(
      testConfig({
        AI_JWT_SECRET: SECRET,
        AI_APP_CHECK_REQUIRED: 'true',
        ORACLY_PAID_READING_CREDITS: 'true',
      }),
      async () => {
        throw new Error('provider must not be called');
      },
      {
        appCheck: new StaticAppCheckVerifier('good-token'),
        readingOperationRepository: new FirestoreReadingOperationRepository(store),
        readingClock: clock,
        fortuneLedger: ledger,
      },
    );
    const created = await app.inject({
      method: 'POST',
      url: '/v1/reading-operations/paid',
      headers: headers(),
      payload: { readingType: 'coffee', sourceRequestId: 'paid-coffee-01', language: 'tr' },
    });
    expect(created.statusCode).toBe(200);
    expect(await ledger.availableCount(owner)).toBe(0);
    const operationId = created.json().data.operationId as string;
    await ledger.refund({ ownerUserId: owner, operationId });
    expect(await ledger.availableCount(owner)).toBe(1);
    const palm = await app.inject({
      method: 'POST',
      url: '/v1/reading-operations/paid',
      headers: headers(),
      payload: { readingType: 'palm', sourceRequestId: 'paid-palm-01' },
    });
    expect(palm.statusCode).toBe(200);
    expect(await ledger.availableCount(owner)).toBe(0);
    await app.close();
  });
});
