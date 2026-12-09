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

/** Upper bound of one acknowledge HTTP call. The outbox lease is longer. */
export const PLAY_ACK_REQUEST_TIMEOUT_MS = 20 * 1000;

/**
 * Why an acknowledge did not succeed. Internal only.
 * auth: 401/403 — our credentials or permissions, never the purchase itself.
 * rate_limited / server: 408, 429, 5xx — retry.
 * uncertain: network error or timeout — the request may have reached Play.
 * rejected: any other 4xx — Play refused this request; reverify decides.
 */
export type PlayAckFailure = 'auth' | 'rate_limited' | 'server' | 'uncertain' | 'rejected';

export type PlayAcknowledgeOutcome = PlayAcknowledgeResult & {
  failure?: PlayAckFailure;
  httpStatus?: number;
};

export async function acknowledgePlayPurchase(
  fetchImpl: typeof fetch,
  packageName: string,
  accessToken: string,
  request: BillingVerifyRequest,
  kind: ProductKind,
): Promise<PlayAcknowledgeOutcome> {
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
      signal: AbortSignal.timeout(PLAY_ACK_REQUEST_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, permanent: false, already: false, failure: 'uncertain' };
  }
  if (res.status === 204 || res.status === 200) {
    return { ok: true, permanent: false, already: false };
  }
  const text = await res.text().catch(() => '');
  const already = /already.?ack/i.test(text);
  if (already) return { ok: true, permanent: false, already: true };
  return { ok: false, already: false, ...classifyAckHttp(res.status), httpStatus: res.status };
}

/**
 * 401/403 is a credential or permission problem on our side: never permanent.
 * 408/429/5xx retry. Other 4xx stay `permanent` (Play refused the request),
 * but the outbox only stops automatic retries; it never drops the job.
 */
export function classifyAckHttp(status: number): { permanent: boolean; failure: PlayAckFailure } {
  if (status === 401 || status === 403) return { permanent: false, failure: 'auth' };
  if (status === 408 || status === 429) return { permanent: false, failure: 'rate_limited' };
  if (status >= 400 && status < 500) return { permanent: true, failure: 'rejected' };
  return { permanent: false, failure: 'server' };
}
