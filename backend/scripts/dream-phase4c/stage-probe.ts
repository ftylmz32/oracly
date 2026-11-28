/**
 * One synthetic Dream call on the production writer body.
 * Opt-in only. Prints the gate code and token counts, never the text or the key.
 *
 *   DREAM_STAGE_LIVE=1 PHASE4C_ENV_FILE=<backend .env> npx tsx \
 *     scripts/dream-phase4c/stage-probe.ts
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AiProxyService } from '../../src/ai/service.js';
import { DREAM_QUALITY_RESAMPLES } from '../../src/ai/dream-writer-model.js';
import { ProxyError } from '../../src/errors.js';
import type { OpenAiFetch } from '../../src/types.js';
import { readEnvFileValue } from './env-file.js';
import { phase4cConfig } from './production-config.js';

export const STAGE_PROBE_CASE = 'tr-domain-work';

const MAX_PROVIDER_CALLS = DREAM_QUALITY_RESAMPLES + 1;

type ProbeFacts = {
  calls: number;
  finishReason: string | null;
  contentChars: number;
  promptTokens: number | null;
  completionTokens: number | null;
  reasoningTokens: number | null;
};

export function stageProbeOptInFailure(env: NodeJS.ProcessEnv): string | null {
  return env.DREAM_STAGE_LIVE === '1'
    ? null
    : 'DREAM_STAGE_LIVE=1 not set (explicit opt-in required)';
}

export function loadStageProbePayload(): Record<string, unknown> {
  const path = fileURLToPath(new URL('../../tests/fixtures/dream-phase4c2-payloads.json', import.meta.url));
  const requests = JSON.parse(readFileSync(path, 'utf8')).requests as Array<{ id: string; payload: Record<string, unknown> }>;
  const found = requests.find((row) => row.id === STAGE_PROBE_CASE);
  if (!found) throw new Error(`fixture missing ${STAGE_PROBE_CASE}`);
  return found.payload;
}

function blankFacts(): ProbeFacts {
  return {
    calls: 0,
    finishReason: null,
    contentChars: 0,
    promptTokens: null,
    completionTokens: null,
    reasoningTokens: null,
  };
}

function observe(inner: OpenAiFetch, facts: ProbeFacts): OpenAiFetch {
  let calls = 0;
  return async (input, init) => {
    calls += 1;
    facts.calls = calls;
    if (calls > MAX_PROVIDER_CALLS) throw new Error('stage probe call cap');
    const response = await inner(input, init);
    try {
      const json = (await response.clone().json()) as {
        choices?: Array<{ finish_reason?: unknown; message?: { content?: unknown } }>;
        usage?: {
          prompt_tokens?: unknown;
          completion_tokens?: unknown;
          completion_tokens_details?: { reasoning_tokens?: unknown };
        };
      };
      const choice = json.choices?.[0];
      facts.finishReason = typeof choice?.finish_reason === 'string' ? choice.finish_reason : null;
      const content = choice?.message?.content;
      facts.contentChars = typeof content === 'string' ? content.length : 0;
      facts.promptTokens = typeof json.usage?.prompt_tokens === 'number' ? json.usage.prompt_tokens : null;
      facts.completionTokens = typeof json.usage?.completion_tokens === 'number' ? json.usage.completion_tokens : null;
      const reasoning = json.usage?.completion_tokens_details?.reasoning_tokens;
      facts.reasoningTokens = typeof reasoning === 'number' ? reasoning : null;
    } catch {
      /* non-JSON error body stays blank */
    }
    return response;
  };
}

function line(facts: ProbeFacts, outcome: string, stage: string, elapsedMs: number) {
  console.log(
    [
      `case=${STAGE_PROBE_CASE}`,
      `calls=${facts.calls}`,
      `elapsedMs=${elapsedMs}`,
      `finishReason=${facts.finishReason ?? 'none'}`,
      `contentChars=${facts.contentChars}`,
      `promptTokens=${facts.promptTokens ?? 'none'}`,
      `completionTokens=${facts.completionTokens ?? 'none'}`,
      `reasoningTokens=${facts.reasoningTokens ?? 'none'}`,
      `outcome=${outcome}`,
      `stage=${stage}`,
    ].join(' '),
  );
}

async function main() {
  const blocked = stageProbeOptInFailure(process.env);
  if (blocked) {
    console.error(`DREAM STAGE PROBE BLOCKED: ${blocked}`);
    console.error('REAL PROVIDER CALLS: 0');
    process.exit(2);
  }
  const envFile = process.env.PHASE4C_ENV_FILE;
  const apiKey = process.env.OPENAI_API_KEY?.trim()
    || (envFile ? readEnvFileValue(envFile, 'OPENAI_API_KEY') : undefined);
  if (!apiKey) {
    console.error('DREAM STAGE PROBE BLOCKED: OPENAI_API_KEY not present');
    console.error('REAL PROVIDER CALLS: 0');
    process.exit(2);
  }
  const facts = blankFacts();
  const service = new AiProxyService(phase4cConfig(apiKey), observe(fetch, facts));
  const payload = loadStageProbePayload();
  const started = Date.now();
  try {
    await service.handle({ operation: 'dream_analysis', payload, language: 'tr' }, 'gpt-4o');
    line(facts, 'pass', 'none', Date.now() - started);
  } catch (error) {
    const proxy = error instanceof ProxyError ? error : null;
    const stage = proxy?.details?.stage;
    line(facts, proxy?.code ?? 'error', typeof stage === 'string' ? stage : 'none', Date.now() - started);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
