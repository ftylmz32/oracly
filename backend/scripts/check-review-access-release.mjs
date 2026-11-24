#!/usr/bin/env node
/**
 * Release gate — Google Play / App Store reviewer access must stay ON.
 *
 * prod-v11 (2026-11-11) shipped with REVIEW_ACCESS_ENABLED=false and no code
 * hash; nothing noticed until Google Play threatened removal. This gate fails
 * any release whose Cloud Run configuration would do that again.
 *
 *   gcloud run services describe oracly-api --region europe-west1 --format=json \
 *     | node scripts/check-review-access-release.mjs --stdin [--expect-code-file=<protected file>]
 *   gcloud run revisions describe <revision> --region europe-west1 --format=json \
 *     | node scripts/check-review-access-release.mjs --stdin
 *   ... --set=KEY=VALUE (repeatable): evaluate the env a deploy WOULD produce
 *       (--update-env-vars merges these keys over the current template).
 *
 * Checks (service template or revision): REVIEW_ACCESS_ENABLED is exactly
 * "true"; at least one valid code hash is configured; REVIEW_ACCESS_TTL_DAYS
 * is unset or 30; with --expect-code-file, the code in that file is one of
 * the configured codes (the code itself is never printed).
 *
 * A deliberate shutdown after a security incident uses the storage kill
 * switch (scripts/review-access-admin.ts disable), which needs no release,
 * or REVIEW_ACCESS_RELEASE_OVERRIDE=security-incident for this gate.
 * Exit 0 = pass, 1 = fail, 2 = bad input. Prints no secret values.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { reviewCodeHashOf } from './review-access-code.mjs';

const HASH = /^[0-9a-f]{64}$/;

/** Env array of a service (spec.template) or a revision (spec). */
export function cloudRunEnv(described) {
  const spec = described?.spec?.template?.spec ?? described?.spec;
  const container = spec?.containers?.[0];
  if (!container) throw new Error('not a Cloud Run service or revision description');
  const env = {};
  for (const entry of container.env ?? []) {
    if (entry && typeof entry.name === 'string') {
      env[entry.name] = typeof entry.value === 'string' ? entry.value : entry.valueFrom ? '<secret-ref>' : '';
    }
  }
  return env;
}

export function configuredHashes(env) {
  const out = new Set();
  for (const raw of (env.REVIEW_ACCESS_CODE_HASHES ?? '').split(',')) {
    const value = raw.trim().toLowerCase();
    if (HASH.test(value)) out.add(value);
  }
  const single = (env.REVIEW_ACCESS_CODE_HASH ?? '').trim().toLowerCase();
  if (HASH.test(single)) out.add(single);
  return [...out];
}

/** Returns the list of problems; empty = release may proceed. */
export function reviewAccessReleaseProblems(env, options = {}) {
  const problems = [];
  if (env.REVIEW_ACCESS_ENABLED !== 'true') {
    problems.push(`REVIEW_ACCESS_ENABLED must be "true" (found ${JSON.stringify(env.REVIEW_ACCESS_ENABLED ?? null)})`);
  }
  const hashes = configuredHashes(env);
  if (hashes.length === 0) problems.push('no valid REVIEW_ACCESS_CODE_HASHES / REVIEW_ACCESS_CODE_HASH configured');
  const ttl = env.REVIEW_ACCESS_TTL_DAYS;
  if (ttl != null && ttl !== '' && ttl !== '30') {
    problems.push(`REVIEW_ACCESS_TTL_DAYS must be unset or 30 (found ${JSON.stringify(ttl)})`);
  }
  if (options.expectedHash && !hashes.includes(options.expectedHash)) {
    problems.push('the code in --expect-code-file is not among the configured code hashes');
  }
  return problems;
}

function main() {
  const args = process.argv.slice(2);
  const fileArg = args.find((a) => a.startsWith('--json='));
  const codeArg = args.find((a) => a.startsWith('--expect-code-file='));
  let raw;
  try {
    raw = fileArg ? readFileSync(resolve(fileArg.slice(7)), 'utf8') : readFileSync(0, 'utf8');
  } catch {
    console.error('check-review-access-release: cannot read input');
    process.exit(2);
  }
  let env;
  try {
    env = cloudRunEnv(JSON.parse(raw));
    for (const a of args.filter((x) => x.startsWith('--set='))) {
      const kv = a.slice(6);
      const at = kv.indexOf('=');
      if (at < 1) throw new Error(`bad --set ${a}`);
      env[kv.slice(0, at)] = kv.slice(at + 1);
    }
  } catch (error) {
    console.error(`check-review-access-release: ${error instanceof Error ? error.message : error}`);
    process.exit(2);
  }
  let expectedHash = null;
  if (codeArg) {
    const code = readFileSync(resolve(codeArg.slice('--expect-code-file='.length)), 'utf8').split(/\r?\n/)[0] ?? '';
    if (!code.trim()) {
      console.error('check-review-access-release: empty code file');
      process.exit(2);
    }
    expectedHash = reviewCodeHashOf(code);
  }
  const problems = reviewAccessReleaseProblems(env, { expectedHash });
  if (problems.length === 0) {
    console.log(`review access release gate: PASS (${configuredHashes(env).length} code hash(es), enabled)`);
    return;
  }
  if (process.env.REVIEW_ACCESS_RELEASE_OVERRIDE === 'security-incident') {
    console.error(`review access release gate: OVERRIDDEN (security-incident): ${problems.join('; ')}`);
    return;
  }
  console.error(`review access release gate: FAIL\n- ${problems.join('\n- ')}`);
  process.exit(1);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) main();
