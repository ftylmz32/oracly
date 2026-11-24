/**
 * Google Play / App Store reviewer access — permanent regression suite.
 *
 * Product rules (product owner, 2026-11-25; Google Play "App access"):
 *  - one code, reusable by any number of independent anonymous accounts and
 *    devices, valid after a reinstall and in every app version;
 *  - no code expiry; a per-account window may expire but the same code always
 *    renews it; locks caused by wrong codes never refuse the configured code;
 *  - a reviewer reaches every paid feature (Premium, Soulmate, Luna text and
 *    voice, single / 3 / 10 fortune packs, Deep Tarot) without paying or
 *    watching ads; normal users' paywalls, purchases and credits are unchanged;
 *  - per-account revocation, storage kill switch, env kill switch and code
 *    rotation all work.
 *
 * The real code is never in source: every test generates its own random code.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import type { ValidatedRequest } from '../src/ai/validate-request.js';
import { identityKeyFromSubject } from '../src/auth/identity.js';
import type { AppConfig } from '../src/config.js';
import type { ServerClock } from '../src/reading/clock.js';
import { admitLunaText } from '../src/reading/luna-premium-gate.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { FirestoreReadingOperationRepository } from '../src/reading/operation-repository.js';
import { FirestoreReadingCreditLedger } from '../src/reading/reading-credit-ledger.js';
import { denySoulmateWithoutPremium } from '../src/reading/soulmate-ai-route-gate.js';
import { InMemorySoulmateEntitlementGuard } from '../src/reading/soulmate-entitlement-guard.js';
import { admitDeepTarot } from '../src/reading/tarot-premium-gate.js';
import { reviewAccessPolicy } from '../src/routes/review-access.js';
import {
  REVIEW_ACCESS_MAX_TTL_MS,
  ReviewAccessRepository,
  normalizeReviewCode,
  reviewCodeHash,
} from '../src/review/review-access-repository.js';
import { ReviewAwarePremiumGuard } from '../src/review/review-aware-premium-guard.js';
import {
  StaticAppCheckVerifier,
  appCheckHeader,
  authHeader,
  signHs256,
  testApp,
  testConfig,
} from './helpers.js';

const SECRET = 'review-access-p0-jwt-secret';
const DAY = 86_400_000;

class Clock implements ServerClock {
  constructor(public ms: number) {}
  now(): Date {
    return new Date(this.ms);
  }
  advance(ms: number): void {
    this.ms += ms;
  }
}

function newCode(): string {
  // Same shape as the operator code (5 groups of 5), but random per test run.
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  const bytes = randomBytes(25);
  const chars = [...bytes].map((b) => alphabet[b % alphabet.length]);
  return [0, 5, 10, 15, 20].map((i) => chars.slice(i, i + 5).join('')).join('-');
}

const DEEP_TAROT = {
  operation: 'tarot_reading',
  cards: [{}, {}, {}],
} as unknown as ValidatedRequest;

async function world(
  options: {
    code?: string;
    env?: Record<string, string>;
    configuredHashes?: string[];
  } = {},
) {
  const code = options.code ?? newCode();
  const hashes = options.configuredHashes ?? [reviewCodeHash(code)];
  const config = testConfig({
    AI_JWT_SECRET: SECRET,
    AI_APP_CHECK_REQUIRED: 'true',
    AI_RATE_LIMIT_MAX: '100',
    REVIEW_ACCESS_ENABLED: 'true',
    REVIEW_ACCESS_CODE_HASHES: hashes.join(','),
    REVIEW_ACCESS_RATE_LIMIT_MAX: '100',
    ORACLY_PAID_READING_CREDITS: 'true',
    ...options.env,
  });
  const clock = new Clock(Date.parse('2026-11-25T09:00:00.000Z'));
  const store = new MemoryDocumentStore();
  const reviews = new ReviewAccessRepository(store, reviewAccessPolicy(config));
  const purchases = new InMemorySoulmateEntitlementGuard();
  const guard = new ReviewAwarePremiumGuard(purchases, reviews, config, clock);
  const ledger = new FirestoreReadingCreditLedger(store, clock);
  const app = await testApp(
    config,
    async () => {
      throw new Error('no provider call in reviewer access tests');
    },
    {
      appCheck: new StaticAppCheckVerifier('good-token'),
      readingClock: clock,
      readingOperationRepository: new FirestoreReadingOperationRepository(store),
      reviewAccessRepository: reviews,
      soulmateEntitlement: guard,
      fortuneLedger: ledger,
    },
  );
  const headers = (subject: string) => ({
    ...authHeader(signHs256(SECRET, { sub: subject })),
    ...appCheckHeader('good-token'),
  });
  const activate = async (subject: string, submitted = code) => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/review-access/activate',
      headers: { ...headers(subject), 'content-type': 'application/json' },
      payload: { code: submitted },
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const status = async (subject: string, query = '') => {
    const res = await app.inject({
      method: 'GET',
      url: `/v1/review-access/status${query}`,
      headers: headers(subject),
    });
    return { status: res.statusCode, body: res.json() as Record<string, unknown> };
  };
  const fortuneAccess = async (subject: string) => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/billing/fortune-packs/access',
      headers: headers(subject),
    });
    return res.json() as { available: number; reserved: number; held: number; creditsRequired: boolean };
  };
  let seq = 0;
  const paidReading = async (subject: string, readingType: 'coffee' | 'palm' = 'coffee') => {
    seq += 1;
    const res = await app.inject({
      method: 'POST',
      url: '/v1/reading-operations/paid',
      headers: { ...headers(subject), 'content-type': 'application/json' },
      payload: { readingType, sourceRequestId: `review-paid-${seq}-${subject}`, language: 'tr' },
    });
    return { status: res.statusCode, body: res.json() as Record<string, any> };
  };
  const id = (subject: string) => identityKeyFromSubject(subject);
  const premium = (subject: string) => guard.isPremiumActive(id(subject));
  const reviewer = (subject: string) => guard.isReviewAccessActive(id(subject));
  const deepTarot = (subject: string, cfg: AppConfig = config) =>
    admitDeepTarot({
      validated: DEEP_TAROT,
      identity: id(subject),
      idempotencyKey: null,
      config: cfg,
      guard,
      passes: undefined,
      nowMs: clock.ms,
    });
  return {
    app, code, config, clock, store, reviews, purchases, guard, ledger,
    activate, status, fortuneAccess, paidReading, id, premium, reviewer, deepTarot,
  };
}

function docsIn(store: MemoryDocumentStore, collection: string) {
  return [...store.docs.entries()].filter(([path]) => path.startsWith(`${collection}/`));
}

describe('reviewer access — one reusable code (Google Play App access)', () => {
  it('1. the same code activates two independent anonymous accounts', async () => {
    const w = await world();
    const a = await w.activate('anon-device-a');
    const b = await w.activate('anon-device-b');
    expect(a.status).toBe(200);
    expect(a.body.granted).toBe(true);
    expect(typeof a.body.expiresAtMs).toBe('number');
    expect(b.body.granted).toBe(true);
    expect(await w.premium('anon-device-a')).toBe(true);
    expect(await w.premium('anon-device-b')).toBe(true);
    expect((await w.status('anon-device-a')).body.active).toBe(true);
    expect((await w.status('anon-device-b')).body.active).toBe(true);
    expect(docsIn(w.store, 'reviewEntitlements')).toHaveLength(2);
    await w.app.close();
  });

  it('2. repeated activation is idempotent and keeps one grant per account', async () => {
    const w = await world();
    const first = await w.activate('anon-a');
    w.clock.advance(60_000);
    const second = await w.activate('anon-a');
    w.clock.advance(60_000);
    const third = await w.activate('anon-a');
    for (const r of [first, second, third]) expect(r.body.granted).toBe(true);
    expect(third.body.expiresAtMs as number).toBeGreaterThan(first.body.expiresAtMs as number);
    expect(docsIn(w.store, 'reviewEntitlements')).toHaveLength(1);
    expect(docsIn(w.store, 'reviewAccessCodeClaims')).toHaveLength(1);
    await w.app.close();
  });

  it('3. an expired account is renewed with the same code; an active one slides forward', async () => {
    const w = await world();
    const first = await w.activate('anon-a');
    const window = (first.body.expiresAtMs as number) - w.clock.ms;
    expect(window).toBe(30 * DAY);
    expect(window).toBeLessThanOrEqual(REVIEW_ACCESS_MAX_TTL_MS);

    // Sliding: past half of the window a status check renews it.
    w.clock.advance(20 * DAY);
    const renewed = await w.status('anon-a');
    expect(renewed.body.active).toBe(true);
    expect(renewed.body.expiresAtMs).toBe(w.clock.ms + 30 * DAY);

    // Not used for longer than the window: the grant expires...
    w.clock.advance(31 * DAY);
    const expired = await w.status('anon-a');
    expect(expired.body).toEqual({ active: false, expiresAtMs: null, reason: 'expired' });
    expect(await w.premium('anon-a')).toBe(false);
    // ...and the SAME code renews it.
    const again = await w.activate('anon-a');
    expect(again.body.granted).toBe(true);
    expect(await w.premium('anon-a')).toBe(true);
    await w.app.close();
  });

  it('4. a reinstall (new anonymous account) works with the same code, years later', async () => {
    const w = await world();
    expect((await w.activate('install-1')).body.granted).toBe(true);
    w.clock.advance(400 * DAY);
    expect((await w.activate('install-2-after-reinstall')).body.granted).toBe(true);
    expect(await w.premium('install-2-after-reinstall')).toBe(true);
    // The first install expired on its own; the same code brings it back too.
    expect(await w.premium('install-1')).toBe(false);
    expect((await w.activate('install-1')).body.granted).toBe(true);
    await w.app.close();
  });

  it('accepts the code regardless of case, spaces and hyphens', async () => {
    const w = await world();
    const loose = ` ${w.code.toLowerCase().replace(/-/g, ' ')} `;
    expect((await w.activate('anon-a', loose)).body.granted).toBe(true);
    expect((await w.activate('anon-b', w.code.replace(/-/g, ''))).body.granted).toBe(true);
    expect(normalizeReviewCode('ab-cd ef')).toBe('ABCDEF');
    await w.app.close();
  });
});

describe('reviewer access — every paid feature, without payment or ads', () => {
  it('5. Premium, Soulmate, Luna, Deep Tarot (Gem mode) and fortune packs open for a reviewer', async () => {
    const w = await world();
    await w.activate('reviewer');
    const identity = w.id('reviewer');

    expect(await w.premium('reviewer')).toBe(true);
    expect(await denySoulmateWithoutPremium({
      operation: 'soulmate_draw', identity, config: w.config, guard: w.guard,
    })).toBeNull();
    const luna = await admitLunaText({
      config: w.config, store: w.store, guard: w.guard,
      operation: 'chat', oracleKind: null, identity, idempotencyKey: null,
    });
    expect(luna).toEqual({ action: 'allow', freeHold: null });
    // Production runs Deep Tarot in legacy_gems mode: the reviewer reads by
    // membership, never through a Gem debit.
    expect(w.config.deepTarotAccessMode).toBe('legacy_gems');
    expect(await w.deepTarot('reviewer')).toEqual({ action: 'premium' });

    // Fortune packs: the access snapshot opens a personal fortune...
    const access = await w.fortuneAccess('reviewer');
    expect(access.creditsRequired).toBe(true);
    expect(access.available).toBe(1);
    // ...and the paid route reserves it like a purchased credit.
    const coffee = await w.paidReading('reviewer', 'coffee');
    expect(coffee.status).toBe(200);
    const opId = coffee.body.data.operationId as string;
    await w.ledger.consume({ ownerUserId: identity, operationId: opId });
    // After the reading, the next one (palm here) opens again.
    expect((await w.fortuneAccess('reviewer')).available).toBe(1);
    const palm = await w.paidReading('reviewer', 'palm');
    expect(palm.status).toBe(200);

    const grants = docsIn(w.store, 'readingCreditGrants').map(([, d]) => d);
    expect(grants.length).toBeGreaterThan(0);
    expect(grants.every((g) => g.source === 'review_access' && g.ownerUserId === identity)).toBe(true);
    await w.app.close();
  });

  it('the paid route issues the review credit even without a prior access check', async () => {
    const w = await world();
    await w.activate('reviewer');
    expect((await w.paidReading('reviewer')).status).toBe(200);
    await w.app.close();
  });

  it('review fortune credits stay within the per-account daily cost guard', async () => {
    const w = await world({ env: { REVIEW_ACCESS_FORTUNE_DAILY_MAX: '2' } });
    await w.activate('reviewer');
    const identity = w.id('reviewer');
    for (let i = 0; i < 2; i += 1) {
      const r = await w.paidReading('reviewer');
      expect(r.status).toBe(200);
      await w.ledger.consume({ ownerUserId: identity, operationId: r.body.data.operationId });
    }
    expect((await w.fortuneAccess('reviewer')).available).toBe(0);
    expect((await w.paidReading('reviewer')).status).toBe(402);
    w.clock.advance(DAY); // next Turkey day
    expect((await w.fortuneAccess('reviewer')).available).toBe(1);
    await w.app.close();
  });
});

describe('normal users are unchanged', () => {
  it('6. a normal user cannot pass any paywall', async () => {
    const w = await world();
    const identity = w.id('normal-user');
    expect(await w.premium('normal-user')).toBe(false);
    expect(await w.reviewer('normal-user')).toBe(false);
    expect(await denySoulmateWithoutPremium({
      operation: 'soulmate_draw', identity, config: w.config, guard: w.guard,
    })).toMatchObject({ status: 403 });
    const luna = await admitLunaText({
      config: w.config, store: w.store, guard: w.guard,
      operation: 'chat', oracleKind: null, identity, idempotencyKey: null,
    });
    expect(luna).toMatchObject({ action: 'reply', status: 403 });
    expect(await w.deepTarot('normal-user')).toEqual({ action: 'legacy' });
    expect((await w.fortuneAccess('normal-user')).available).toBe(0);
    expect((await w.paidReading('normal-user')).status).toBe(402);
    expect(docsIn(w.store, 'readingCreditGrants')).toHaveLength(0);
    await w.app.close();
  });

  it('7. a wrong code is refused, and locks never refuse the configured code', async () => {
    const w = await world({ env: { REVIEW_ACCESS_MAX_FAILURES: '3', REVIEW_ACCESS_GLOBAL_MAX_FAILURES_PER_HOUR: '5' } });
    const wrong = await w.activate('guesser', newCode());
    expect(wrong.body).toEqual({ granted: false, reason: 'invalid_code' });
    expect(await w.premium('guesser')).toBe(false);
    await w.activate('guesser', newCode());
    const locked = await w.activate('guesser', newCode());
    expect(locked.body).toEqual({ granted: false, reason: 'locked' });
    expect((await w.activate('guesser', newCode())).body.reason).toBe('locked');
    // Per-identity lock: the configured code still works for that account.
    expect((await w.activate('guesser')).body.granted).toBe(true);

    // Global lock (many accounts guessing): wrong codes are throttled for
    // everyone, the configured code still works for a brand-new account.
    for (const s of ['g1', 'g2']) await w.activate(s, newCode());
    expect((await w.activate('g3', newCode())).body.reason).toBe('locked');
    expect((await w.activate('fresh-reviewer')).body.granted).toBe(true);
    await w.app.close();
  });

  it('a previously shared code that is no longer configured is refused', async () => {
    const leaked = newCode();
    const w = await world();
    expect((await w.activate('someone', leaked)).body).toEqual({ granted: false, reason: 'invalid_code' });
    await w.app.close();
  });
});

describe('isolation, revocation and kill switches', () => {
  it('8. grants, status and review credits never cross accounts', async () => {
    const w = await world();
    await w.activate('account-a');
    expect(await w.premium('account-b')).toBe(false);
    expect((await w.status('account-b')).body).toEqual({ active: false, expiresAtMs: null, reason: 'none' });
    expect((await w.fortuneAccess('account-a')).available).toBe(1);
    expect((await w.fortuneAccess('account-b')).available).toBe(0);
    // No way to name another account on the status route.
    expect((await w.status('account-b', `?uid=${encodeURIComponent(w.id('account-a'))}`)).status).toBe(400);
    await w.app.close();
  });

  it('9a. per-account revocation is final for that account only', async () => {
    const w = await world();
    await w.activate('account-a');
    await w.activate('account-b');
    expect(await w.reviews.revoke(w.id('account-a'), w.clock.ms, 'test revoke')).toBe(true);
    expect(await w.premium('account-a')).toBe(false);
    expect((await w.status('account-a')).body.reason).toBe('revoked');
    expect((await w.activate('account-a')).body).toEqual({ granted: false, reason: 'revoked' });
    expect((await w.fortuneAccess('account-a')).available).toBe(0);
    expect(await w.premium('account-b')).toBe(true);
    await w.app.close();
  });

  it('9b. the storage kill switch stops every grant without a redeploy, and can be lifted', async () => {
    const w = await world();
    await w.activate('account-a');
    await w.reviews.setDisabled(true, w.clock.ms, 'operator');
    expect(await w.premium('account-a')).toBe(false);
    expect(await w.deepTarot('account-a')).toEqual({ action: 'legacy' });
    expect((await w.activate('account-b')).body).toEqual({ granted: false, reason: 'disabled' });
    expect((await w.fortuneAccess('account-a')).available).toBe(0);
    await w.reviews.setDisabled(false, w.clock.ms, 'operator');
    expect(await w.premium('account-a')).toBe(true);
    await w.app.close();
  });

  it('9c. the env kill switch (REVIEW_ACCESS_ENABLED=false) closes everything', async () => {
    const code = newCode();
    const on = await world({ code });
    await on.activate('account-a');
    await on.app.close();
    const off = await world({ code, env: { REVIEW_ACCESS_ENABLED: 'false' } });
    expect((await off.activate('account-a')).body).toEqual({ granted: false, reason: 'disabled' });
    expect((await off.status('account-a')).body.reason).toBe('disabled');
    expect(await off.premium('account-a')).toBe(false);
    expect((await off.fortuneAccess('account-a')).available).toBe(0);
    await off.app.close();
  });

  it('9d. rotating a compromised code ends every grant made with it', async () => {
    const oldCode = newCode();
    const newer = newCode();
    const before = await world({ code: oldCode });
    await before.activate('account-a');
    expect(await before.premium('account-a')).toBe(true);
    // Same storage, configuration now holds only the new code.
    const config = testConfig({
      AI_JWT_SECRET: SECRET,
      REVIEW_ACCESS_ENABLED: 'true',
      REVIEW_ACCESS_CODE_HASHES: reviewCodeHash(newer),
    });
    const rotated = new ReviewAccessRepository(before.store, reviewAccessPolicy(config));
    const status = await rotated.status(before.id('account-a'), before.clock.ms);
    expect(status).toEqual({ active: false, expiresAtMs: null, reason: 'code_retired' });
    await before.app.close();
  });
});

describe('existing purchases are preserved', () => {
  it('10. purchased Premium and purchased fortune credits are untouched', async () => {
    const w = await world();
    // A paying user: Premium from a verified purchase, 3 purchased credits.
    w.purchases.grant(w.id('payer'));
    await w.ledger.grant({ ownerUserId: w.id('payer'), units: 3, grantKey: 'store-tx-1' });
    expect(await w.premium('payer')).toBe(true);
    expect(await w.reviewer('payer')).toBe(false);
    expect((await w.fortuneAccess('payer')).available).toBe(3);
    // Review access being switched off never touches a purchase.
    await w.reviews.setDisabled(true, w.clock.ms, 'operator');
    expect(await w.premium('payer')).toBe(true);
    expect((await w.fortuneAccess('payer')).available).toBe(3);
    await w.reviews.setDisabled(false, w.clock.ms, 'operator');

    // A reviewer who also bought credits spends the purchased ones first; no
    // review credit is added while purchased credits remain.
    await w.ledger.grant({ ownerUserId: w.id('reviewer-buyer'), units: 1, grantKey: 'store-tx-2' });
    await w.activate('reviewer-buyer');
    expect((await w.fortuneAccess('reviewer-buyer')).available).toBe(1);
    const reviewGrants = docsIn(w.store, 'readingCreditGrants').filter(([, d]) => d.source === 'review_access');
    expect(reviewGrants).toHaveLength(0);
    await w.app.close();
  });
});

describe('11. client contract that every current and future app version relies on', () => {
  it('activate answers granted + a future expiresAtMs; status answers active + expiresAtMs', async () => {
    const w = await world();
    const a = await w.activate('client');
    expect(Object.keys(a.body).sort()).toEqual(['expiresAtMs', 'granted']);
    expect(a.body.expiresAtMs as number).toBeGreaterThan(w.clock.ms);
    const s = await w.status('client');
    expect(s.body).toEqual({ active: true, expiresAtMs: a.body.expiresAtMs });
    // Never a purchase-shaped answer.
    for (const key of ['productId', 'purchaseToken', 'status', 'entitlement']) {
      expect(a.body[key]).toBeUndefined();
    }
    await w.app.close();
  });

  it('defaults keep the code reusable with a 30-day sliding window', () => {
    const cfg = testConfig({});
    expect(cfg.reviewAccessTtlMs).toBe(30 * DAY);
    expect(cfg.reviewAccessEnabled).toBe(false); // off unless an operator enables it
    expect(cfg.reviewAccessFortuneDailyMax).toBe(20);
  });

  it('requires App Check and authentication like every protected route', async () => {
    const w = await world();
    const noAuth = await w.app.inject({
      method: 'POST', url: '/v1/review-access/activate',
      headers: { ...appCheckHeader('good-token'), 'content-type': 'application/json' },
      payload: { code: w.code },
    });
    expect(noAuth.statusCode).toBe(401);
    const noAppCheck = await w.app.inject({
      method: 'POST', url: '/v1/review-access/activate',
      headers: { ...authHeader(signHs256(SECRET, { sub: 'x' })), 'content-type': 'application/json' },
      payload: { code: w.code },
    });
    expect(noAppCheck.statusCode).toBe(401);
    await w.app.close();
  });
});
