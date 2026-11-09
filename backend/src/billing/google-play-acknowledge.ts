/** Play acknowledgement. Runs only after the entitlement binding is durable. */

import type { BillingVerifyRequest, BillingVerifyResult } from './types.js';

const PLAY_BASE =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';
const ACK_TIMEOUT_MS = 8000;

export function stampAcknowledgement(
  result: BillingVerifyResult,
  body: Record<string, unknown>,
): BillingVerifyResult {
  const raw = body.acknowledgementState;
  if (raw == null) return result;
  const text = String(raw);
  if (text === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED' || text === '1') {
    result.acknowledgementPending = false;
  } else if (text === 'ACKNOWLEDGEMENT_STATE_PENDING' || text === '0') {
    result.acknowledgementPending = true;
  }
  return result;
}

export type PlayAcknowledgeOutcome =
  | 'acknowledged'
  | 'already_acknowledged'
  | 'failed';

/** Only an explicit Play statement counts. A bare HTTP 400 stays failed. */
export function classifyPlayAcknowledge(
  status: number,
  body: string,
): PlayAcknowledgeOutcome {
  if (status >= 200 && status < 300) return 'acknowledged';
  const text = body.toLowerCase();
  if (
    text.includes('already acknowledged') ||
    text.includes('acknowledgement_state_acknowledged') ||
    text.includes('"alreadyacknowledged"')
  ) {
    return 'already_acknowledged';
  }
  return 'failed';
}

export async function acknowledgePlayPurchase(input: {
  configured: boolean;
  packageName: string;
  knownProduct: boolean;
  kind: 'subscription' | 'lifetime' | null;
  fetchImpl: typeof fetch;
  getToken: () => Promise<string>;
  request: BillingVerifyRequest;
}): Promise<PlayAcknowledgeOutcome> {
  if (!input.configured || !input.knownProduct || !input.kind) return 'failed';
  const collection = input.kind === 'subscription' ? 'subscriptions' : 'products';
  const url =
    `${PLAY_BASE}/${encodeURIComponent(input.packageName)}` +
    `/purchases/${collection}/${encodeURIComponent(input.request.productId)}` +
    `/tokens/${encodeURIComponent(input.request.purchaseToken)}:acknowledge`;
  try {
    const accessToken = await input.getToken();
    const res = await input.fetchImpl(url, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${accessToken}`,
        'content-type': 'application/json',
      },
      body: '{}',
      signal: AbortSignal.timeout(ACK_TIMEOUT_MS),
    });
    const body = res.ok ? '' : await res.text().catch(() => '');
    return classifyPlayAcknowledge(res.status, body);
  } catch {
    return 'failed';
  }
}
