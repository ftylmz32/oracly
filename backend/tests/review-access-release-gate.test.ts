/**
 * Release gate: a release may never ship store reviewer access OFF again
 * (prod-v11..v13 did: REVIEW_ACCESS_ENABLED=false, no code hash).
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  cloudRunEnv,
  reviewAccessReleaseProblems,
  // @ts-expect-error — plain .mjs operator script, no type declarations
} from '../scripts/check-review-access-release.mjs';
// @ts-expect-error — plain .mjs operator script, no type declarations
import { generateReviewCode, reviewCodeHashOf } from '../scripts/review-access-code.mjs';

const GATE = join(__dirname, '..', 'scripts', 'check-review-access-release.mjs');

function revision(env: Record<string, string>) {
  return { spec: { containers: [{ env: Object.entries(env).map(([name, value]) => ({ name, value })) }] } };
}
function service(env: Record<string, string>) {
  return { spec: { template: { spec: { containers: [{ env: Object.entries(env).map(([name, value]) => ({ name, value })) }] } } } };
}
function run(described: unknown, args: string[] = [], extraEnv: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'review-gate-'));
  const file = join(dir, 'described.json');
  writeFileSync(file, JSON.stringify(described));
  return spawnSync(process.execPath, [GATE, `--json=${file}`, ...args], {
    encoding: 'utf8',
    env: { ...process.env, REVIEW_ACCESS_RELEASE_OVERRIDE: '', ...extraEnv },
  });
}

const code = generateReviewCode() as string;
const hash = reviewCodeHashOf(code) as string;

describe('review access release gate', () => {
  it('FAILS the exact prod-v13 configuration (enabled=false, no hash)', () => {
    const v13 = revision({ APP_ENV: 'production', REVIEW_ACCESS_ENABLED: 'false' });
    expect(reviewAccessReleaseProblems(cloudRunEnv(v13))).toHaveLength(2);
    const r = run(v13);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('FAIL');
  });

  it('FAILS a missing flag, a malformed hash and a short window', () => {
    expect(reviewAccessReleaseProblems({ REVIEW_ACCESS_CODE_HASHES: hash })).toHaveLength(1);
    expect(reviewAccessReleaseProblems({ REVIEW_ACCESS_ENABLED: 'true', REVIEW_ACCESS_CODE_HASHES: 'not-a-hash' })).toHaveLength(1);
    expect(reviewAccessReleaseProblems({ REVIEW_ACCESS_ENABLED: 'true', REVIEW_ACCESS_CODE_HASHES: hash, REVIEW_ACCESS_TTL_DAYS: '14' })).toHaveLength(1);
  });

  it('PASSES an enabled service or revision with a valid hash, and can pin the expected code', () => {
    const good = { REVIEW_ACCESS_ENABLED: 'true', REVIEW_ACCESS_CODE_HASHES: hash, REVIEW_ACCESS_TTL_DAYS: '30' };
    expect(run(revision(good)).status).toBe(0);
    expect(run(service(good)).status).toBe(0);
    const dir = mkdtempSync(join(tmpdir(), 'review-gate-code-'));
    const codeFile = join(dir, 'code.txt');
    writeFileSync(codeFile, `${code}\n`);
    expect(run(revision(good), [`--expect-code-file=${codeFile}`]).status).toBe(0);
    writeFileSync(codeFile, `${generateReviewCode()}\n`);
    const wrong = run(revision(good), [`--expect-code-file=${codeFile}`]);
    expect(wrong.status).toBe(1);
    expect(wrong.stdout + wrong.stderr).not.toContain(code);
  });

  it('evaluates the env a deploy would produce (--set merges over the current template)', () => {
    const current = service({ REVIEW_ACCESS_ENABLED: 'false' });
    expect(run(current).status).toBe(1);
    expect(run(current, ['--set=REVIEW_ACCESS_ENABLED=true', `--set=REVIEW_ACCESS_CODE_HASHES=${hash}`]).status).toBe(0);
  });

  it('only an explicit security-incident override lets a disabled release through', () => {
    const off = revision({ REVIEW_ACCESS_ENABLED: 'false' });
    expect(run(off, [], { REVIEW_ACCESS_RELEASE_OVERRIDE: 'yes' }).status).toBe(1);
    const r = run(off, [], { REVIEW_ACCESS_RELEASE_OVERRIDE: 'security-incident' });
    expect(r.status).toBe(0);
    expect(r.stderr).toContain('OVERRIDDEN');
  });
});
