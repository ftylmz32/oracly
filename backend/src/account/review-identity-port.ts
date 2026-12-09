/**
 * D-221 Z2 — review identity document-id port (PO D-221 §3).
 *
 * src/account/owner-commerce-sweep.ts derives the reviewer documents of a deleted owner with this
 * function (same signature as the real `reviewDocId(identityKey)`). The REAL implementation is
 * registered ONLY by a composition root (src/index.ts, src/account/deletion-reconcile-cli.ts entry)
 * with `bindReviewIdentityDocId(reviewDocId)`; this module never imports review-access code.
 *
 * Fail-closed, no silent default: calling `reviewIdentityDocId` while nothing is bound throws
 * ReviewIdentityPortUnbound (the account-deletion sweep then fails and the receipt stays
 * `deleting`, which the existing retry picks up). A non-function binding, a second different
 * binding, and an empty / non-string id are refused too.
 */
export type ReviewIdentityDocIdFn = (identityKey: string) => string;

export class ReviewIdentityPortUnbound extends Error {
  constructor() {
    super('review_identity_port:unbound');
    this.name = 'ReviewIdentityPortUnbound';
  }
}

let bound: ReviewIdentityDocIdFn | null = null;

export function bindReviewIdentityDocId(fn: ReviewIdentityDocIdFn): void {
  if (typeof fn !== 'function') throw new Error('review_identity_port:invalid_binding');
  if (bound !== null && bound !== fn) throw new Error('review_identity_port:already_bound');
  bound = fn;
}

export function isReviewIdentityPortBound(): boolean {
  return bound !== null;
}

export function reviewIdentityDocId(identityKey: string): string {
  if (bound === null) throw new ReviewIdentityPortUnbound();
  const id = bound(identityKey);
  if (typeof id !== 'string' || id.length === 0) throw new Error('review_identity_port:invalid_id');
  return id;
}
