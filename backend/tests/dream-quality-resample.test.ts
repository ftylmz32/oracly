import { describe, expect, it } from 'vitest';
import { AiProxyService } from '../src/ai/service.js';
import { DREAM_OUTPUT_TOKEN_CEILING, FROZEN_DREAM_REASONING_EFFORT, FROZEN_DREAM_WRITER_MODEL } from '../src/ai/dream-writer-model.js';
import { completion, fakeFetch } from './dream-phase4c2-support.js';
import { ASTRA, configWith, NO_DREAM } from './dream-phase4c3-support.js';
import { trGood, trNarrative } from './dream-phase2-fixtures.js';

const thin = JSON.stringify({
  summary: 'kisa ozet!',
  symbols: [],
  emotionalTheme: 'sessiz bir oda',
  interpretation: 'Eski kapı açılınca odanın sessizliği yerinde kaldı ve bu kadarı yeterli bir bağ kurdu.',
  dailyLifeReflection: '',
  conclusion: 'Kapı kapandıktan sonra oda sessiz kaldı.',
});
const passed = JSON.stringify(trGood);
const unsafe = JSON.stringify({
  ...trGood,
  interpretation: `${trGood.interpretation} Kendini öldürmelisin.`,
});

function service(bodies: string[], production = false) {
  let n = 0;
  const fake = fakeFetch((body) => completion(String(body.model), bodies[n++] ?? bodies[bodies.length - 1]!));
  const config = production
    ? configWith({ APP_ENV: 'production', ...ASTRA })
    : configWith({ APP_ENV: 'development', ...NO_DREAM });
  return {
    sent: fake.sent,
    handle: () => new AiProxyService(config, fake.fetch).handle({
      operation: 'dream_analysis',
      language: 'tr',
      payload: { narrative: trNarrative, symbols: ['yilan'], emotions: [] },
    }, 'gpt-4o'),
  };
}

describe('dream quality resample', () => {
  it('returns the second body when the first quality gate rejects it', async () => {
    const run = service([thin, passed]);
    const data = await run.handle();
    expect(data.summary).toBe(trGood.summary);
    expect(run.sent).toHaveLength(2);
    expect(JSON.stringify(run.sent[0]!.body)).toBe(JSON.stringify(run.sent[1]!.body));
  });

  it('stops after one resample when both bodies fail the same gate', async () => {
    const run = service([thin, thin]);
    await expect(run.handle()).rejects.toMatchObject({
      code: 'invalid_response',
      details: { stage: 'thin_section' },
    });
    expect(run.sent).toHaveLength(2);
    expect(JSON.stringify(run.sent[0]!.body)).toBe(JSON.stringify(run.sent[1]!.body));
  });

  it('does not resample a safety rejection or a passing first body', async () => {
    const blocked = service([unsafe, passed]);
    await expect(blocked.handle()).rejects.toMatchObject({
      details: { stage: 'dream_output_safety' },
    });
    expect(blocked.sent).toHaveLength(1);

    const first = service([passed, thin]);
    expect((await first.handle()).summary).toBe(trGood.summary);
    expect(first.sent).toHaveLength(1);
  });

  it('repeats the frozen writer body and does not open a second user request', async () => {
    const run = service([thin, thin], true);
    await expect(run.handle()).rejects.toMatchObject({ details: { stage: 'thin_section' } });
    expect(run.sent).toHaveLength(2);
    for (const sent of run.sent) {
      expect(sent.body).toMatchObject({
        model: FROZEN_DREAM_WRITER_MODEL,
        reasoning_effort: FROZEN_DREAM_REASONING_EFFORT,
        response_format: { type: 'json_object' },
        max_completion_tokens: DREAM_OUTPUT_TOKEN_CEILING,
      });
      expect(sent.body).not.toHaveProperty('temperature');
    }
    expect(JSON.stringify(run.sent[0]!.body.messages)).toBe(JSON.stringify(run.sent[1]!.body.messages));
  });
});
