import type { OpenAiMessage } from '../types.js';
import { fail } from '../errors.js';
import { ErrorCode } from '../errors.js';
import type { DreamData } from './parse-provider.js';
import { judgeDreamWriterOutput, type DreamAcceptanceInput } from './dream-acceptance.js';
import { dreamQualityRepairNote } from './dream-quality-repair.js';
import { DREAM_QUALITY_RESAMPLES } from './dream-writer-model.js';

const CODE = /^[a-z_]{3,40}$/;
const DREAM_GATE_LOG = Symbol('oracly.dream.gates');

export type DreamGateLog = {
  stage: string;
  firstStage?: string;
  secondStage?: string;
};

/** Gate codes only. The last code stays `stage` for the existing log field. */
export function dreamGateDetails(stages: string[]): DreamGateLog {
  const clean = stages.filter((stage) => CODE.test(stage)).slice(0, 2);
  const last = clean[clean.length - 1] ?? 'dream_schema';
  return {
    stage: last,
    ...(clean[0] ? { firstStage: clean[0] } : {}),
    ...(clean[1] ? { secondStage: clean[1] } : {}),
  };
}

function stampDreamGates(data: object, stages: string[]): void {
  Object.defineProperty(data, DREAM_GATE_LOG, {
    value: dreamGateDetails(stages),
    enumerable: false,
  });
}

/** Reads the gate codes stashed on a passed reading. Absent from JSON. */
export function dreamGatesOf(data: unknown): DreamGateLog | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const value = (data as Record<symbol, unknown>)[DREAM_GATE_LOG];
  if (!value || typeof value !== 'object') return undefined;
  const gates = value as DreamGateLog;
  return typeof gates.stage === 'string' ? gates : undefined;
}

/**
 * One user request. A quality miss may take one more completion, with a
 * fixed note for that gate. Safety and schema stop. The dream text is not
 * added again and is never returned in the note.
 */
export async function completeDreamReading(
  complete: (messages: OpenAiMessage[]) => Promise<string>,
  base: OpenAiMessage[],
  input: DreamAcceptanceInput,
): Promise<DreamData> {
  const stages: string[] = [];
  let messages = base;
  for (let attempt = 0; attempt <= DREAM_QUALITY_RESAMPLES; attempt += 1) {
    const judged = judgeDreamWriterOutput(await complete(messages), input);
    if (judged.data) {
      if (stages.length) stampDreamGates(judged.data, [...stages, 'accepted']);
      return judged.data;
    }
    stages.push(judged.stage);
    if (!judged.resample || attempt === DREAM_QUALITY_RESAMPLES) break;
    messages = [
      ...base,
      { role: 'user', content: dreamQualityRepairNote(judged.stage, input.language) },
    ];
  }
  fail(ErrorCode.invalidResponse, 200, dreamGateDetails(stages));
}
