/**
 * D-221 Z2 — review identity port contract (PO D-221 §3).
 *
 * The real `reviewDocId` is bound only by the composition roots (src/index.ts and the
 * deletion-reconcile CLI entry); neither is loaded here. This file proves the port itself:
 * unbound → typed error (no silent no-op), invalid bindings refused, one binding per process,
 * empty ids refused. It uses a TEST-ONLY id function; it does NOT prove that the test function
 * equals the real one (the real body is not readable) — that match exists only in the
 * composition roots.
 *
 * Order matters: the module state is per test file (isolated worker); the unbound checks run first.
 */
import { describe, expect, it } from 'vitest';
import {
  ReviewIdentityPortUnbound,
  bindReviewIdentityDocId,
  isReviewIdentityPortBound,
  reviewIdentityDocId,
} from '../src/account/review-identity-port.js';

const testOnlyReviewIdentityDocId = (identityKey: string) => (identityKey === 'empty-id' ? '' : `test-review-doc-${identityKey.length}`);

describe('D-221 Z2 review identity port (fail-closed)', () => {
  it('unbound: calling the port throws ReviewIdentityPortUnbound (no silent default)', () => {
    expect(isReviewIdentityPortBound()).toBe(false);
    expect(() => reviewIdentityDocId('sub:owner')).toThrow(ReviewIdentityPortUnbound);
    expect(() => reviewIdentityDocId('sub:owner')).toThrow('review_identity_port:unbound');
  });

  it('a non-function binding is refused and leaves the port unbound', () => {
    expect(() => bindReviewIdentityDocId(undefined as never)).toThrow('review_identity_port:invalid_binding');
    expect(() => bindReviewIdentityDocId('reviewDocId' as never)).toThrow('review_identity_port:invalid_binding');
    expect(isReviewIdentityPortBound()).toBe(false);
  });

  it('bound: returns the bound function result; the same binding again is accepted', () => {
    bindReviewIdentityDocId(testOnlyReviewIdentityDocId);
    expect(isReviewIdentityPortBound()).toBe(true);
    expect(reviewIdentityDocId('sub:owner')).toBe('test-review-doc-9');
    expect(() => bindReviewIdentityDocId(testOnlyReviewIdentityDocId)).not.toThrow();
  });

  it('a second, different binding is refused (one composition root per process)', () => {
    expect(() => bindReviewIdentityDocId((k: string) => k)).toThrow('review_identity_port:already_bound');
    expect(reviewIdentityDocId('sub:owner')).toBe('test-review-doc-9');
  });

  it('an empty id from the bound function is refused', () => {
    expect(() => reviewIdentityDocId('empty-id')).toThrow('review_identity_port:invalid_id');
  });
});
