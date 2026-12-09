/**
 * D-224 L3 — Luna chat spend reservation vs the locked-env daily cap.
 *
 * D-224 pinned the defect (service.chat sent no max_completion_tokens, so quoteChat reserved the
 * gpt-5.6-sol 128_000-token maximum ≈ 2.56 USD and a 2nd concurrent chat was refused under the
 * 5 USD locked-env cap). D-225 fixed it deliberately: Luna chat now sends max_completion_tokens
 * = LUNA_CHAT_OUTPUT_TOKEN_CEILING (2_000) and the reservation is quoted from that same value.
 * These expectations were updated on purpose and are not looser: the reservation must equal the
 * 2_000-token quote, two concurrent chats must fit, and the daily cap must still refuse.
 * In-memory store and a fake provider only (no network, no real AI call).
 */
import { describe, expect, it } from 'vitest';
import { AiProxyService, LUNA_CHAT_OUTPUT_TOKEN_CEILING } from '../src/ai/service.js';
import { FirestoreSpendGuard, SPEND_CAP_REACHED } from '../src/ai/spend-guard.js';
import { quoteChat } from '../src/ai/spend-quote.js';
import { validateAiBody } from '../src/ai/validate-request.js';
import { ErrorCode, ProxyError } from '../src/errors.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { OpenAiFetch, OpenAiMessage } from '../src/types.js';
import { testConfig } from './helpers-core.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const DAY_DOC = 'aiSpendDays/2026-12-07';
const LOCKED_DEFAULT_CAP = 5_000_000;

type Deferred = { release: () => void; promise: Promise<void> };
function deferred(): Deferred {
  let release!: () => void;
  const promise = new Promise<void>((done) => {
    release = done;
  });
  return { release, promise };
}

function providerReply(text: string): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: text } }],
      usage: { prompt_tokens: 900, completion_tokens: 120 },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function harness(opts: { orModel: string | null; gateFirst?: boolean }) {
  const store = new MemoryDocumentStore();
  const guard = new FirestoreSpendGuard(store, LOCKED_DEFAULT_CAP, false, () => NOW);
  const bodies: Record<string, unknown>[] = [];
  const gate = deferred();
  const firstSeen = deferred();
  let calls = 0;
  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    calls += 1;
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    if (opts.gateFirst && calls === 1) {
      firstSeen.release();
      await gate.promise;
    }
    return providerReply('Buradayım; birlikte bakalım.');
  }) as unknown as OpenAiFetch;
  const config = testConfig(opts.orModel ? { OPENAI_OR_MODEL: opts.orModel } : {});
  const service = new AiProxyService(config, fetchImpl, null, guard);
  const chat = (n: number) =>
    service.handle(
      validateAiBody({ operation: 'chat', payload: { userMessage: `Merhaba Luna, bugün nasılım? (${n})` } }),
      undefined,
      { identity: `uid-${n}`, parentKey: `chat-op-${n}` },
    );
  return { store, bodies, gate, firstSeen, chat, providerCalls: () => calls };
}

async function spendError(p: Promise<unknown>): Promise<ProxyError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof ProxyError) return error;
    throw error;
  }
  throw new Error('expected a spend_guard refusal');
}

describe('D-224 L3 Luna chat spend ceiling (in-memory guard, fake provider) — D-225 fixed', () => {
  it('locked env default daily cap is 5 USD (config default)', () => {
    expect(testConfig({ APP_ENV: 'production' }).aiDailySpendCapMicros).toBe(LOCKED_DEFAULT_CAP);
    expect(testConfig().aiDailySpendCapMicros).toBeNull();
  });

  it('an uncapped gpt-5.6-sol quote still reserves the 128k maximum; the 2_000 Luna quote is 40_000 output micros', () => {
    const q = quoteChat('gpt-5.6-sol', [{ role: 'user', content: 'x' }]);
    expect(q).toEqual({ ceilingMicros: 4 + 2_560_000 });
    const gpt4o = quoteChat('gpt-4o', [{ role: 'user', content: 'x' }]);
    expect(gpt4o).toEqual({ ceilingMicros: 3 + 163_840 });
    expect(LUNA_CHAT_OUTPUT_TOKEN_CEILING).toBe(2_000);
    expect(quoteChat('gpt-5.6-sol', [{ role: 'user', content: 'x' }], LUNA_CHAT_OUTPUT_TOKEN_CEILING))
      .toEqual({ ceilingMicros: 4 + 40_000 });
  });

  it('service.chat on gpt-5.6-sol sends max_completion_tokens 2000; reservation = 2_000 quote; a 2nd concurrent chat is accepted', async () => {
    const h = harness({ orModel: 'gpt-5.6-sol', gateFirst: true });
    const first = h.chat(1);
    await h.firstSeen.promise;
    expect(h.bodies[0]?.model).toBe('gpt-5.6-sol');
    expect(h.bodies[0]?.max_completion_tokens).toBe(2_000);
    const expected = quoteChat('gpt-5.6-sol', h.bodies[0]!.messages as OpenAiMessage[], 2_000);
    if (!('ceilingMicros' in expected)) throw new Error('unpriced');
    expect(expected.ceilingMicros).toBeLessThan(LOCKED_DEFAULT_CAP / 2);
    const day = h.store.docs.get(DAY_DOC) as { heldMicros: number };
    expect(day.heldMicros).toBe(expected.ceilingMicros);

    // The second chat no longer gets spend_guard 503 while the first is in flight.
    await expect(h.chat(2)).resolves.toEqual({ text: 'Buradayım; birlikte bakalım.' });
    expect(h.providerCalls()).toBe(2);

    h.gate.release();
    await expect(first).resolves.toEqual({ text: 'Buradayım; birlikte bakalım.' });
    const settled = h.store.docs.get(DAY_DOC) as { heldMicros: number };
    expect(settled.heldMicros).toBe(0);
  });

  it('after ~2.45 USD settled spend a gpt-5.6-sol Luna chat still fits; near the cap it is refused (cap_reached)', async () => {
    const sol = harness({ orModel: 'gpt-5.6-sol' });
    sol.store.docs.set(DAY_DOC, { totalMicros: 2_450_000, heldMicros: 0, capMicros: LOCKED_DEFAULT_CAP });
    await expect(sol.chat(1)).resolves.toEqual({ text: 'Buradayım; birlikte bakalım.' });
    expect(sol.bodies[0]?.max_completion_tokens).toBe(2_000);

    const full = harness({ orModel: 'gpt-5.6-sol' });
    full.store.docs.set(DAY_DOC, { totalMicros: 4_990_000, heldMicros: 0, capMicros: LOCKED_DEFAULT_CAP });
    const refused = await spendError(full.chat(1));
    expect(refused.code).toBe(ErrorCode.spendGuard);
    expect(refused.httpStatus).toBe(503);
    expect(refused.details?.spendGuardReason).toBe(SPEND_CAP_REACHED);
    expect(full.providerCalls()).toBe(0);

    const gpt4o = harness({ orModel: null });
    gpt4o.store.docs.set(DAY_DOC, { totalMicros: 2_450_000, heldMicros: 0, capMicros: LOCKED_DEFAULT_CAP });
    await expect(gpt4o.chat(1)).resolves.toEqual({ text: 'Buradayım; birlikte bakalım.' });
    expect(gpt4o.bodies[0]?.model).toBe('gpt-4o');
    expect(gpt4o.bodies[0]?.max_completion_tokens).toBe(2_000);
  });
});
