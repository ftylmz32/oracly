/**
 * The operator code tool and the server must hash the same canonical code,
 * or a freshly issued Play Console code would be refused.
 */
import { describe, expect, it } from 'vitest';
// @ts-expect-error — plain .mjs operator script, no type declarations
import { canonicalReviewCode, generateReviewCode, reviewCodeHashOf } from '../scripts/review-access-code.mjs';
import { normalizeReviewCode, reviewCodeHash } from '../src/review/review-access-repository.js';

describe('review access code tool', () => {
  it('produces a 125-bit code in 5 groups of 5 unambiguous characters', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i += 1) {
      const code = generateReviewCode() as string;
      expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{5}(-[0-9A-HJKMNP-TV-Z]{5}){4}$/);
      seen.add(code);
    }
    expect(seen.size).toBe(200);
  });

  it('hashes exactly like the server, for any spelling of the same code', () => {
    const code = generateReviewCode() as string;
    for (const typed of [code, code.toLowerCase(), code.replace(/-/g, ' '), ` ${code.replace(/-/g, '')} `]) {
      expect(canonicalReviewCode(typed)).toBe(normalizeReviewCode(typed));
      expect(reviewCodeHashOf(typed)).toBe(reviewCodeHash(code));
    }
  });
});
