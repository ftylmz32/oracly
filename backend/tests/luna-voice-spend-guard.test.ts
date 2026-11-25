/**
 * Luna voice with the daily spend guard ON (production since 2026-10-20).
 * Before the fix the unpriced mini-TTS model threw spend_guard and the chain
 * never reached the priced tts-1-hd fallback: every voice request was a 503
 * (found live on the 0%-traffic revision 2026-11-25).
 */
import { describe, expect, it } from 'vitest';
import { requestOpenAiSpeech } from '../src/ai/openai-speech.js';
import { FirestoreSpendGuard } from '../src/ai/spend-guard.js';
import { MemoryDocumentStore } from '../src/reading/memory-document-store.js';
import { testConfig } from './helpers.js';

const DAY = new Date('2026-11-25T12:00:00Z');

function audioFetch() {
  const models: string[] = [];
  const fetchImpl: typeof fetch = async (_url, init) => {
    models.push(JSON.parse(String(init?.body ?? '{}')).model);
    return new Response(Buffer.from('ID3fake-oracly-tts-audio-bytes-here!!'), {
      status: 200, headers: { 'content-type': 'audio/mpeg' },
    });
  };
  return { fetchImpl, models };
}

const input = { text: 'Sakin bir yansıma.', language: 'tr' };

describe('Luna voice under the daily spend guard', () => {
  it('speaks through the priced tts-1-hd and never calls an unpriced model', async () => {
    const store = new MemoryDocumentStore();
    const spend = new FirestoreSpendGuard(store, 5_000_000, false, () => DAY);
    const { fetchImpl, models } = audioFetch();
    const out = await requestOpenAiSpeech(testConfig(), fetchImpl, input, spend, 'speech:t1');
    expect(out.audioBase64.length).toBeGreaterThan(0);
    expect(models).toEqual(['tts-1-hd']);
    const holds = [...store.docs.keys()].filter((k) => k.startsWith('aiSpendHolds/'));
    expect(holds).toHaveLength(1); // exactly one reservation, for the priced call
  });

  it('a reached cap or the kill switch still refuses before any provider call', async () => {
    for (const spend of [
      new FirestoreSpendGuard(new MemoryDocumentStore(), 1, false, () => DAY),
      new FirestoreSpendGuard(new MemoryDocumentStore(), 5_000_000, true, () => DAY),
    ]) {
      const { fetchImpl, models } = audioFetch();
      await expect(requestOpenAiSpeech(testConfig(), fetchImpl, input, spend, 'speech:t2'))
        .rejects.toMatchObject({ code: 'spend_guard' });
      expect(models).toEqual([]);
    }
  });

  it('without a spend guard the primary mini-TTS voice is unchanged', async () => {
    const { fetchImpl, models } = audioFetch();
    await requestOpenAiSpeech(testConfig(), fetchImpl, input, null, 'speech:t3');
    expect(models).toEqual(['gpt-4o-mini-tts-2025-12-15']);
  });
});
