/** Google Play Developer API entitlement verification. */

import { GoogleAuth, type JWTInput } from 'google-auth-library';
import { isKnownProduct, isProductAllowedForPlatform, productKind } from './catalog.js';
import { acknowledgePlayPurchase } from './google-play-acknowledge.js';
import { readPlayAccountTag } from './play-account-tag.js';
import { withTimeout } from './with-timeout.js';
import {
  billingResult,
  type BillingVerifyRequest,
  type BillingVerifyResult,
  type PlayAcknowledgeResult,
  type StoreVerifier,
} from './types.js';

const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const PLAY_BASE =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export type GooglePlayConfig = {
  packageName: string;
  /** Parsed service-account JSON, or null when not configured. */
  credentials: JWTInput | null;
  /**
   * Explicit opt-in: use Application Default Credentials (e.g. the Cloud
   * Run runtime service account) instead of a parsed service-account JSON.
   * Only takes effect when `credentials` is absent — explicit credentials
   * always take precedence. Never inferred from NODE_ENV/APP_ENV.
   */
  useApplicationDefaultCredentials?: boolean;
  fetchImpl?: typeof fetch;
  /** Test seam: override access-token acquisition. */
  getAccessToken?: () => Promise<string>;
  /** G10C test seam: upper bound of one verify HTTP call (default 20 s). */
  requestTimeoutMs?: number;
  /** G10C test seam: upper bound of one access-token call (default 10 s). */
  tokenTimeoutMs?: number;
};

/** G10C — one Play verify HTTP call (headers + body). Same order as the ack call. */
export const PLAY_VERIFY_REQUEST_TIMEOUT_MS = 20 * 1000;
/** G10C — one access-token acquisition, applied at the call site only. */
export const PLAY_TOKEN_TIMEOUT_MS = 10 * 1000;

export function createGooglePlayVerifier(
  config: GooglePlayConfig,
): StoreVerifier {
  const fetchImpl = config.fetchImpl ?? fetch;
  const requestTimeoutMs = config.requestTimeoutMs ?? PLAY_VERIFY_REQUEST_TIMEOUT_MS;
  const tokenTimeoutMs = config.tokenTimeoutMs ?? PLAY_TOKEN_TIMEOUT_MS;
  let auth: GoogleAuth | null = null;

  const getToken =
    config.getAccessToken ??
    (async () => {
      if (config.credentials) {
        auth ??= new GoogleAuth({
          credentials: config.credentials,
          scopes: [PLAY_SCOPE],
        });
      } else if (config.useApplicationDefaultCredentials) {
        // No `credentials` field — google-auth-library resolves ADC itself
        // (the attached Cloud Run service account, or a local ADC file).
        auth ??= new GoogleAuth({ scopes: [PLAY_SCOPE] });
      } else {
        throw new Error('missing_credentials');
      }
      const client = await auth.getClient();
      const token = await client.getAccessToken();
      if (!token.token) throw new Error('missing_access_token');
      return token.token;
    });

  return {
    get configured() {
      return Boolean(
        config.packageName &&
          (config.credentials || config.useApplicationDefaultCredentials),
      );
    },
    async verify(request: BillingVerifyRequest): Promise<BillingVerifyResult> {
      if (!this.configured) {
        return billingResult('unverified', 'provider_not_configured');
      }
      if (!isKnownProduct(request.productId)) {
        return billingResult('unverified', 'unknown_product');
      }
      // PART 4B REPAIR A — defense-in-depth mirror of verify.ts's central
      // gate (Android currently allows every known product, so this is a
      // no-op today; it future-proofs against a later Android-restricted
      // product the same way the Apple side is now protected).
      if (!isProductAllowedForPlatform(request.productId, request.platform)) {
        return billingResult('unverified', 'platform_product_mismatch');
      }
      const kind = productKind(request.productId)!;
      try {
        // G10C — bounded at the call site; token selection above is unchanged.
        // A timeout throws → provider_unavailable (retry, never written).
        const accessToken = await withTimeout(getToken(), tokenTimeoutMs);
        if (kind === 'subscription') {
          return await verifySubscription(
            fetchImpl,
            config.packageName,
            accessToken,
            request,
            requestTimeoutMs,
          );
        }
        return await verifyProduct(
          fetchImpl,
          config.packageName,
          accessToken,
          request,
          requestTimeoutMs,
        );
      } catch {
        return billingResult('error', 'provider_unavailable');
      }
    },
    async acknowledge(request: BillingVerifyRequest): Promise<PlayAcknowledgeResult> {
      if (!this.configured) return { ok: false, permanent: false, already: false };
      const kind = productKind(request.productId);
      if (!kind) return { ok: false, permanent: true, already: false };
      try {
        const accessToken = await withTimeout(getToken(), tokenTimeoutMs);
        return acknowledgePlayPurchase(
          fetchImpl,
          config.packageName,
          accessToken,
          request,
          kind,
        );
      } catch {
        return { ok: false, permanent: false, already: false };
      }
    },
  };
}

async function verifySubscription(
  fetchImpl: typeof fetch,
  packageName: string,
  accessToken: string,
  request: BillingVerifyRequest,
  timeoutMs: number,
): Promise<BillingVerifyResult> {
  const url =
    `${PLAY_BASE}/${encodeURIComponent(packageName)}` +
    `/purchases/subscriptionsv2/tokens/${encodeURIComponent(request.purchaseToken)}`;
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404 || res.status === 410) {
    return notFoundResult(res);
  }
  if (!res.ok) {
    return billingResult('error', `play_http_${res.status}`);
  }
  const body = (await res.json()) as Record<string, unknown>;
  const lineItems = Array.isArray(body.lineItems) ? body.lineItems : [];
  const matching = collectMatchingLineItems(lineItems, request.productId);
  if (matching.length === 0) {
    return billingResult('unverified', 'product_mismatch');
  }

  const state = String(body.subscriptionState ?? '');

  // Grace: matching product is enough; Play state is authoritative for access.
  if (state === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD') {
    return stampAck(billingResult('active', 'grace_period'), body.acknowledgementState, body);
  }
  if (state === 'SUBSCRIPTION_STATE_PENDING') {
    return billingResult('pending', 'subscription_pending');
  }
  if (state === 'SUBSCRIPTION_STATE_EXPIRED') {
    return billingResult('expired', 'subscription_expired');
  }
  if (
    state === 'SUBSCRIPTION_STATE_ON_HOLD' ||
    state === 'SUBSCRIPTION_STATE_PAUSED' ||
    state === 'SUBSCRIPTION_STATE_PENDING_PURCHASE_CANCELED'
  ) {
    return billingResult('inactive', state.toLowerCase());
  }

  if (
    state !== 'SUBSCRIPTION_STATE_ACTIVE' &&
    state !== 'SUBSCRIPTION_STATE_CANCELED'
  ) {
    return billingResult('unverified', 'unknown_subscription_state');
  }

  const selected = selectBestMatchingLineItem(matching);
  if (selected == null) {
    return billingResult('unverified', 'missing_expiry');
  }
  const now = Date.now();
  if (selected.expiryMs > now) {
    const result = state === 'SUBSCRIPTION_STATE_ACTIVE'
      ? billingResult('active', 'subscription_active', selected.expiryMs)
      : billingResult('active', 'canceled_still_entitled', selected.expiryMs);
    return stampAck(result, body.acknowledgementState, body);
  }
  return state === 'SUBSCRIPTION_STATE_ACTIVE'
    ? billingResult('expired', 'subscription_past_expiry', selected.expiryMs)
    : billingResult('expired', 'canceled_expired', selected.expiryMs);
}

type MatchingLineItem = {
  item: Record<string, unknown>;
  expiryMs: number | null;
};

function collectMatchingLineItems(
  lineItems: unknown[],
  productId: string,
): MatchingLineItem[] {
  const out: MatchingLineItem[] = [];
  for (const raw of lineItems) {
    if (!raw || typeof raw !== 'object') continue;
    const item = raw as Record<string, unknown>;
    if (String(item.productId ?? '') !== productId) continue;
    const expiryMs = parseExpiry(item.expiryTime ?? item.expiryTimeMillis);
    out.push({ item, expiryMs });
  }
  return out;
}

/** Prefer future entitlement, then latest expiry. Ignore order. */
function selectBestMatchingLineItem(
  matching: MatchingLineItem[],
): { item: Record<string, unknown>; expiryMs: number } | null {
  const withExpiry = matching.filter(
    (m): m is MatchingLineItem & { expiryMs: number } => m.expiryMs != null,
  );
  if (withExpiry.length === 0) return null;
  const now = Date.now();
  const future = withExpiry.filter((m) => m.expiryMs > now);
  const pool = future.length > 0 ? future : withExpiry;
  pool.sort((a, b) => b.expiryMs - a.expiryMs);
  return pool[0];
}

async function verifyProduct(
  fetchImpl: typeof fetch,
  packageName: string,
  accessToken: string,
  request: BillingVerifyRequest,
  timeoutMs: number,
): Promise<BillingVerifyResult> {
  const url =
    `${PLAY_BASE}/${encodeURIComponent(packageName)}` +
    `/purchases/products/${encodeURIComponent(request.productId)}` +
    `/tokens/${encodeURIComponent(request.purchaseToken)}`;
  const res = await fetchImpl(url, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404 || res.status === 410) {
    return notFoundResult(res);
  }
  if (!res.ok) {
    return billingResult('error', `play_http_${res.status}`);
  }
  const body = (await res.json()) as Record<string, unknown>;
  // purchaseState: 0 purchased, 1 canceled, 2 pending
  const purchaseState = Number(body.purchaseState);
  if (purchaseState === 2) {
    return billingResult('pending', 'product_pending');
  }
  if (purchaseState === 1) {
    return billingResult('inactive', 'product_canceled');
  }
  if (purchaseState !== 0) {
    return billingResult('unverified', 'unknown_purchase_state');
  }
  return stampAck(billingResult('active', 'product_purchased'), body.acknowledgementState, body);
}

/**
 * D-209 (ACK R1) — Play `404` / `410` classification. A purchase URL names the
 * package AND the token, so a single `404` can come from our own target
 * configuration (wrong / other package name, wrong Play application) as well
 * as from the token: it is never a definitive purchase answer.
 *  - error body reason `applicationNotFound` (Google API error envelope
 *    `error.errors[].reason` or `error.details[].reason`) → our configuration
 *    (`error` / PLAY_APPLICATION_NOT_FOUND_REASON; classifyReverify `config`);
 *  - `410 Gone` → the package resolved and Play reports the purchase as gone:
 *    definitive (`inactive` / `not_found`, unchanged contract);
 *  - any other `404` (any body, no body, unparsable body) →
 *    `error` / PLAY_NOT_FOUND_UNCONFIRMED_REASON: retried with the existing
 *    backoff and, at the end of the existing budget, stalled (recoverable) —
 *    never closed, never written onto an entitlement (fail-closed).
 * The body is only read for its reason strings; nothing is logged or kept.
 */
export const PLAY_APPLICATION_NOT_FOUND_REASON = 'play_application_not_found';
export const PLAY_NOT_FOUND_UNCONFIRMED_REASON = 'play_not_found_unconfirmed';

/**
 * D-209 (ACK R1) — shared, pure classification of a Play `404` / `410`
 * answer (premium verifier, fortune pack store, reading consumable read):
 *  - `config`: the error body names `applicationNotFound` (our package /
 *    application) — whatever the status;
 *  - `definitive`: `410 Gone` — the purchase is gone;
 *  - `unconfirmed`: every other `404` (and any other status passed in) —
 *    never a definitive purchase answer (fail-closed).
 */
export type PlayNotFoundClass = 'config' | 'definitive' | 'unconfirmed';

export function classifyPlayNotFound(status: number, reasons: readonly string[]): PlayNotFoundClass {
  if (reasons.includes('applicationNotFound')) return 'config';
  if (status === 410) return 'definitive';
  return 'unconfirmed';
}

/** Reads the error body (reasons only) and classifies a Play 404 / 410. */
export async function classifyPlayNotFoundResponse(res: Response): Promise<PlayNotFoundClass> {
  return classifyPlayNotFound(res.status, await playErrorReasons(res));
}

async function notFoundResult(res: Response): Promise<BillingVerifyResult> {
  const kind = await classifyPlayNotFoundResponse(res);
  if (kind === 'config') return billingResult('error', PLAY_APPLICATION_NOT_FOUND_REASON);
  if (kind === 'definitive') return billingResult('inactive', 'not_found');
  return billingResult('error', PLAY_NOT_FOUND_UNCONFIRMED_REASON);
}

/** Reason strings of a Google API error body; [] when absent or unreadable. */
export async function playErrorReasons(res: Response): Promise<string[]> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return [];
  }
  const error = body && typeof body === 'object' ? (body as { error?: unknown }).error : undefined;
  if (!error || typeof error !== 'object') return [];
  const out: string[] = [];
  for (const key of ['errors', 'details'] as const) {
    const list = (error as Record<string, unknown>)[key];
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, 16)) {
      const reason = item && typeof item === 'object' ? (item as { reason?: unknown }).reason : undefined;
      if (typeof reason === 'string') out.push(reason);
    }
  }
  return out;
}

function stampAck(
  result: BillingVerifyResult,
  raw: unknown,
  body?: Record<string, unknown>,
): BillingVerifyResult {
  const pending = ackPending(raw);
  const tag = body ? readPlayAccountTag(body) : null;
  const stamped = pending == null ? result : { ...result, acknowledgementPending: pending };
  const tagged = tag ? { ...stamped, playAccountTag: tag } : stamped;
  // G10A — internal only: purchase time from the body already read
  // (one-time product `purchaseTimeMillis`, subscriptions v2 `startTime`).
  // Bounds the Play acknowledge budget; never sent on the verify wire.
  const purchaseTimeMs = body ? parseExpiry(body.purchaseTimeMillis ?? body.startTime) : null;
  if (purchaseTimeMs == null || purchaseTimeMs <= 0) return tagged;
  const timed: BillingVerifyResult & { purchaseTimeMs?: number } = { ...tagged };
  timed.purchaseTimeMs = purchaseTimeMs;
  return timed;
}

function ackPending(raw: unknown): boolean | null {
  if (raw == null) return null;
  if (raw === 0 || raw === '0' || raw === 'ACKNOWLEDGEMENT_STATE_PENDING') return true;
  if (raw === 1 || raw === '1' || raw === 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED') return false;
  return null;
}

function parseExpiry(raw: unknown): number | null {
  if (raw == null) return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw < 1e12 ? raw * 1000 : raw;
  }
  const s = String(raw).trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number(s);
    return n < 1e12 ? n * 1000 : n;
  }
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : null;
}