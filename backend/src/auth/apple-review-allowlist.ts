/**
 * IOS-REL-02B — Server-side, default-closed Firebase UID allowlist for the
 * isolated Apple App Review Sandbox environment (`oracly-api-ios-review`).
 *
 * Security contract:
 *  - Separated from general / Google Play Review Access.
 *  - Default-closed: missing, blank, oversized (>10), or ANY malformed entry
 *    yields an empty set (allows nobody).
 *  - Raw UIDs are immediately mapped to canonical server identity keys
 *    (`identityKeyFromSubject`), matching `requireAuth`.
 *  - Never reads client headers, body fields, or query parameters.
 */
import { identityKeyFromSubject } from './identity.js';

const FIREBASE_UID_PATTERN = /^[A-Za-z0-9:_-]{8,128}$/;
const APPLE_REVIEW_UID_ALLOWLIST_MAX = 10;

export function parseAppleReviewUidAllowlist(
  raw: string | null | undefined,
): ReadonlySet<string> {
  if (raw == null || raw.trim() === '') return new Set();
  const entries = raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  if (entries.length === 0 || entries.length > APPLE_REVIEW_UID_ALLOWLIST_MAX) {
    return new Set();
  }
  if (!entries.every((uid) => FIREBASE_UID_PATTERN.test(uid))) {
    return new Set();
  }
  return new Set(entries.map((uid) => identityKeyFromSubject(uid)));
}

export function isAppleReviewIdentityAllowed(
  identityKey: string | null | undefined,
  allowlist: ReadonlySet<string>,
): boolean {
  if (allowlist.size === 0) return false;
  if (typeof identityKey !== 'string' || identityKey.trim() === '') return false;
  return allowlist.has(identityKey);
}
