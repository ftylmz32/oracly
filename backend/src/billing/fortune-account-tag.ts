/**
 * Store account tags for fortune packs.
 * Android is the SHA-256 of the verified Firebase uid (64 hex).
 * Apple is a server-issued UUID. A SHA-256 hex string is not an Apple token.
 * The client does not choose either value.
 */
import { createHash } from 'node:crypto';

const ANDROID_TAG = /^[0-9a-f]{64}$/;
const APPLE_TOKEN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function androidAccountTag(firebaseUid: string): string | null {
  const uid = firebaseUid.trim();
  if (!uid) return null;
  return createHash('sha256').update(uid).digest('hex');
}

export function isAndroidAccountTag(value: string): boolean {
  return ANDROID_TAG.test(value.trim());
}

export function isAppleAccountToken(value: string): boolean {
  return APPLE_TOKEN.test(value.trim());
}

export function matchStoreAccount(
  platform: 'android' | 'ios',
  externalAccountId: string | null,
  expectedAccountTag: string | null,
): 'match' | 'mismatch' | 'unbound' {
  const expected = expectedAccountTag?.trim() ?? '';
  if (!expected || !accepted(platform, expected)) return 'unbound';
  const external = externalAccountId?.trim() ?? '';
  if (!external) return 'unbound';
  if (!accepted(platform, external)) return 'mismatch';
  return external.toLowerCase() === expected.toLowerCase() ? 'match' : 'mismatch';
}

function accepted(platform: 'android' | 'ios', value: string): boolean {
  return platform === 'android' ? isAndroidAccountTag(value) : isAppleAccountToken(value);
}
