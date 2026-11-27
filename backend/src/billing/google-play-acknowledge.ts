/** Play acknowledge after a durable Premium entitlement write. */

import type { ProductKind } from './catalog.js';
import type {
  BillingVerifyRequest,
  PlayAcknowledgeResult,
} from './types.js';

const PLAY_BASE =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

/**
 * Official deadline is three days after the purchase reaches PURCHASED.
 * Pending purchases do not start that clock.
 * https://developer.android.com/google/play/billing/integrate
 */
export const PLAY_ACK_DEADLINE_MS = 3 * 24 * 60 * 60 * 1000;

export async function acknowledgePlayPurchase(
  fetchImpl: typeof fetch,
  packageName: string,
  accessToken: string,
  request: BillingVerifyRequest,
  kind: ProductKind,
): Promise<PlayAcknowledgeResult> {
  const product = encodeURIComponent(request.productId);
  const token = encodeURIComponent(request.purchaseToken);
  const pkg = encodeURIComponent(packageName);
  const resource = kind === 'subscription' ? 'subscriptions' : 'products';
  const url =
    `${PLAY_BASE}/${pkg}/purchases/${resource}/${product}/tokens/${token}:acknowledge`;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
    });
  } catch {
    return { ok: false, permanent: false, already: false };
  }
  if (res.status === 204 || res.status === 200) {
    return { ok: true, permanent: false, already: false };
  }
  const text = await res.text().catch(() => '');
  const already = /already.?ack/i.test(text);
  if (already) return { ok: true, permanent: false, already: true };
  const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429;
  return { ok: false, permanent, already: false };
}
