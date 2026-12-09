/**
 * D-225 L3 — Luna chat token ceiling (max_completion_tokens 2_000) and its spend accounting.
 * In-memory spend store and a fake provider only: no network, no real AI call, no production.
 * This is a local contract check, not evidence that 2_000 tokens is enough in production.
 */
import { describe, expect, it } from 'vitest';
import { AiProxyService, LUNA_CHAT_OUTPUT_TOKEN_CEILING } from '../src/ai/service.js';
import { actualChatMicros, buildChatCompletionBody, OpenAiTransport } from '../src/ai/openai-transport.js';
import { FirestoreSpendGuard, SPEND_CAP_REACHED } from '../src/ai/spend-guard.js';
import { quoteChat } from '../src/ai/spend-quote.js';
import { validateAiBody } from '../src/ai/validate-request.js';
import { ErrorCode, ProxyError } from '../src/errors.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import type { OpenAiFetch, OpenAiMessage } from '../src/types.js';
import { testConfig } from './helpers-core.js';

const NOW = new Date('2026-12-07T12:00:00.000Z');
const DAY_DOC = 'aiSpendDays/2026-12-07';
const CAP = 5_000_000;
const SOL = 'gpt-5.6-sol';

type Reply = {
  content: unknown;
  finish: string;
  usage?: Record<string, unknown>;
};

function reply(r: Reply): Response {
  return new Response(
    JSON.stringify({
      choices: [{ finish_reason: r.finish, message: { content: r.content } }],
      ...(r.usage ? { usage: r.usage } : {}),
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

const OK: Reply = {
  content: 'Buradayım; birlikte bakalım.',
  finish: 'stop',
  usage: { prompt_tokens: 900, completion_tokens: 120 },
};

function harness(replies: Reply[], orModel: string | null = SOL) {
  const store = new MemoryDocumentStore();
  const guard = new FirestoreSpendGuard(store, CAP, false, () => NOW);
  const bodies: Record<string, unknown>[] = [];
  const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    return reply(replies[Math.min(bodies.length - 1, replies.length - 1)]!);
  }) as unknown as OpenAiFetch;
  const config = testConfig(orModel ? { OPENAI_OR_MODEL: orModel } : {});
  const service = new AiProxyService(config, fetchImpl, null, guard);
  const chat = (n = 1) =>
    service.handle(
      validateAiBody({ operation: 'chat', payload: { userMessage: `Luna, bugün içim sıkışık. (${n})` } }),
      undefined,
      { identity: `uid-${n}`, parentKey: `chat-op-${n}` },
    );
  const day = () => store.docs.get(DAY_DOC) as { totalMicros: number; heldMicros: number } | undefined;
  return { store, bodies, chat, day };
}

async function proxyError(p: Promise<unknown>): Promise<ProxyError> {
  try {
    await p;
  } catch (error) {
    if (error instanceof ProxyError) return error;
    throw error;
  }
  throw new Error('expected a ProxyError');
}

function ceilingOf(model: string, messages: unknown): number {
  const q = quoteChat(model, messages as OpenAiMessage[], LUNA_CHAT_OUTPUT_TOKEN_CEILING);
  if (!('ceilingMicros' in q)) throw new Error('unpriced');
  return q.ceilingMicros;
}

describe('D-225 Luna chat token ceiling', () => {
  it('request body carries max_completion_tokens 2000 (sol, reasoning none) and no internal flag', async () => {
    const h = harness([OK]);
    await h.chat();
    expect(LUNA_CHAT_OUTPUT_TOKEN_CEILING).toBe(2_000);
    expect(h.bodies).toHaveLength(1);
    expect(h.bodies[0]?.model).toBe(SOL);
    expect(h.bodies[0]?.max_completion_tokens).toBe(2_000);
    expect(h.bodies[0]?.reasoning_effort).toBe('none');
    expect(h.bodies[0]).not.toHaveProperty('temperature');
    expect(h.bodies[0]).not.toHaveProperty('rejectTruncated');
    expect(h.bodies[0]).not.toHaveProperty('max_tokens');
  });

  it('gpt-4o Luna chat also carries max_completion_tokens 2000 (temperature kept)', async () => {
    const h = harness([OK], null);
    await h.chat();
    expect(h.bodies[0]?.model).toBe('gpt-4o');
    expect(h.bodies[0]?.max_completion_tokens).toBe(2_000);
    expect(h.bodies[0]?.temperature).toBe(0.72);
  });

  it('body builder never serialises rejectTruncated', () => {
    const body = buildChatCompletionBody({
      model: SOL,
      messages: [{ role: 'user', content: 'x' }],
      reasoningEffort: 'none',
      maxCompletionTokens: 2_000,
      rejectTruncated: true,
    });
    expect(body).toEqual({
      model: SOL,
      messages: [{ role: 'user', content: 'x' }],
      reasoning_effort: 'none',
      max_completion_tokens: 2_000,
    });
  });

  it('reservation equals the quote at the same 2_000 limit sent to the provider', async () => {
    const h = harness([OK]);
    await h.chat();
    const ceiling = ceilingOf(SOL, h.bodies[0]!.messages);
    expect(ceiling).toBe(
      (h.bodies[0]!.messages as OpenAiMessage[]).reduce(
        (n, m) => n + (typeof m.content === 'string' ? m.content.length : 0),
        0,
      ) * 4 + 40_000,
    );
    expect(ceiling).toBeLessThan(CAP / 2);
  });

  it('two concurrent Luna chats both fit under the 5 USD cap', async () => {
    const store = new MemoryDocumentStore();
    const guard = new FirestoreSpendGuard(store, CAP, false, () => NOW);
    let release!: () => void;
    const gate = new Promise<void>((done) => {
      release = done;
    });
    let calls = 0;
    let heldWithTwoOpen = -1;
    const bodies: Record<string, unknown>[] = [];
    const fetchImpl = (async (_url: unknown, init?: { body?: unknown }) => {
      calls += 1;
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (calls === 2) {
        heldWithTwoOpen = (store.docs.get(DAY_DOC) as { heldMicros: number }).heldMicros;
        release();
      }
      await gate;
      return reply(OK);
    }) as unknown as OpenAiFetch;
    const service = new AiProxyService(testConfig({ OPENAI_OR_MODEL: SOL }), fetchImpl, null, guard);
    const run = (n: number) =>
      service.handle(
        validateAiBody({ operation: 'chat', payload: { userMessage: `Luna, eşzamanlı ${n}` } }),
        undefined,
        { identity: `uid-${n}`, parentKey: `chat-c-${n}` },
      );
    const results = await Promise.all([run(1), run(2)]);
    expect(results).toEqual([{ text: OK.content }, { text: OK.content }]);
    expect(calls).toBe(2);
    expect(heldWithTwoOpen).toBe(ceilingOf(SOL, bodies[0]!.messages) + ceilingOf(SOL, bodies[1]!.messages));
    expect(heldWithTwoOpen).toBeLessThanOrEqual(CAP);
    expect((store.docs.get(DAY_DOC) as { heldMicros: number }).heldMicros).toBe(0);
  });

  it('daily cap is still enforced (no loosening): settled spend near the cap refuses before any provider call', async () => {
    const h = harness([OK]);
    h.store.docs.set(DAY_DOC, { totalMicros: CAP - 30_000, heldMicros: 0, capMicros: CAP });
    const refused = await proxyError(h.chat());
    expect(refused.code).toBe(ErrorCode.spendGuard);
    expect(refused.httpStatus).toBe(503);
    expect(refused.details?.spendGuardReason).toBe(SPEND_CAP_REACHED);
    expect(h.bodies).toHaveLength(0);
  });

  it('finish_reason=length with partial text fails as provider_truncated, settles at real usage, one provider call', async () => {
    const usage = { prompt_tokens: 1_000, completion_tokens: 2_000 };
    const h = harness([{ content: 'Bugün içindeki o sıkışmanın', finish: 'length', usage }]);
    const error = await proxyError(h.chat());
    expect(error.code).toBe(ErrorCode.invalidResponse);
    expect(error.details?.stage).toBe('provider_truncated');
    expect(h.bodies).toHaveLength(1);
    expect(h.day()).toEqual(expect.objectContaining({
      totalMicros: actualChatMicros(SOL, usage),
      heldMicros: 0,
    }));
  });

  it('finish_reason=length with empty content fails as provider_truncated', async () => {
    const h = harness([{ content: '', finish: 'length', usage: { prompt_tokens: 800, completion_tokens: 2_000 } }]);
    const error = await proxyError(h.chat());
    expect(error.code).toBe(ErrorCode.invalidResponse);
    expect(error.details?.stage).toBe('provider_truncated');
    expect(h.bodies).toHaveLength(1);
  });

  it('empty content (stop) fails as invalid_response, never a successful chat', async () => {
    const h = harness([{ content: '   ', finish: 'stop', usage: { prompt_tokens: 800, completion_tokens: 0 } }]);
    const error = await proxyError(h.chat());
    expect(error.code).toBe(ErrorCode.invalidResponse);
    expect(h.bodies).toHaveLength(1);
  });

  it('truncation without usage keeps the full 2_000-token reservation counted', async () => {
    const h = harness([{ content: 'yarım', finish: 'length' }]);
    await proxyError(h.chat());
    const ceiling = ceilingOf(SOL, h.bodies[0]!.messages);
    expect(h.day()).toEqual(expect.objectContaining({ totalMicros: ceiling, heldMicros: 0 }));
  });

  it('success settles at real usage (refund of the unused reservation); reasoning tokens are not added on top', async () => {
    const usage = {
      prompt_tokens: 900,
      completion_tokens: 150,
      completion_tokens_details: { reasoning_tokens: 30 },
    };
    const h = harness([{ content: OK.content, finish: 'stop', usage }]);
    await expect(h.chat()).resolves.toEqual({ text: OK.content });
    const actual = actualChatMicros(SOL, usage);
    expect(actual).toBe(Math.ceil((900 * 4_000_000) / 1_000_000) + Math.ceil((150 * 20_000_000) / 1_000_000));
    expect(actual).toBeLessThan(ceilingOf(SOL, h.bodies[0]!.messages));
    expect(h.day()).toEqual(expect.objectContaining({ totalMicros: actual, heldMicros: 0 }));
  });

  it('other transport callers (no rejectTruncated) keep the previous behaviour: partial text + length is returned', async () => {
    const fetchImpl = (async () =>
      reply({ content: '{"a":1}', finish: 'length', usage: { prompt_tokens: 5, completion_tokens: 5 } })) as unknown as OpenAiFetch;
    const transport = new OpenAiTransport(testConfig(), fetchImpl, null);
    await expect(transport.complete({ model: SOL, messages: [{ role: 'user', content: 'x' }] })).resolves.toBe('{"a":1}');
    await expect(
      transport.complete({ model: SOL, messages: [{ role: 'user', content: 'x' }], rejectTruncated: true }),
    ).rejects.toMatchObject({ code: ErrorCode.invalidResponse, details: { stage: 'provider_truncated' } });
  });

  it('no automatic retry: each failing chat makes exactly one provider call', async () => {
    const h = harness([{ content: 'yarım', finish: 'length', usage: { prompt_tokens: 10, completion_tokens: 2_000 } }]);
    await proxyError(h.chat(1));
    await proxyError(h.chat(2));
    expect(h.bodies).toHaveLength(2);
  });
});
