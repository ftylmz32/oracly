/**
 * D-206 b3 — AI spend accounting on the chat transport.
 *
 * - Empty / truncated replies with a valid usage block settle at real usage.
 * - Missing / invalid usage keeps the full reservation (never zero).
 * - Reasoning tokens are part of completion_tokens and are never added twice.
 * - A failed success-settle is retried once with the SAME value (idempotent),
 *   never closed a second time with null; if it fails again the hold stays open.
 * - The daily cap check is unchanged.
 *
 * Fake fetch + in-memory store only. No real provider call, no network.
 */
import { describe, expect, it } from 'vitest';
import { ErrorCode, ProxyError } from '../src/errors.js';
import { actualChatMicros, OpenAiTransport } from '../src/ai/openai-transport.js';
import {
  FirestoreSpendGuard,
  SPEND_CAP_REACHED,
  SPEND_RESERVATIONS_IN_FLIGHT,
  type SpendGuard,
} from '../src/ai/spend-guard.js';
import { quoteChat, quoteChatActual } from '../src/ai/spend-quote.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { OpenAiFetch } from '../src/types.js';
import { testConfig } from './helpers.js';

const DAY = new Date('2026-12-06T12:00:00Z');
const MODEL = 'gpt-4o';
const MESSAGES = [{ role: 'user' as const, content: 'hi' }];
const CAP = 5_000_000;

function ceiling(): number {
  const quote = quoteChat(MODEL, MESSAGES);
  if (!('ceilingMicros' in quote)) throw new Error('unpriced_in_test');
  return quote.ceilingMicros;
}

/** 1000 input at 2.5/M + 200 output at 10/M = 2500 + 2000 micros. */
const ACTUAL = 4_500;
const USAGE = { prompt_tokens: 1_000, completion_tokens: 200 };

function ledger(cap = CAP) {
  const store = new MemoryDocumentStore();
  const guard = new FirestoreSpendGuard(store, cap, false, () => DAY);
  const day = () => {
    const data = store.read('aiSpendDays/2026-12-06').data();
    return {
      total: (data?.totalMicros as number | undefined) ?? 0,
      held: (data?.heldMicros as number | undefined) ?? 0,
    };
  };
  const holds = () =>
    [...store.docs.entries()].filter(([k]) => k.startsWith('aiSpendHolds/')).map(([, v]) => v);
  return { store, guard, day, holds };
}

type SettleCall = { key: string; actualMicros: number | null };

/** Records every settle; optionally fails the first N settles before delegating. */
function spy(inner: SpendGuard, failSettles = 0) {
  const settles: SettleCall[] = [];
  let failures = failSettles;
  const guard: SpendGuard = {
    reserve: (input) => inner.reserve(input),
    settle: async (input) => {
      settles.push({ ...input });
      if (failures > 0) {
        failures -= 1;
        throw new Error('firestore_transient');
      }
      await inner.settle(input);
    },
  };
  return { guard, settles };
}

function chatFetch(body: unknown, raw?: string): { fetchImpl: OpenAiFetch; calls: () => number } {
  let calls = 0;
  const fetchImpl: OpenAiFetch = async () => {
    calls += 1;
    return new Response(raw ?? JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  return { fetchImpl, calls: () => calls };
}

const OMIT = Symbol('omit-usage');

function reply(content: string, finish = 'stop', usage: unknown = USAGE) {
  return { choices: [{ finish_reason: finish, message: { content } }], ...(usage === OMIT ? {} : { usage }) };
}

async function caught(promise: Promise<unknown>): Promise<ProxyError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(ProxyError);
    return error as ProxyError;
  }
  throw new Error('expected a ProxyError');
}

function complete(transport: OpenAiTransport) {
  return transport.complete({ model: MODEL, messages: MESSAGES, reservationKey: 'd206' });
}

describe('D-206 b3 chat spend accounting', () => {
  it('1 — normal reply with valid usage settles once at the real cost', async () => {
    const l = ledger();
    const s = spy(l.guard);
    const ai = chatFetch(reply('merhaba'));
    await expect(complete(new OpenAiTransport(testConfig(), ai.fetchImpl, s.guard))).resolves.toBe('merhaba');
    expect(quoteChatActual(MODEL, 1_000, 200)).toBe(ACTUAL);
    expect(s.settles.map((c) => c.actualMicros)).toEqual([ACTUAL]);
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
    expect(l.holds().map((h) => [h.status, h.countedMicros])).toEqual([['settled', ACTUAL]]);
  });

  it('2 — empty content with valid usage settles at real usage; caller still gets empty_provider_content', async () => {
    const l = ledger();
    const s = spy(l.guard);
    const ai = chatFetch(reply(''));
    const error = await caught(complete(new OpenAiTransport(testConfig(), ai.fetchImpl, s.guard)));
    expect(error.code).toBe(ErrorCode.invalidResponse);
    expect(error.details).toEqual({ stage: 'empty_provider_content' });
    expect(s.settles.map((c) => c.actualMicros)).toEqual([ACTUAL]);
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
  });

  it('3 — finish_reason=length with valid usage settles at real usage; caller still gets provider_truncated', async () => {
    const l = ledger();
    const s = spy(l.guard);
    // 'hi' is 2 chars; the quote counts one token per char, so 1 real token fits.
    const truncated = { prompt_tokens: 1, completion_tokens: 16_384 };
    const ai = chatFetch(reply('', 'length', truncated));
    const error = await caught(complete(new OpenAiTransport(testConfig(), ai.fetchImpl, s.guard)));
    expect(error.code).toBe(ErrorCode.invalidResponse);
    expect(error.details).toEqual({ stage: 'provider_truncated' });
    const expected = quoteChatActual(MODEL, 1, 16_384)!;
    expect(s.settles.map((c) => c.actualMicros)).toEqual([expected]);
    expect(l.day()).toEqual({ total: expected, held: 0 });
    expect(expected).toBeLessThanOrEqual(ceiling());
  });

  it('3b — real usage above the reservation is recorded as-is (never clamped down to the ceiling)', async () => {
    // Prompt tokens above the 1-token-per-char estimate (e.g. message/schema
    // overhead on a tiny prompt) make the real cost exceed the reservation.
    const l = ledger();
    const ai = chatFetch(reply('', 'length', { prompt_tokens: 1_000, completion_tokens: 16_384 }));
    await caught(complete(new OpenAiTransport(testConfig(), ai.fetchImpl, l.guard)));
    const real = quoteChatActual(MODEL, 1_000, 16_384)!;
    expect(real).toBeGreaterThan(ceiling());
    expect(l.day()).toEqual({ total: real, held: 0 });
  });

  it('4 — missing, non-numeric, negative, fractional or overflowing usage keeps the full ceiling (never zero)', async () => {
    const bad: Array<{ usage?: unknown; raw?: string }> = [
      { usage: OMIT },
      { usage: null },
      { usage: {} },
      { usage: { prompt_tokens: '1000', completion_tokens: 200 } },
      { usage: { prompt_tokens: 1_000, completion_tokens: -1 } },
      { usage: { prompt_tokens: -5, completion_tokens: 200 } },
      { usage: { prompt_tokens: 1.5, completion_tokens: 200 } },
      { raw: '{"choices":[{"finish_reason":"stop","message":{"content":"ok"}}],"usage":{"prompt_tokens":1e400,"completion_tokens":200}}' },
    ];
    for (const row of bad) {
      for (const content of ['ok', '']) {
        const l = ledger();
        const s = spy(l.guard);
        const ai = row.raw
          ? chatFetch(null, content ? row.raw : row.raw.replace('"content":"ok"', '"content":""'))
          : chatFetch(reply(content, 'stop', row.usage));
        const run = complete(new OpenAiTransport(testConfig(), ai.fetchImpl, s.guard));
        if (content) await expect(run).resolves.toBe('ok');
        else await expect(run).rejects.toMatchObject({ code: ErrorCode.invalidResponse });
        expect(s.settles.map((c) => c.actualMicros)).toEqual([null]);
        expect(l.day()).toEqual({ total: ceiling(), held: 0 });
      }
    }
    expect(actualChatMicros(MODEL, { prompt_tokens: Number.NaN, completion_tokens: 1 })).toBeNull();
    expect(actualChatMicros(MODEL, { prompt_tokens: Number.POSITIVE_INFINITY, completion_tokens: 1 })).toBeNull();
    expect(actualChatMicros('not-a-priced-model', USAGE)).toBeNull();
  });

  it('5 — reasoning tokens are inside completion_tokens and are never charged twice', async () => {
    const withBreakdown = {
      ...USAGE,
      completion_tokens_details: { reasoning_tokens: 150 },
      prompt_tokens_details: { cached_tokens: 0 },
    };
    expect(actualChatMicros(MODEL, withBreakdown)).toBe(ACTUAL);
    expect(actualChatMicros(MODEL, { ...USAGE, completion_tokens_details: null })).toBe(ACTUAL);
    // A breakdown bigger than its own total is inconsistent: unknown -> ceiling.
    expect(actualChatMicros(MODEL, { ...USAGE, completion_tokens_details: { reasoning_tokens: 201 } })).toBeNull();
    expect(actualChatMicros(MODEL, { ...USAGE, completion_tokens_details: { reasoning_tokens: -1 } })).toBeNull();
    const l = ledger();
    const ai = chatFetch(reply('tamam', 'stop', withBreakdown));
    await complete(new OpenAiTransport(testConfig(), ai.fetchImpl, l.guard));
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
  });

  it('6 — a transient success-settle failure is retried once with the same value, never with null', async () => {
    const l = ledger();
    const s = spy(l.guard, 1);
    const ai = chatFetch(reply('merhaba'));
    const error = await caught(complete(new OpenAiTransport(testConfig(), ai.fetchImpl, s.guard)));
    // Caller-visible result of a failed ledger write is unchanged (pre-D-206 behaviour).
    expect(error.code).toBe(ErrorCode.providerError);
    expect(ai.calls()).toBe(1);
    expect(s.settles.map((c) => c.actualMicros)).toEqual([ACTUAL, ACTUAL]);
    expect(new Set(s.settles.map((c) => c.key)).size).toBe(1);
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
    expect(l.holds().map((h) => [h.status, h.countedMicros])).toEqual([['settled', ACTUAL]]);
  });

  it('7 — if the retry fails too the hold stays open with its full ceiling counted (not uncontrolled)', async () => {
    const l = ledger(ceiling() + 1_000);
    const s = spy(l.guard, 2);
    const ai = chatFetch(reply('merhaba'));
    await caught(complete(new OpenAiTransport(testConfig(), ai.fetchImpl, s.guard)));
    expect(s.settles.map((c) => c.actualMicros)).toEqual([ACTUAL, ACTUAL]);
    expect(l.day()).toEqual({ total: ceiling(), held: ceiling() });
    expect(l.holds().map((h) => h.status)).toEqual(['held']);
    // The open hold still blocks new spend; nothing reaches the provider.
    const next = chatFetch(reply('x'));
    const refused = await caught(complete(new OpenAiTransport(testConfig(), next.fetchImpl, l.guard)));
    expect(refused.code).toBe(ErrorCode.spendGuard);
    expect(refused.details?.spendGuardReason).toBe(SPEND_RESERVATIONS_IN_FLIGHT);
    expect(next.calls()).toBe(0);
  });

  it('8 — repeated settles of one hold record the spend once', async () => {
    const l = ledger();
    await l.guard.reserve({ key: 'one', ceilingMicros: 100_000 });
    await l.guard.settle({ key: 'one', actualMicros: ACTUAL });
    await l.guard.settle({ key: 'one', actualMicros: ACTUAL });
    await l.guard.settle({ key: 'one', actualMicros: null });
    await l.guard.settle({ key: 'one', actualMicros: 0 });
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
    // Empty reply: catch settles once; no second settle after a settled hold.
    const s = spy(l.guard);
    await caught(complete(new OpenAiTransport(testConfig(), chatFetch(reply('')).fetchImpl, s.guard)));
    expect(s.settles).toHaveLength(1);
  });

  it('9 — non-finite settle values keep the ceiling and can never reset the day total', async () => {
    for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1]) {
      const l = ledger();
      await l.guard.reserve({ key: 'x', ceilingMicros: 70_000 });
      await l.guard.settle({ key: 'x', actualMicros: bad });
      expect(l.day()).toEqual({ total: 70_000, held: 0 });
    }
  });

  it('10 — the daily cap is unchanged: settled real spend still closes the day', async () => {
    const l = ledger(ceiling() + 1_000);
    const first = chatFetch(reply('bir'));
    await complete(new OpenAiTransport(testConfig(), first.fetchImpl, l.guard));
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
    const second = chatFetch(reply('iki'));
    const refused = await caught(complete(new OpenAiTransport(testConfig(), second.fetchImpl, l.guard)));
    expect(refused.code).toBe(ErrorCode.spendGuard);
    expect(refused.details?.spendGuardReason).toBe(SPEND_CAP_REACHED);
    expect(second.calls()).toBe(0);
    expect(l.day()).toEqual({ total: ACTUAL, held: 0 });
  });

  it('11 — provider failures without a usage block keep the ceiling with a single null settle', async () => {
    const l = ledger();
    const s = spy(l.guard);
    const fetchImpl: OpenAiFetch = async () =>
      new Response(JSON.stringify({ error: { message: 'boom' } }), { status: 500 });
    const error = await caught(complete(new OpenAiTransport(testConfig(), fetchImpl, s.guard)));
    expect(error.code).toBe(ErrorCode.providerError);
    expect(s.settles.map((c) => c.actualMicros)).toEqual([null]);
    expect(l.day()).toEqual({ total: ceiling(), held: 0 });
  });

  it('12 — caller-visible result is identical with and without the spend guard', async () => {
    for (const [content, finish] of [['merhaba', 'stop'], ['', 'stop'], ['', 'length']] as const) {
      const outcome = async (spend: SpendGuard | null) => {
        try {
          return { ok: await complete(new OpenAiTransport(testConfig(), chatFetch(reply(content, finish)).fetchImpl, spend)) };
        } catch (error) {
          const e = error as ProxyError;
          return { code: e.code, status: e.httpStatus, details: e.details };
        }
      };
      expect(await outcome(ledger().guard)).toEqual(await outcome(null));
    }
  });
});
