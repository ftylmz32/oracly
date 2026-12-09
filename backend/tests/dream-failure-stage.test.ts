import { describe, expect, it } from 'vitest';
import { ProxyError } from '../src/errors.js';
import { AiProxyService } from '../src/ai/service.js';
import { parseDreamData } from '../src/ai/parse-provider.js';
import { OpenAiTransport } from '../src/ai/openai-transport.js';
import { completion, fakeFetch } from './dream-phase4c2-support.js';
import { configWith, NO_DREAM } from './dream-phase4c3-support.js';

const narrative = 'Rüyamda eski bir kapıyı açtım ve içeride sessiz bir oda vardı.';

describe('dream failure stage', () => {
  it('names a schema miss without the provider text', () => {
    expect(() => parseDreamData('{"summary":"kisa ozet"}')).toThrow(ProxyError);
    try {
      parseDreamData('{"summary":"kisa ozet"}');
    } catch (error) {
      expect(error).toMatchObject({
        code: 'invalid_response',
        details: { stage: 'dream_schema' },
      });
    }
  });

  it('names the acceptance gate after a complete provider body', async () => {
    const body = JSON.stringify({
      summary: 'kisa ozet!',
      symbols: [],
      emotionalTheme: 'sessiz bir oda',
      interpretation: 'Eski kapı açılınca odanın sessizliği yerinde kaldı ve bu kadarı yeterli bir bağ kurdu.',
      dailyLifeReflection: '',
      conclusion: 'Kapı kapandıktan sonra oda sessiz kaldı.',
    });
    const fake = fakeFetch(() => completion('gpt-4o', body));
    const service = new AiProxyService(
      configWith({ APP_ENV: 'development', ...NO_DREAM }),
      fake.fetch,
    );
    await expect(service.handle({
      operation: 'dream_analysis',
      language: 'tr',
      payload: { narrative, symbols: ['kapı'], emotions: [] },
    }, null)).rejects.toMatchObject({
      code: 'invalid_response',
      details: { stage: 'thin_section', firstStage: 'thin_section', secondStage: 'thin_section' },
    });
  });

  it('names an empty or truncated provider body without storing it', async () => {
    const config = configWith({ APP_ENV: 'development', ...NO_DREAM });
    const empty = new OpenAiTransport(config, fakeFetch(() => completion('gpt-4o', '')).fetch);
    await expect(empty.complete({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'JSON' }],
    })).rejects.toMatchObject({ details: { stage: 'empty_provider_content' } });

    const truncated = new OpenAiTransport(config, async () => new Response(JSON.stringify({
      choices: [{ finish_reason: 'length', message: { content: '' } }],
    }), { status: 200 }));
    await expect(truncated.complete({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: 'JSON' }],
    })).rejects.toMatchObject({ details: { stage: 'provider_truncated' } });
  });
});
