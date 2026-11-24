#!/usr/bin/env node
/**
 * Operator tool — reviewer access code (Google Play / App Store "App access").
 *
 *   node scripts/review-access-code.mjs generate --out=<file OUTSIDE any repo>
 *       Creates one strong random code (25 Crockford base32 characters =
 *       125 bits, shown as 5 groups of 5), writes it ONLY to --out (refuses
 *       to overwrite), and prints ONLY its SHA-256 hash for
 *       REVIEW_ACCESS_CODE_HASHES. The code never reaches stdout or logs.
 *
 *   node scripts/review-access-code.mjs hash --in=<file>
 *       Prints the hash of the code stored in <file> (first line).
 *
 * The hash is of the CANONICAL code (NFKC, uppercase, no spaces/hyphens) —
 * identical to `reviewCodeHash` in src/review/review-access-repository.ts
 * (pinned by tests/review-access-code-tool.test.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford: no I L O U

export function canonicalReviewCode(code) {
  return code.normalize('NFKC').replace(/[\s\-‐-―]/g, '').toUpperCase();
}

export function reviewCodeHashOf(code) {
  return createHash('sha256').update(canonicalReviewCode(code)).digest('hex');
}

export function generateReviewCode() {
  // 32 divides 256: `byte % 32` is unbiased.
  const chars = [...randomBytes(25)].map((b) => ALPHABET[b % 32]);
  return [0, 5, 10, 15, 20].map((i) => chars.slice(i, i + 5).join('')).join('-');
}

function arg(name) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
}

function main() {
  const command = process.argv[2];
  if (command === 'generate') {
    const out = arg('out');
    if (!out) throw new Error('--out=<file> is required');
    const path = resolve(out);
    if (existsSync(path)) throw new Error(`refusing to overwrite ${path}`);
    const code = generateReviewCode();
    const hash = reviewCodeHashOf(code);
    writeFileSync(
      path,
      [
        code,
        '',
        'ORACLY reviewer access code (Google Play / App Store "App access").',
        'Reusable by any number of reviewer accounts and devices; no expiry.',
        'Enter it in the app: Premium > İnceleme erişim kodu.',
        'Change it ONLY after a security incident.',
        `Created: ${new Date().toISOString()}`,
        `REVIEW_ACCESS_CODE_HASHES value: ${hash}`,
        '',
      ].join('\n'),
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    console.log(JSON.stringify({ written: path, hash }));
    return;
  }
  if (command === 'hash') {
    const input = arg('in');
    if (!input) throw new Error('--in=<file> is required');
    const code = readFileSync(resolve(input), 'utf8').split(/\r?\n/)[0] ?? '';
    if (!code.trim()) throw new Error('empty code file');
    console.log(reviewCodeHashOf(code));
    return;
  }
  throw new Error('usage: review-access-code.mjs generate --out=<file> | hash --in=<file>');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main();
  } catch (error) {
    console.error(String(error instanceof Error ? error.message : error));
    process.exit(1);
  }
}
