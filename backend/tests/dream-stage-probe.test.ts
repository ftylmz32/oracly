import { describe, expect, it } from 'vitest';
import { buildChatCompletionBody } from '../src/ai/openai-transport.js';
import { buildDreamCompleteOptions, DREAM_OUTPUT_TOKEN_CEILING, FROZEN_DREAM_WRITER_MODEL } from '../src/ai/dream-writer-model.js';
import { dreamMessages } from '../src/ai/dream-prompts.js';
import { phase4cConfig } from '../scripts/dream-phase4c/production-config.js';
import {
  STAGE_PROBE_CASE,
  loadStageProbePayload,
  stageProbeOptInFailure,
} from '../scripts/dream-phase4c/stage-probe.js';

describe('dream stage probe', () => {
  it('refuses a provider call without the explicit opt-in', () => {
    expect(stageProbeOptInFailure({})).toMatch(/opt-in/);
    expect(stageProbeOptInFailure({ DREAM_STAGE_LIVE: '1' })).toBeNull();
  });

  it('uses the frozen synthetic case and the production writer body', () => {
    expect(STAGE_PROBE_CASE).toBe('tr-domain-work');
    const payload = loadStageProbePayload();
    expect(payload.language).toBe('tr');
    expect(String(payload.narrative).length).toBeGreaterThan(40);
    const body = buildChatCompletionBody(
      buildDreamCompleteOptions(phase4cConfig('probe-key'), dreamMessages(payload, 'tr')),
    );
    expect(body.model).toBe(FROZEN_DREAM_WRITER_MODEL);
    expect(body.reasoning_effort).toBe('medium');
    expect(body.response_format).toEqual({ type: 'json_object' });
    expect(body.max_completion_tokens).toBe(DREAM_OUTPUT_TOKEN_CEILING);
    expect(body.temperature).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain('probe-key');
  });
});
