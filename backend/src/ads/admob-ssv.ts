import { createPublicKey, verify as cryptoVerify, type KeyObject } from 'node:crypto';

/** AdMob console URL check. A valid Google signature with this value writes nothing. */
export const ADMOB_SSV_PROBE = 'oracly-ssv-probe';

export type AdMobSsvInput = {
  signedContent: string;
  signature: string;
  keyId: string;
  transactionId?: string;
  customData?: string;
  adUnit?: string | null;
};

export interface AdMobSsvVerifier { verify(input: AdMobSsvInput): Promise<boolean>; }

/** Transient Google key-fetch failure — callers must answer 503 so AdMob retries. */
export class AdMobSsvKeysUnavailableError extends Error {
  constructor(message: 'ssv_keys_unavailable' | 'ssv_keys_empty') {
    super(message);
    this.name = 'AdMobSsvKeysUnavailableError';
  }
}

export function isAdMobSsvKeysUnavailable(error: unknown): boolean {
  return error instanceof AdMobSsvKeysUnavailableError
    || (error instanceof Error && (error.message === 'ssv_keys_unavailable' || error.message === 'ssv_keys_empty'));
}

type KeyResponse = { keys?: Array<{ keyId?: number; pem?: string; base64?: string }> };
type RewardFields = { transactionId: string; customData: string; adUnit: string | null };

/**
 * Google rotates SSV keys. Cache briefly.
 * Invalid signature → false (400). Key fetch / empty key set → throw (503).
 */
export class GoogleAdMobSsvVerifier implements AdMobSsvVerifier {
  private keys = new Map<string, string>();
  private fetchedAt = 0;
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async verify(input: AdMobSsvInput): Promise<boolean> {
    if (!/^\d{1,20}$/.test(input.keyId) || !input.signature || input.signedContent.length > 8192) return false;
    try {
      if (Date.now() - this.fetchedAt > 60 * 60_000 || !this.keys.has(input.keyId)) await this.refresh();
    } catch (error) {
      if (isAdMobSsvKeysUnavailable(error)) throw error;
      throw new AdMobSsvKeysUnavailableError('ssv_keys_unavailable');
    }
    try {
      const pem = this.keys.get(input.keyId);
      if (!pem) return false;
      const signature = Buffer.from(input.signature.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
      const verified = signedContentMatching(input.signedContent, createPublicKey(pem), signature);
      if (!verified) return false;
      const fields = rewardFields(verified);
      if (!fields) return false;
      input.transactionId = fields.transactionId;
      input.customData = fields.customData;
      input.adUnit = fields.adUnit;
      return true;
    } catch (error) {
      if (isAdMobSsvKeysUnavailable(error)) throw error;
      return false;
    }
  }

  private async refresh(): Promise<void> {
    const response = await this.fetchImpl('https://www.gstatic.com/admob/reward/verifier-keys.json', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new AdMobSsvKeysUnavailableError('ssv_keys_unavailable');
    const body = await response.json() as KeyResponse;
    const next = new Map<string, string>();
    for (const key of body.keys ?? []) {
      if (key.keyId == null) continue;
      const pem = key.pem ?? (key.base64 ? `-----BEGIN PUBLIC KEY-----\n${key.base64}\n-----END PUBLIC KEY-----` : null);
      if (pem) next.set(String(key.keyId), pem);
    }
    if (next.size === 0) throw new AdMobSsvKeysUnavailableError('ssv_keys_empty');
    this.keys = next; this.fetchedAt = Date.now();
  }
}

/** Google signs the decoded query. The request line may still be percent-encoded. */
function decodeSignedContent(value: string): string | null {
  if (!value.includes('%')) return null;
  try {
    const decoded = decodeURIComponent(value);
    return decoded === value ? null : decoded;
  } catch {
    return null;
  }
}

function duplicateKey(content: string, key: string): boolean {
  let count = 0;
  for (const pair of content.split('&')) if (pair.startsWith(`${key}=`)) count += 1;
  return count > 1;
}

function signedContentMatching(raw: string, key: KeyObject, signature: Buffer): string | null {
  if (cryptoVerify('sha256', Buffer.from(raw), key, signature)) return raw;
  const decoded = decodeSignedContent(raw);
  if (decoded && cryptoVerify('sha256', Buffer.from(decoded), key, signature)) return decoded;
  return null;
}

/** Reward fields come only from the exact query string whose signature matched. */
function rewardFields(content: string): RewardFields | null {
  const seen = new Map<string, string>();
  for (const pair of content.split('&')) {
    const eq = pair.indexOf('=');
    if (eq <= 0 || pair.includes('=', eq + 1)) return null;
    const key = pair.slice(0, eq);
    if (!key || seen.has(key) || key === 'signature' || key === 'key_id') return null;
    seen.set(key, pair.slice(eq + 1));
  }
  const transactionId = seen.get('transaction_id');
  const customData = seen.get('custom_data');
  if (!transactionId || !customData || transactionId.length > 256) return null;
  if (transactionId.includes('%') || customData.includes('%')) return null;
  const adUnit = seen.get('ad_unit') ?? null;
  if (adUnit?.includes('%')) return null;
  return { transactionId, customData, adUnit };
}

export function parseAdMobSsv(rawUrl: string): (AdMobSsvInput & { transactionId: string; customData: string; adUnit: string | null }) | null {
  const queryAt = rawUrl.indexOf('?');
  if (queryAt < 0) return null;
  const rawQuery = rawUrl.slice(queryAt + 1);
  const signatureMarker = rawQuery.indexOf('&signature=');
  if (signatureMarker < 1) return null;
  const params = new URLSearchParams(rawQuery);
  const signature = params.get('signature');
  const keyId = params.get('key_id');
  const signedContent = rawQuery.slice(0, signatureMarker);
  if (!signature || !keyId || duplicateKey(signedContent, 'transaction_id') || duplicateKey(signedContent, 'custom_data') || duplicateKey(signedContent, 'ad_unit')) return null;
  const fields = rewardFields(decodeSignedContent(signedContent) ?? signedContent);
  if (!fields) return null;
  return { signedContent, signature, keyId, ...fields };
}
