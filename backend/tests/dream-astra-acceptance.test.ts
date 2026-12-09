import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { AppLanguage } from '../src/ai/app-language.js';
import { judgeDreamWriterOutput } from '../src/ai/dream-acceptance.js';
import { acceptanceInput } from '../scripts/dream-phase4c/stages.js';
import {
  ASTRA_ACCEPTANCE_CALL_CAP,
  astraAcceptanceCases,
  astraAcceptanceOptInFailure,
} from '../scripts/dream-phase4c/astra-acceptance.js';
import { PHASE4C2_ARTIFACT_PATH } from '../scripts/dream-phase4c2/artifact.js';
import { PHASE4C2A_ARTIFACT_PATH } from '../scripts/dream-phase4c2a/artifact.js';

const SEPTEMBER_PASS = [
  'en-negated-fear::gpt-6-astra',
  'en-mixed-emotion::gpt-6-astra',
  'ru-domain-family::gpt-6-astra',
  'ru-memory::gpt-6-astra',
  'tr-history::gpt-6-astra',
];
/** Still rejected by the frozen gates. The other three September rejects were accepted by 4C.2a. */
const SEPTEMBER_STILL_REJECT = ['tr-negated-fear::gpt-6-astra'];
const CALIBRATED_PASS = [
  'ru-negated-fear::gpt-6-astra',
  'tr-domain-work::gpt-6-astra',
  'en-history::gpt-6-astra',
];

type ReclassRow = {
  attemptId: string;
  oldBackendFinal: string;
  newBackendFinal: string;
  newFirstFailure: string | null;
};
type RawRow = { attemptId: string; rawProviderText: string | null };

const reclass = new Map(
  (JSON.parse(readFileSync(PHASE4C2A_ARTIFACT_PATH, 'utf8')).attempts as ReclassRow[])
    .filter((row) => row.attemptId.endsWith('::gpt-6-astra'))
    .map((row) => [row.attemptId, row]),
);
const raw = new Map(
  (JSON.parse(readFileSync(PHASE4C2_ARTIFACT_PATH, 'utf8')).attempts as RawRow[])
    .map((row) => [row.attemptId, row.rawProviderText]),
);

function judge(id: string) {
  const attempt = astraAcceptanceCases().find((row) => row.attemptId === id);
  const text = raw.get(id);
  if (!attempt || !text) throw new Error(`missing ${id}`);
  return judgeDreamWriterOutput(text, acceptanceInput(attempt.payload, attempt.language as AppLanguage));
}

describe('Astra nine-case acceptance, stored outputs only', () => {
  it('stays opted out and names the nine frozen cases within the call cap', () => {
    expect(astraAcceptanceOptInFailure({})).toMatch(/not set/);
    expect(astraAcceptanceOptInFailure({ DREAM_ASTRA_ACCEPTANCE: '1' })).toBeNull();
    expect(astraAcceptanceCases().map((row) => row.caseId)).toEqual([
      'tr-negated-fear',
      'en-negated-fear',
      'ru-negated-fear',
      'en-mixed-emotion',
      'tr-domain-work',
      'ru-domain-family',
      'ru-memory',
      'en-history',
      'tr-history',
    ]);
    expect(ASTRA_ACCEPTANCE_CALL_CAP).toBe(18);
  });

  it('keeps the five September passes and the one remaining September reject', () => {
    for (const id of SEPTEMBER_PASS) {
      expect(judge(id).data, id).not.toBeNull();
      expect(reclass.get(id)?.oldBackendFinal).toBe('PASS');
    }
    for (const id of SEPTEMBER_STILL_REJECT) {
      const judged = judge(id);
      expect(judged.data).toBeNull();
      expect(judged.stage).toBe('emotion_contradiction');
      expect(reclass.get(id)?.oldBackendFinal).toBe('REJECT');
    }
  });

  it('keeps the three September rejects that the frozen gates already accepted', () => {
    for (const id of CALIBRATED_PASS) {
      expect(reclass.get(id)?.oldBackendFinal).toBe('REJECT');
      expect(reclass.get(id)?.newBackendFinal).toBe('PASS');
      expect(judge(id).data, id).not.toBeNull();
    }
  });

  it('matches the current frozen verdict on every stored Astra output', () => {
    expect(reclass.size).toBe(9);
    for (const [id, row] of reclass) {
      const judged = judge(id);
      const final = judged.data ? 'PASS' : 'REJECT';
      expect(final, id).toBe(row.newBackendFinal);
      expect(judged.data ? null : judged.stage, id).toBe(row.newFirstFailure);
    }
  });
});
