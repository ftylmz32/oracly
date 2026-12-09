/**
 * ENERJI-E-01B / Work package B — AI spend reservation keys.
 *
 * Rule under test: every REAL provider HTTP attempt gets its own reservation
 * key, stable for that attempt (reserve + settle reuse it, idempotent); a
 * technical repeat of the same request (replay cache) never reaches the
 * provider and never adds a reservation. `aiSpendDays/<UTC day>.totalMicros`
 * is checked numerically in every case.
 *
 * Fake fetch + in-memory store only. No real provider call, no network.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildServer } from '../src/server.js';
import { AiProxyService } from '../src/ai/service.js';
import { validateAiBody } from '../src/ai/validate-request.js';
import { requestOpenAiSpeech } from '../src/ai/openai-speech.js';
import { quoteImage, quoteSpeech } from '../src/ai/spend-quote.js';
import {
  createClosedSpendGuard,
  FirestoreSpendGuard,
  type SpendGuard,
} from '../src/ai/spend-guard.js';
import { resetSoulmateUniquenessIndex } from '../src/ai/soulmate-uniqueness-index.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { MemorySharedWindowStore } from '../src/rate-limit/shared-window-store.js';
import { FirestoreResponseReplayRepository } from '../src/middleware/response-replay-repository.js';
import type { FirestoreLike } from '../src/billing/entitlement-repository.js';
import type { OpenAiFetch } from '../src/types.js';
import { authHeader, soulmateBody, testConfig, testOnlyNoReviewAccessRoutes, TINY_PNG_B64 } from './helpers.js';

const DAY1 = new Date('2026-11-30T23:59:00Z');
const DAY2 = new Date('2026-12-01T00:01:00Z');
const CAP = 5_000_000;
const MP3 = Buffer.from('ID3fake-voice-audio-bytes-for-test!!');
const PNG = Buffer.from(TINY_PNG_B64, 'base64');

type Seen = { url: string; model?: string; prompt?: string; input?: string };

/** Fake OpenAI: each image call returns DIFFERENT valid PNG bytes unless forced. */
function fakeOpenAi(opts: {
  imageStatus?: (n: number) => number;
  imageBytes?: (n: number) => Buffer;
  imageThrow?: (n: number) => Error | null;
  speechStatus?: (model: string) => number;
  delayMs?: number;
} = {}) {
  const seen: Seen[] = [];
  let images = 0;
  const fetchImpl: OpenAiFetch = async (url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, string>;
    seen.push({ url: String(url), model: body.model, prompt: body.prompt, input: body.input });
    if (opts.delayMs) await new Promise((done) => setTimeout(done, opts.delayMs));
    if (String(url).includes('/images/generations')) {
      images += 1;
      const thrown = opts.imageThrow?.(images);
      if (thrown) throw thrown;
      const status = opts.imageStatus?.(images) ?? 200;
      if (status !== 200) {
        return new Response(JSON.stringify({ error: { message: 'x' } }), { status });
      }
      const bytes = opts.imageBytes?.(images) ?? Buffer.concat([PNG, Buffer.from(`run-${images}-${Math.random()}`)]);
      return new Response(JSON.stringify({ data: [{ b64_json: bytes.toString('base64') }] }), {
        status: 200, headers: { 'content-type': 'application/json' },
      });
    }
    if (String(url).includes('/audio/speech')) {
      const status = opts.speechStatus?.(body.model ?? '') ?? 200;
      if (status !== 200) return new Response('nope', { status });
      return new Response(MP3, { status: 200, headers: { 'content-type': 'audio/mpeg' } });
    }
    throw new Error(`unexpected_url:${String(url)}`);
  };
  return { fetchImpl, seen, imageCalls: () => seen.filter((s) => s.url.includes('/images/')) };
}

function ledger(cap = CAP, at: { now: Date } = { now: DAY1 }) {
  const store = new MemoryDocumentStore();
  const guard = new FirestoreSpendGuard(store, cap, false, () => at.now);
  const day = (d: Date = at.now) => {
    const data = store.read(`aiSpendDays/${d.toISOString().slice(0, 10)}`).data();
    return {
      total: (data?.totalMicros as number | undefined) ?? 0,
      held: (data?.heldMicros as number | undefined) ?? 0,
    };
  };
  const holds = () => [...store.docs.entries()].filter(([k]) => k.startsWith('aiSpendHolds/')).map(([, v]) => v);
  return { store, guard, day, holds, at };
}

function imageCeiling(prompt: string | undefined): number {
  const config = testConfig();
  const quote = quoteImage(config.openaiImageModel, config.openaiImageSize, config.openaiImageQuality, (prompt ?? '').length);
  if (!('ceilingMicros' in quote)) throw new Error('image_unpriced_in_test_config');
  return quote.ceilingMicros;
}

function sumImageCeilings(seen: Seen[]): number {
  return seen.filter((s) => s.url.includes('/images/')).reduce((acc, s) => acc + imageCeiling(s.prompt), 0);
}

function speechCeiling(input: string | undefined): number {
  const quote = quoteSpeech('tts-1-hd', (input ?? '').length);
  if (!('ceilingMicros' in quote)) throw new Error('tts_unpriced');
  return quote.ceilingMicros;
}

function soulmateRequest(name = 'Elif') {
  return validateAiBody({ ...soulmateBody, payload: { ...soulmateBody.payload, name } });
}

function ttsRequest(text = 'Sakin bir yansima, nefesini yavaslat.') {
  return validateAiBody({ operation: 'tts', payload: { text, personality: 'direct', language: 'tr' } });
}

function service(fetchImpl: OpenAiFetch, spend: SpendGuard | null) {
  return new AiProxyService(testConfig(), fetchImpl, null, spend);
}

async function routeApp(fetchImpl: OpenAiFetch, spend: SpendGuard | null) {
  return buildServer({
    config: testConfig(),
    fetchImpl,
    logger: false,
    sharedWindowStore: new MemorySharedWindowStore(),
    responseReplayRepository: new FirestoreResponseReplayRepository(new MemoryDocumentStore()),
    spendGuard: spend,
    registerReviewAccess: testOnlyNoReviewAccessRoutes,
  });
}

beforeEach(() => {
  resetSoulmateUniquenessIndex();
});

describe('E-01B soulmate image reservations', () => {
  it('1 — first soulmate image of an account is counted once against the cap', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    await service(ai.fetchImpl, l.guard).handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'req-1' });
    expect(ai.imageCalls()).toHaveLength(1);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
    expect(l.day().total).toBeGreaterThan(0);
    expect(l.holds()).toHaveLength(1);
  });

  it('2 — every later image of the same account is counted (2nd, 3rd request)', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, l.guard);
    for (const key of ['req-1', 'req-2', 'req-3']) {
      await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: key });
    }
    expect(ai.imageCalls()).toHaveLength(3);
    expect(l.holds()).toHaveLength(3);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
  });

  it('3 — anonymous (no identity) separate requests are counted separately', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, l.guard);
    await svc.handle(soulmateRequest('Elif'), undefined);
    await svc.handle(soulmateRequest('Deniz'), undefined);
    expect(ai.imageCalls()).toHaveLength(2);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
  });

  it('4 — different accounts are each counted', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, l.guard);
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'p-a' });
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-b', parentKey: 'p-b' });
    expect(ai.imageCalls()).toHaveLength(2);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
  });

  it('5a — the same request id sent again replays the cached body: provider called once, counted once', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const app = await routeApp(ai.fetchImpl, l.guard);
    const headers = { ...authHeader(), 'idempotency-key': 'soulmate-op-0001-abcdef' };
    const first = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers, payload: soulmateBody });
    const again = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers, payload: soulmateBody });
    expect(first.statusCode).toBe(200);
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual(first.json());
    expect(ai.imageCalls()).toHaveLength(1);
    expect(l.holds()).toHaveLength(1);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
    await app.close();
  });

  it('5b — the same request id re-run after a failed attempt is a NEW provider call and is counted again', async () => {
    const l = ledger();
    const ai = fakeOpenAi({ imageStatus: (n) => (n === 1 ? 500 : 200) });
    const app = await routeApp(ai.fetchImpl, l.guard);
    const headers = { ...authHeader(), 'idempotency-key': 'soulmate-op-0002-abcdef' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-11-30T10:00:00Z'));
      const failed = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers, payload: soulmateBody });
      expect(failed.json().success).toBe(false);
      // Past the 8 s soulmate duplicate window; the abandoned replay claim lets the key run again.
      vi.setSystemTime(new Date('2026-11-30T10:00:09Z'));
      const retried = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers, payload: soulmateBody });
      expect(retried.statusCode).toBe(200);
    } finally {
      vi.useRealTimers();
    }
    expect(ai.imageCalls()).toHaveLength(2);
    expect(l.holds()).toHaveLength(2);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
    await app.close();
  });

  it('5c — durable worker re-run with the same operation parentKey is a new provider call and is counted', async () => {
    const l = ledger();
    const ai = fakeOpenAi({ imageStatus: (n) => (n === 1 ? 429 : 200) });
    const svc = service(ai.fetchImpl, l.guard);
    const ctx = { identity: 'uid-a', parentKey: 'reading-operation:op-0001' };
    await expect(svc.handle(soulmateRequest(), undefined, ctx)).rejects.toMatchObject({ code: 'rate_limited' });
    await svc.handle(soulmateRequest(), undefined, ctx);
    expect(ai.imageCalls()).toHaveLength(2);
    expect(l.holds()).toHaveLength(2);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
  });

  it('6 — a collision inside one request makes a 2nd real image call; both are counted', async () => {
    const l = ledger();
    // Account A owns PNG; account B first receives the same PNG (collision), then new bytes.
    const ai = fakeOpenAi({ imageBytes: (n) => (n <= 2 ? PNG : Buffer.concat([PNG, Buffer.from(`b-${n}`)])) });
    const svc = service(ai.fetchImpl, l.guard);
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'p-a' });
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-b', parentKey: 'p-b' });
    expect(ai.imageCalls()).toHaveLength(3);
    expect(l.holds()).toHaveLength(3);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
  });

  it('7 — concurrent requests of the same account are each counted', async () => {
    const l = ledger();
    const ai = fakeOpenAi({ delayMs: 5 });
    const svc = service(ai.fetchImpl, l.guard);
    await Promise.all([
      svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'c-1' }),
      svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'c-2' }),
      svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'c-1' }),
    ]);
    expect(ai.imageCalls()).toHaveLength(3);
    expect(l.holds()).toHaveLength(3);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
  });

  it('8 — a new UTC day counts the same account again on the new day', async () => {
    const at = { now: DAY1 };
    const l = ledger(CAP, at);
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, l.guard);
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'd-1' });
    const day1 = l.day(DAY1).total;
    at.now = DAY2;
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'd-2' });
    expect(ai.imageCalls()).toHaveLength(2);
    expect(day1).toBe(imageCeiling(ai.imageCalls()[0]?.prompt));
    expect(l.day(DAY1).total).toBe(day1);
    expect(l.day(DAY2).total).toBe(imageCeiling(ai.imageCalls()[1]?.prompt));
  });

  it('9 — reaching the cap refuses with 503 spend_guard before any provider call', async () => {
    const l = ledger(100_000);
    const ai = fakeOpenAi();
    const app = await routeApp(ai.fetchImpl, l.guard);
    const res = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers: authHeader(), payload: soulmateBody });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe('spend_guard');
    expect(ai.seen).toHaveLength(0);
    expect(l.day().total).toBe(0);
    await app.close();
    // Cap filled by settled spend: the next image is refused too.
    const ceiling = imageCeiling('x'.repeat(10));
    const tight = ledger(ceiling * 2);
    const ai2 = fakeOpenAi();
    const svc = service(ai2.fetchImpl, tight.guard);
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 't-1' });
    const afterFirst = tight.day().total;
    await expect(svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 't-2' }))
      .rejects.toMatchObject({ code: 'spend_guard', httpStatus: 503 });
    expect(ai2.imageCalls()).toHaveLength(1);
    expect(tight.day().total).toBe(afterFirst);
  });

  it('10 — a failed provider call (HTTP 500) keeps its ceiling counted (settle with unknown actual)', async () => {
    const l = ledger();
    const ai = fakeOpenAi({ imageStatus: () => 500 });
    await expect(service(ai.fetchImpl, l.guard).handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'f-1' }))
      .rejects.toBeTruthy();
    expect(ai.imageCalls()).toHaveLength(1);
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
    expect(l.day().held).toBe(0);
    expect(l.holds().map((h) => h.status)).toEqual(['settled']);
  });

  it('11 — an unknown outcome (network error / lost settle) keeps the reserved ceiling', async () => {
    const l = ledger();
    const ai = fakeOpenAi({ imageThrow: () => new TypeError('socket hang up') });
    await expect(service(ai.fetchImpl, l.guard).handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'u-1' }))
      .rejects.toMatchObject({ code: 'network' });
    expect(l.day().total).toBe(sumImageCeilings(ai.seen));
    // Process dies between reserve and settle: the hold stays open and counted.
    await l.guard.reserve({ key: 'crash-before-settle', ceilingMicros: 123_000 });
    expect(l.day().total).toBe(sumImageCeilings(ai.seen) + 123_000);
    expect(l.day().held).toBe(123_000);
  });
});

describe('E-01B TTS reservations', () => {
  it('12a — the same text voiced again (same route-derived parentKey) is counted again', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, l.guard);
    await svc.handle(ttsRequest(), undefined, { identity: 'uid-a', parentKey: 'tts:samefingerprint' });
    await svc.handle(ttsRequest(), undefined, { identity: 'uid-a', parentKey: 'tts:samefingerprint' });
    expect(ai.seen.map((s) => s.model)).toEqual(['tts-1-hd', 'tts-1-hd']);
    expect(l.day().total).toBe(ai.seen.reduce((a, s) => a + speechCeiling(s.input), 0));
  });

  it('12b — no context (default prefix) and two users with the same text are each counted', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, l.guard);
    await svc.handle(ttsRequest(), undefined);
    await svc.handle(ttsRequest(), undefined);
    const app = await routeApp(ai.fetchImpl, l.guard);
    const body = { operation: 'tts', payload: { text: 'Sakin bir yansima, nefesini yavaslat.', personality: 'direct', language: 'tr' } };
    const r1 = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers: authHeader('user-one-token'), payload: body });
    const r2 = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers: authHeader('user-two-token'), payload: body });
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);
    expect(ai.seen).toHaveLength(4);
    expect(l.holds()).toHaveLength(4);
    expect(l.day().total).toBe(ai.seen.reduce((a, s) => a + speechCeiling(s.input), 0));
    await app.close();
  });

  it('12c — a technical repeat with the same Idempotency-Key is replayed: one provider call, counted once', async () => {
    const l = ledger();
    const ai = fakeOpenAi();
    const app = await routeApp(ai.fetchImpl, l.guard);
    const headers = { ...authHeader(), 'idempotency-key': 'tts-turn-0001-abcdef' };
    const body = { operation: 'tts', payload: { text: 'Bir kez soyle.', personality: 'direct', language: 'tr' } };
    const a = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers, payload: body });
    const b = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers, payload: body });
    expect(a.statusCode).toBe(200);
    expect(b.json()).toEqual(a.json());
    expect(ai.seen).toHaveLength(1);
    expect(l.day().total).toBe(speechCeiling(ai.seen[0]?.input));
    await app.close();
  });

  it('13 — every TTS path: guard ON (mini-TTS skipped, tts-1-hd counted) and guard OFF chain', async () => {
    const text = { text: 'Sakin bir yansima.', language: 'tr' };
    // Guard ON: RISK-TTS-MINI-SKIPPED — unpriced mini models are never sent nor reserved.
    const on = ledger();
    const okOn = fakeOpenAi();
    await requestOpenAiSpeech(testConfig(), okOn.fetchImpl, text, on.guard, 'speech:p');
    expect(okOn.seen.map((s) => s.model)).toEqual(['tts-1-hd']);
    expect(on.holds()).toHaveLength(1);
    expect(on.day().total).toBe(speechCeiling(okOn.seen[0]?.input));
    // Guard ON, fallback fails (500): ceiling kept, provider_error.
    const onFail = ledger();
    const failOn = fakeOpenAi({ speechStatus: () => 500 });
    await expect(requestOpenAiSpeech(testConfig(), failOn.fetchImpl, text, onFail.guard, 'speech:p'))
      .rejects.toMatchObject({ code: 'provider_error' });
    expect(onFail.day().total).toBe(speechCeiling(failOn.seen[0]?.input));
    // Guard OFF: primary ok / primary fails -> secondary / both fail -> fallback.
    const primary = fakeOpenAi();
    await requestOpenAiSpeech(testConfig(), primary.fetchImpl, text, null);
    expect(primary.seen.map((s) => s.model)).toEqual(['gpt-4o-mini-tts-2025-12-15']);
    const secondary = fakeOpenAi({ speechStatus: (m) => (m === 'gpt-4o-mini-tts-2025-12-15' ? 500 : 200) });
    await requestOpenAiSpeech(testConfig(), secondary.fetchImpl, text, null);
    expect(secondary.seen.map((s) => s.model)).toEqual(['gpt-4o-mini-tts-2025-12-15', 'gpt-4o-mini-tts']);
    const fallback = fakeOpenAi({ speechStatus: (m) => (m === 'tts-1-hd' ? 200 : 500) });
    await requestOpenAiSpeech(testConfig(), fallback.fetchImpl, text, null);
    expect(fallback.seen.map((s) => s.model)).toEqual(['gpt-4o-mini-tts-2025-12-15', 'gpt-4o-mini-tts', 'tts-1-hd']);
    // Same prefix twice with guard ON: two real calls, two reservations.
    const twice = ledger();
    const twiceAi = fakeOpenAi();
    await requestOpenAiSpeech(testConfig(), twiceAi.fetchImpl, text, twice.guard, 'speech:same');
    await requestOpenAiSpeech(testConfig(), twiceAi.fetchImpl, text, twice.guard, 'speech:same');
    expect(twice.holds()).toHaveLength(2);
    expect(twice.day().total).toBe(2 * speechCeiling(twiceAi.seen[0]?.input));
  });
});

describe('E-01B key stability inside one attempt', () => {
  it('0 — reserve and settle of one provider attempt share one key; a technical re-reserve/re-settle counts once', async () => {
    const l = ledger();
    const reserved: string[] = [];
    const settled: string[] = [];
    const spy: SpendGuard = {
      reserve: async (input) => { reserved.push(input.key); await l.guard.reserve(input); },
      settle: async (input) => { settled.push(input.key); await l.guard.settle(input); },
    };
    const ai = fakeOpenAi();
    const svc = service(ai.fetchImpl, spy);
    await svc.handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'k-1' });
    await svc.handle(ttsRequest(), undefined, { identity: 'uid-a', parentKey: 'k-2' });
    expect(reserved).toHaveLength(ai.seen.length);
    expect(new Set(reserved).size).toBe(reserved.length);
    expect(settled).toEqual(reserved);
    const before = l.day().total;
    // Same attempt re-sent to the ledger (e.g. a retried transaction): no extra count.
    await l.guard.reserve({ key: reserved[0]!, ceilingMicros: 999_999 });
    await l.guard.settle({ key: reserved[0]!, actualMicros: null });
    expect(l.day().total).toBe(before);
  });
});

describe('E-01B ledger availability and environment', () => {
  it('14 — ledger unavailable: closed guard is 503 spend_guard; a failing store never reaches the provider', async () => {
    const ai = fakeOpenAi();
    const closed = createClosedSpendGuard();
    const app = await routeApp(ai.fetchImpl, closed);
    for (const payload of [
      soulmateBody,
      { operation: 'tts', payload: { text: 'Merhaba.', personality: 'direct', language: 'tr' } },
      { operation: 'chat', payload: { userMessage: 'merhaba' } },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/v1/ai/complete', headers: authHeader(), payload });
      expect(res.statusCode).toBe(503);
      expect(res.json().error.code).toBe('spend_guard');
    }
    expect(ai.seen).toHaveLength(0);
    await app.close();
    // Store present but erroring (Firestore down): reserve rejects, no provider call.
    const broken: FirestoreLike = {
      collection: new MemoryDocumentStore().collection.bind(new MemoryDocumentStore()),
      runTransaction: async () => { throw new Error('firestore_unavailable'); },
    } as unknown as FirestoreLike;
    const brokenGuard = new FirestoreSpendGuard(broken, CAP, false, () => DAY1);
    await expect(service(ai.fetchImpl, brokenGuard).handle(soulmateRequest(), undefined, { identity: 'uid-a', parentKey: 'b-1' }))
      .rejects.toThrow('firestore_unavailable');
    await expect(service(ai.fetchImpl, brokenGuard).handle(ttsRequest(), undefined, { identity: 'uid-a', parentKey: 'b-2' }))
      .rejects.toThrow('firestore_unavailable');
    expect(ai.seen).toHaveLength(0);
    const brokenApp = await routeApp(ai.fetchImpl, brokenGuard);
    const res = await brokenApp.inject({ method: 'POST', url: '/v1/ai/complete', headers: authHeader(), payload: soulmateBody });
    // Current contract: unknown error -> internal_error envelope (HTTP status recorded as-is).
    expect(res.json().success).toBe(false);
    expect(res.json().error.code).toBe('internal_error');
    expect(res.statusCode).toBe(200);
    expect(ai.seen).toHaveLength(0);
    await brokenApp.close();
  });

  it('15 — locked environments default to a 5_000_000 micro cap; unlocked defaults to none', () => {
    const base = { OPENAI_API_KEY: 'sk-test-server-only' };
    expect(loadConfig({ ...base, APP_ENV: 'development' }).aiDailySpendCapMicros).toBeNull();
    expect(loadConfig({ ...base, APP_ENV: 'development', AI_DAILY_SPEND_CAP_USD: '2' }).aiDailySpendCapMicros).toBe(2_000_000);
    for (const appEnv of ['production', 'staging']) {
      let config;
      try {
        config = loadConfig({ ...base, APP_ENV: appEnv });
      } catch (error) {
        throw new Error(`locked_config_failed:${appEnv}:${String(error)}`);
      }
      expect(config.aiDailySpendCapMicros).toBe(5_000_000);
      expect(config.aiSpendKillSwitch).toBe(false);
    }
  });
});
