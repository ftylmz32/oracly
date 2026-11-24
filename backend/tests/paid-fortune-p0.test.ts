/**
 * Paid personal fortunes (single / 3 / 10 packs) — P0 2026-11-25.
 *
 *  - Turkish UI paid Coffee uses the three-photo V3 flow. A paid V3 operation
 *    must run on the worker that settles fortune credits, never on the pinned
 *    free-V3 revision (which predates the ledger). Free V3 stays pinned.
 *  - Purchased and store-review credits: no double debit, no lost credit,
 *    refund on failure, hold on an unknown provider outcome.
 *  - Review credits are separate from purchases, leave nothing behind once
 *    review access ends, and stop at 20 per account per Turkey day.
 *  - Luna voice is reachable for a reviewer and closes when access ends.
 *
 * No provider call is made here; the interpretation engine is not involved.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { contractFortunePackIds, FORTUNE_PACK_CONTRACT } from '../src/billing/fortune-pack-contract.js';
import { loadFortunePackCatalog } from '../src/billing/fortune-pack-catalog.js';
import { createFortunePackService } from '../src/billing/fortune-pack-service.js';
import type { FortunePackVerifier } from '../src/billing/fortune-pack-store.js';
import { identityKeyFromOpaqueToken, identityKeyFromSubject } from '../src/auth/identity.js';
import type { ServerClock } from '../src/reading/clock.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { MemoryStagedObjectStore } from '../src/reading/memory-staged-object-store.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { ReadingOperationService } from '../src/reading/operation-service.js';
import { ReadingFlow } from '../src/reading/reading-flow.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { CloudTasksReadingTaskScheduler } from '../src/reading/reading-task-scheduler.js';
import { InMemorySoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { provisionalWaitPolicy } from '../src/reading/wait-policy.js';
import { reviewAccessPolicy } from '../src/routes/review-access.js';
import { ReviewAccessRepository, reviewCodeHash } from '../src/review/review-access-repository.js';
import { ReviewAwarePremiumGuard } from '../src/review/review-aware-premium-guard.js';
import {
  StaticAppCheckVerifier,
  appCheckHeader,
  authHeader,
  chatBody,
  jsonResponse,
  signHs256,
  testApp,
  testConfig,
} from './helpers.js';

const SECRET = 'paid-fortune-p0-jwt-secret';
const DAY = 86_400_000;

class Clock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
}

const CODE = `P0-${randomBytes(16).toString('hex')}`;

async function world(env: Record<string, string> = {}) {
  const config = testConfig({
    AI_JWT_SECRET: SECRET,
    AI_APP_CHECK_REQUIRED: 'true',
    AI_RATE_LIMIT_MAX: '200',
    ORACLY_PAID_READING_CREDITS: 'true',
    ORACLY_COFFEE_V3_ENABLED: 'true',
    REVIEW_ACCESS_ENABLED: 'true',
    REVIEW_ACCESS_CODE_HASHES: reviewCodeHash(CODE),
    ...env,
  });
  const clock = new Clock(Date.parse('2026-11-25T09:00:00.000Z'));
  const store = new MemoryDocumentStore();
  const reviews = new ReviewAccessRepository(store, reviewAccessPolicy(config));
  const purchases = new InMemorySoulmateEntitlementGuard();
  const guard = new ReviewAwarePremiumGuard(purchases, reviews, config, clock);
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  const operationsRepo = new FirestoreReadingOperationRepository(store);
  const flow = new ReadingFlow(
    store,
    clock,
    new ReadingOperationService(operationsRepo, clock, provisionalWaitPolicy()),
    null,
    null,
    ledger,
  );
  const app = await testApp(
    config,
    async () => {
      throw new Error('no provider call');
    },
    {
      appCheck: new StaticAppCheckVerifier('good-token'),
      readingClock: clock,
      readingOperationRepository: operationsRepo,
      reviewAccessRepository: reviews,
      soulmateEntitlement: guard,
      fortuneLedger: ledger,
    },
  );
  const headers = (subject: string) => ({
    ...authHeader(signHs256(SECRET, { sub: subject })),
    ...appCheckHeader('good-token'),
  });
  const id = (subject: string) => identityKeyFromSubject(subject);
  let seq = 0;
  const createPaid = async (
    subject: string,
    kind: 'coffee-v3-tr' | 'coffee-v2-en' | 'palm' = 'coffee-v3-tr',
  ) => {
    seq += 1;
    // Stay inside the unchanged create-rate guard (10 per 15 minutes).
    clock.ms += 100_000;
    const payload =
      kind === 'palm'
        ? { readingType: 'palm', sourceRequestId: `p0-request-${seq}-${subject}`, language: 'tr' }
        : kind === 'coffee-v2-en'
          ? { readingType: 'coffee', sourceRequestId: `p0-request-${seq}-${subject}`, language: 'en' }
          : {
              readingType: 'coffee',
              sourceRequestId: `p0-request-${seq}-${subject}`,
              language: 'tr',
              intention: 'Aşk hayatım nasıl ilerleyecek?',
              coffeeInputContract: 'trusted_intention_v1',
              coffeeCaptureContract: 'three_view_v3',
            };
    const res = await app.inject({
      method: 'POST',
      url: '/v1/reading-operations/paid',
      headers: { ...headers(subject), 'content-type': 'application/json' },
      payload,
    });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const access = async (subject: string) => {
    const res = await app.inject({ method: 'GET', url: '/v1/billing/fortune-packs/access', headers: headers(subject) });
    return res.json() as { available: number; reserved: number; held: number };
  };
  /** What the worker does around the (untouched) interpretation engine. */
  const deliver = async (subject: string, operationId: string) => {
    const path = `readingOperations/${operationId}`;
    const doc = store.docs.get(path)!;
    store.docs.set(path, { ...doc, status: 'processing' });
    const resultId = `coffee_${operationId}`;
    store.docs.set(`readingOperationResults/${operationId}`, {
      ownerUserId: id(subject),
      operationId,
      readingType: doc.readingType,
      resultId: `${doc.readingType}_${operationId}`,
    });
    return flow.complete({ ownerUserId: id(subject), operationId, resultId: resultId.replace('coffee', String(doc.readingType)) });
  };
  const failReading = async (subject: string, operationId: string, creditOutcome?: 'unknown') => {
    const path = `readingOperations/${operationId}`;
    store.docs.set(path, { ...store.docs.get(path)!, status: 'processing' });
    return flow.failFinal({ ownerUserId: id(subject), operationId, failureCode: 'unavailable', creditOutcome });
  };
  const activateReview = (subject: string) =>
    reviews.activate({ identityKey: id(subject), codeHash: reviewCodeHash(CODE), nowMs: clock.ms, requestId: 'test' });
  const packService = () => {
    const verifier: FortunePackVerifier = {
      async verify(input) {
        return { kind: 'purchased', canonicalId: input.purchaseToken, productId: input.productId,
          storeAppId: 'app.oracly', externalAccountId: 'a'.repeat(64), alreadyFinished: false };
      },
      async finish() { return 'finished'; },
    };
    return createFortunePackService({ enabled: true, ledger, verifier,
      catalog: loadFortunePackCatalog(contractFortunePackIds(), { listed: true }),
      playPackageName: 'app.oracly', appleBundleId: null });
  };
  const creditState = async (operationId: string) => (await ledger.inspectByOperation(operationId))?.state ?? null;
  const docs = (collection: string) =>
    [...store.docs.entries()].filter(([p]) => p.startsWith(`${collection}/`)).map(([, d]) => d);
  return {
    app, config, clock, store, reviews, guard, ledger, flow, id,
    createPaid, access, deliver, failReading, activateReview, packService, creditState, docs,
  };
}

describe('paid Coffee V3 runs where its credit is settled (root cause)', () => {
  const pinnedConfig = testConfig({
    FIREBASE_PROJECT_ID: 'oracly-test',
    READING_TASK_QUEUE: 'reading-operations',
    READING_TASK_LOCATION: 'europe-west1',
    READING_TASK_TARGET_URL: 'https://stable.example/internal/reading-tasks/process',
    READING_TASK_AUDIENCE: 'https://stable.example',
    READING_TASK_PINNED_TARGET_URL: 'https://rc.example/internal/reading-tasks/process',
    READING_TASK_PINNED_AUDIENCE: 'https://rc.example',
    READING_TASK_SERVICE_ACCOUNT: 'runtime@oracly-test.iam.gserviceaccount.com',
  });
  const op = '0000000000000000000000000000000a';

  it('a paid V3 task goes to the settling worker; a free V3 task stays on the pinned revision', async () => {
    const request = vi.fn().mockResolvedValue({});
    const paidIds = new Set([op]);
    const scheduler = new CloudTasksReadingTaskScheduler(pinnedConfig, { request }, async (id) => paidIds.has(id));
    await scheduler.schedule({ operationId: op, atMs: 1, trigger: 'ready', route: 'coffee-v3' });
    await scheduler.schedule({ operationId: '0000000000000000000000000000000b', atMs: 1, trigger: 'ready', route: 'coffee-v3' });
    const [paid, free] = request.mock.calls.map((c) => c[0].data.task.httpRequest);
    expect(paid.url).toBe('https://stable.example/internal/reading-tasks/process');
    expect(paid.oidcToken.audience).toBe('https://stable.example');
    expect(free.url).toBe('https://rc.example/internal/reading-tasks/process');
    expect(free.oidcToken.audience).toBe('https://rc.example');
  });

  it('an unreadable ledger never sends a V3 task anywhere (fail closed)', async () => {
    const request = vi.fn().mockResolvedValue({});
    const scheduler = new CloudTasksReadingTaskScheduler(pinnedConfig, { request }, async () => {
      throw new Error('firestore down');
    });
    await expect(scheduler.schedule({ operationId: op, atMs: 1, trigger: 'ready', route: 'coffee-v3' }))
      .rejects.toThrow('reading_task_unavailable');
    expect(request).not.toHaveBeenCalled();
    // Non-V3 tasks never consult the ledger and are unchanged.
    await scheduler.schedule({ operationId: op, atMs: 1, trigger: 'ready' });
    expect(request.mock.calls[0]![0].data.task.httpRequest.url).toBe('https://stable.example/internal/reading-tasks/process');
  });

  it('Turkish UI: a buyer starts a paid three-photo V3 Coffee and the credit is reserved for it', async () => {
    const w = await world();
    await w.packService().fulfill({ ownerUserId: w.id('buyer'), platform: 'android',
      productId: FORTUNE_PACK_CONTRACT.single.productId, purchaseToken: 'tok-single', expectedAccountTag: 'a'.repeat(64) });
    const created = await w.createPaid('buyer', 'coffee-v3-tr');
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const opId = created.body.data.operationId as string;
    expect(await w.creditState(opId)).toBe('reserved');
    const stored = w.store.docs.get(`readingOperations/${opId}`)!;
    expect(stored.coffeeCaptureContract).toBe('three_view_v3');
    expect(stored.coffeeInputContract).toBe('trusted_intention_v1');
    await w.deliver('buyer', opId);
    expect(await w.creditState(opId)).toBe('consumed');
    await w.app.close();
  });

  it('without a credit a paid V3 Coffee is refused (402) and no operation is created', async () => {
    const w = await world();
    const res = await w.createPaid('no-credit', 'coffee-v3-tr');
    expect(res.status).toBe(402);
    expect(w.docs('readingOperations')).toHaveLength(0);
    await w.app.close();
  });

  it('reviewer: Turkish (V3) and English (V2) Coffee both open, plus Palm', async () => {
    const w = await world();
    await w.activateReview('reviewer');
    for (const kind of ['coffee-v3-tr', 'coffee-v2-en', 'palm'] as const) {
      const r = await w.createPaid('reviewer', kind);
      expect(r.status, `${kind} ${JSON.stringify(r.body)}`).toBe(200);
      await w.deliver('reviewer', r.body.data.operationId);
      expect(await w.creditState(r.body.data.operationId)).toBe('consumed');
    }
    await w.app.close();
  });
});

describe('fortune packs: purchase, no double debit, no lost credit, refunds', () => {
  for (const pack of Object.values(FORTUNE_PACK_CONTRACT)) {
    it(`${pack.units}-pack: units granted once, each reading debits exactly one credit`, async () => {
      const w = await world();
      const svc = w.packService();
      const req = { ownerUserId: w.id('buyer'), platform: 'android' as const, productId: pack.productId,
        purchaseToken: `tok-${pack.units}`, expectedAccountTag: 'a'.repeat(64) };
      expect((await svc.fulfill(req)).status).toBe('granted');
      expect((await svc.fulfill(req)).status).toBe('replayed');
      expect((await w.access('buyer')).available).toBe(pack.units);
      for (let i = 0; i < pack.units; i += 1) {
        const r = await w.createPaid('buyer', i % 2 === 0 ? 'coffee-v3-tr' : 'palm');
        expect(r.status).toBe(200);
        await w.deliver('buyer', r.body.data.operationId);
        // A repeated completion never debits again.
        await w.deliver('buyer', r.body.data.operationId);
        expect((await w.access('buyer')).available).toBe(pack.units - i - 1);
      }
      expect((await w.createPaid('buyer')).status).toBe(402);
      await w.app.close();
    });
  }

  it('a failed reading refunds its credit exactly once; an unknown outcome is held, not lost', async () => {
    const w = await world();
    await w.packService().fulfill({ ownerUserId: w.id('buyer'), platform: 'android',
      productId: FORTUNE_PACK_CONTRACT.triple.productId, purchaseToken: 'tok-3', expectedAccountTag: 'a'.repeat(64) });
    const failed = await w.createPaid('buyer', 'coffee-v3-tr');
    expect((await w.access('buyer')).available).toBe(2);
    await w.failReading('buyer', failed.body.data.operationId);
    expect((await w.access('buyer')).available).toBe(3);
    await w.failReading('buyer', failed.body.data.operationId);
    expect((await w.access('buyer')).available).toBe(3);

    const unknown = await w.createPaid('buyer', 'coffee-v3-tr');
    await w.failReading('buyer', unknown.body.data.operationId, 'unknown');
    const summary = await w.access('buyer');
    expect(summary).toMatchObject({ available: 2, held: 1 });
    expect(await w.creditState(unknown.body.data.operationId)).toBe('held_unknown');
    await w.app.close();
  });

  it('a replayed paid create (same sourceRequestId) never reserves a second credit', async () => {
    const w = await world();
    await w.packService().fulfill({ ownerUserId: w.id('buyer'), platform: 'android',
      productId: FORTUNE_PACK_CONTRACT.triple.productId, purchaseToken: 'tok-r', expectedAccountTag: 'a'.repeat(64) });
    const body = { readingType: 'palm', sourceRequestId: 'same-request-1', language: 'tr' };
    const headers = { ...authHeader(signHs256(SECRET, { sub: 'buyer' })), ...appCheckHeader('good-token'), 'content-type': 'application/json' };
    const a = await w.app.inject({ method: 'POST', url: '/v1/reading-operations/paid', headers, payload: body });
    const b = await w.app.inject({ method: 'POST', url: '/v1/reading-operations/paid', headers, payload: body });
    expect(a.json().data.operationId).toBe(b.json().data.operationId);
    expect((await w.access('buyer')).available).toBe(2);
    await w.app.close();
  });
});

describe('paid readings give back their active slot (pre-existing defect, fixed)', () => {
  it('after a completed or failed paid reading the account is not stuck at the active cap', async () => {
    const w = await world();
    await w.packService().fulfill({ ownerUserId: w.id('buyer'), platform: 'android',
      productId: FORTUNE_PACK_CONTRACT.ten.productId, purchaseToken: 'tok-cap', expectedAccountTag: 'a'.repeat(64) });
    const activeCount = () =>
      [...w.store.docs.entries()].find(([p]) => p.startsWith('readingAdmission/'))?.[1].activeCount;
    const ok = await w.createPaid('buyer', 'palm');
    expect(activeCount()).toBe(1);
    await w.deliver('buyer', ok.body.data.operationId);
    expect(activeCount()).toBe(0);
    const bad = await w.createPaid('buyer', 'coffee-v3-tr');
    expect(activeCount()).toBe(1);
    await w.failReading('buyer', bad.body.data.operationId);
    expect(activeCount()).toBe(0);
    // Seven more paid readings in a row (the active cap is six) all start.
    for (let i = 0; i < 7; i += 1) {
      const r = await w.createPaid('buyer', 'palm');
      expect(r.status, `reading ${i + 1}`).toBe(200);
      await w.deliver('buyer', r.body.data.operationId);
    }
    expect((await w.access('buyer')).available).toBe(10 - 1 - 7);
    await w.app.close();
  });
});

describe('store-review credits: separate, ended with access, capped at 20 per day', () => {
  it('review credits are never purchase records and purchased credits never carry the review origin', async () => {
    const w = await world();
    await w.packService().fulfill({ ownerUserId: w.id('buyer'), platform: 'android',
      productId: FORTUNE_PACK_CONTRACT.single.productId, purchaseToken: 'tok-sep', expectedAccountTag: 'a'.repeat(64) });
    await w.activateReview('reviewer');
    await w.access('reviewer');
    const credits = w.docs('readingCredits');
    const review = credits.filter((c) => c.origin === 'review_access');
    const bought = credits.filter((c) => c.origin !== 'review_access');
    expect(review).toHaveLength(1);
    expect(review[0]!.ownerUserId).toBe(w.id('reviewer'));
    expect(bought.every((c) => c.ownerUserId === w.id('buyer'))).toBe(true);
    const purchases = w.docs('readingCreditPurchases');
    expect(purchases.length).toBeGreaterThan(0);
    expect(purchases.every((p) => p.ownerUserId === w.id('buyer'))).toBe(true);
    expect(w.docs('readingCreditGrants').filter((g) => g.source === 'review_access')).toHaveLength(1);
    await w.app.close();
  });

  for (const ending of ['revoked', 'kill_switch', 'expired', 'code_retired'] as const) {
    it(`ended access (${ending}) leaves no free reading behind`, async () => {
      const w = await world();
      await w.activateReview('reviewer');
      expect((await w.access('reviewer')).available).toBe(1); // unused review credit
      if (ending === 'revoked') await w.reviews.revoke(w.id('reviewer'), w.clock.ms, 'test');
      if (ending === 'kill_switch') await w.reviews.setDisabled(true, w.clock.ms, 'operator');
      if (ending === 'expired') w.clock.ms += 31 * DAY;
      let app = w.app;
      if (ending === 'code_retired') {
        await w.app.close();
        const rotated = testConfig({
          AI_JWT_SECRET: SECRET, AI_APP_CHECK_REQUIRED: 'true', ORACLY_PAID_READING_CREDITS: 'true',
          REVIEW_ACCESS_ENABLED: 'true', REVIEW_ACCESS_CODE_HASHES: reviewCodeHash(`other-${CODE}`),
        });
        const reviews = new ReviewAccessRepository(w.store, reviewAccessPolicy(rotated));
        app = await testApp(rotated, async () => { throw new Error('no provider'); }, {
          appCheck: new StaticAppCheckVerifier('good-token'),
          readingClock: w.clock,
          readingOperationRepository: new FirestoreReadingOperationRepository(w.store),
          reviewAccessRepository: reviews,
          soulmateEntitlement: new ReviewAwarePremiumGuard(new InMemorySoulmateEntitlementGuard(), reviews, rotated, w.clock),
          fortuneLedger: w.ledger,
        });
      }
      const res = await app.inject({
        method: 'POST', url: '/v1/reading-operations/paid',
        headers: { ...authHeader(signHs256(SECRET, { sub: 'reviewer' })), ...appCheckHeader('good-token'), 'content-type': 'application/json' },
        payload: { readingType: 'palm', sourceRequestId: `ended-${ending}`, language: 'tr' },
      });
      expect(res.statusCode).toBe(402);
      expect(await w.ledger.availableCount(w.id('reviewer'))).toBe(0);
      const leftover = w.docs('readingCredits').filter((c) => c.origin === 'review_access');
      expect(leftover.every((c) => c.state === 'revoked')).toBe(true);
      await app.close();
    });
  }

  it('purchased credits of a former reviewer survive the review sweep', async () => {
    const w = await world();
    await w.activateReview('both');
    await w.access('both'); // one review credit issued
    await w.packService().fulfill({ ownerUserId: w.id('both'), platform: 'android',
      productId: FORTUNE_PACK_CONTRACT.triple.productId, purchaseToken: 'tok-both', expectedAccountTag: 'a'.repeat(64) });
    await w.reviews.revoke(w.id('both'), w.clock.ms, 'test');
    expect((await w.access('both')).available).toBe(3);
    await w.app.close();
  });

  it('a reading in flight when access ends settles normally; a refund of it is swept', async () => {
    const w = await world();
    await w.activateReview('reviewer');
    const r = await w.createPaid('reviewer', 'palm');
    await w.reviews.revoke(w.id('reviewer'), w.clock.ms, 'test');
    await w.failReading('reviewer', r.body.data.operationId); // credit back to the pool
    expect((await w.access('reviewer')).available).toBe(0);
    expect((await w.createPaid('reviewer', 'palm')).status).toBe(402);
    await w.app.close();
  });

  it('the default daily limit is exactly 20 review readings per account, renewed the next Turkey day', async () => {
    const w = await world();
    await w.activateReview('reviewer');
    for (let i = 0; i < 20; i += 1) {
      const r = await w.createPaid('reviewer', i % 2 ? 'palm' : 'coffee-v3-tr');
      expect(r.status, `reading ${i + 1}`).toBe(200);
      await w.deliver('reviewer', r.body.data.operationId);
    }
    expect((await w.createPaid('reviewer', 'palm')).status).toBe(402);
    expect(w.docs('readingCreditGrants').filter((g) => g.source === 'review_access')).toHaveLength(20);
    // Turkey day boundary is 21:00 UTC (UTC+3).
    w.clock.ms = Date.parse('2026-11-25T21:00:01.000Z');
    expect((await w.createPaid('reviewer', 'palm')).status).toBe(200);
    await w.app.close();
  });

  it('another account is never capped or credited by a reviewer\'s use', async () => {
    const w = await world({ REVIEW_ACCESS_FORTUNE_DAILY_MAX: '1' });
    await w.activateReview('r1');
    await w.activateReview('r2');
    const a = await w.createPaid('r1', 'palm');
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    await w.deliver('r1', a.body.data.operationId);
    expect((await w.createPaid('r1', 'palm')).status).toBe(402);
    expect((await w.createPaid('r2', 'palm')).status).toBe(200);
    await w.app.close();
  });
});

describe('Luna voice (direct)', () => {
  function transport() {
    let calls = 0;
    const fetchImpl: typeof fetch = async (url) => {
      if (String(url).includes('/audio/speech')) {
        calls += 1;
        return new Response(Buffer.from('ID3fake-oracly-tts-audio-bytes-here!!'), {
          status: 200, headers: { 'content-type': 'audio/mpeg' },
        });
      }
      return jsonResponse({ choices: [{ message: { content: 'Sakin bir yansıma.' } }] });
    };
    return { fetchImpl, calls: () => calls };
  }
  const tts = (grant: string) => ({
    operation: 'tts',
    payload: { text: 'Bana uzun bir kehanet oku.', personality: 'gentle', voiceId: 'warm', speechSpeed: 'normal',
      language: 'tr', feature: 'luna', source: 'oracle', speechGrant: grant },
  });

  it('a reviewer chats with Luna and hears the reply; voice closes when review access ends; a normal user is refused', async () => {
    const config = testConfig({ AI_RATE_LIMIT_MAX: '100', REVIEW_ACCESS_ENABLED: 'true', REVIEW_ACCESS_CODE_HASHES: reviewCodeHash(CODE) });
    const store = new MemoryDocumentStore();
    const clock = new Clock(Date.UTC(2026, 10, 25, 9));
    const reviews = new ReviewAccessRepository(store, reviewAccessPolicy(config));
    const guard = new ReviewAwarePremiumGuard(new InMemorySoulmateEntitlementGuard(), reviews, config, clock);
    const spoken = transport();
    const app = await testApp(config, spoken.fetchImpl, {
      lunaAccessStore: store, speechGrantStore: store, speechObjectStore: new MemoryStagedObjectStore(),
      freeTextQuotaStore: store, soulmateEntitlement: guard, readingClock: clock,
    });
    const reviewerToken = 'reviewer-device-token';
    const reviewer = identityKeyFromOpaqueToken(reviewerToken);
    const post = (token: string, key: string, payload: unknown) =>
      app.inject({ method: 'POST', url: '/v1/ai/complete', headers: { ...authHeader(token), 'idempotency-key': key }, payload });

    // Normal user: Luna chat is Premium-only.
    const normal = await post('normal-device-token', 'p0-luna-normal-1', chatBody);
    expect(normal.statusCode).toBe(403);

    await reviews.activate({ identityKey: reviewer, codeHash: reviewCodeHash(CODE), nowMs: clock.ms, requestId: 't' });
    const chat = await post(reviewerToken, 'p0-luna-chat-1', chatBody);
    expect(chat.json().success, JSON.stringify(chat.json())).toBe(true);
    const grant = chat.json().data.speechGrant as string;
    expect(grant).toMatch(/^[a-f0-9]{32}$/);
    const heard = await post(reviewerToken, 'p0-luna-tts-1', tts(grant));
    expect(heard.json().success, JSON.stringify(heard.json())).toBe(true);
    expect(spoken.calls()).toBe(1);

    await reviews.revoke(reviewer, clock.ms, 'test');
    const after = await post(reviewerToken, 'p0-luna-tts-2', tts(grant));
    expect(after.statusCode).toBe(403);
    expect(after.json().error.code).toBe('premium_required');
    expect(spoken.calls()).toBe(1);
    await app.close();
  });
});
