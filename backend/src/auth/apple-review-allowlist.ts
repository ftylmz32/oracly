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
const APPLE_REVIEW_ORIGIN_HOST = /^oracly-api-ios-review-[a-z0-9]+-[a-z0-9]+\.a\.run\.app$/;

export function parseAppleReviewOrigin(
  raw: string | null | undefined,
): string | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') return null;
  if ((parsed.pathname !== '' && parsed.pathname !== '/') || parsed.search !== '' || parsed.hash !== '') {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (!APPLE_REVIEW_ORIGIN_HOST.test(host)) return null;
  return `https://${host}`;
}

export function isExactAppleReviewOrigin(
  candidate: string | null | undefined,
  configuredOrigin: string | null | undefined,
): boolean {
  const expected = parseAppleReviewOrigin(configuredOrigin);
  if (expected === null) return false;
  const normalized = parseAppleReviewOrigin(candidate);
  return normalized !== null && normalized === expected;
}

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
