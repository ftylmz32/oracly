/**
 * Store decision for a consumable fortune pack.
 * Premium subscription verification is a different module and is not used here.
 * Tests supply fixtures. Live product ids are not hardcoded.
 */
import { GoogleAuth } from 'google-auth-library';
import {
  AppStoreServerAPIClient,
  Environment,
  SignedDataVerifier,
  Type,
  type JWSTransactionDecodedPayload,
} from '@apple/app-store-server-library';
import type { AppConfig } from '../config.js';
import {
  PLAY_APPLICATION_NOT_FOUND_REASON,
  PLAY_NOT_FOUND_UNCONFIRMED_REASON,
  PLAY_TOKEN_TIMEOUT_MS,
  PLAY_VERIFY_REQUEST_TIMEOUT_MS,
  classifyPlayNotFoundResponse,
  playErrorReasons,
} from './google-play.js';
import { withTimeout } from './with-timeout.js';

const PLAY_SCOPE = 'https://www.googleapis.com/auth/androidpublisher';
const PLAY_BASE =
  'https://androidpublisher.googleapis.com/androidpublisher/v3/applications';

export type FortuneVerification =
  | {
      kind: 'purchased';
      canonicalId: string;
      productId: string;
      storeAppId: string;
      externalAccountId: string | null;
      alreadyFinished: boolean;
    }
  | { kind: 'pending'; reason: string }
  | { kind: 'inactive'; reason: string; canonicalId: string }
  | { kind: 'rejected'; reason: string }
  | { kind: 'unavailable'; reason: string };

export type FortuneVerifyInput = {
  platform: 'android' | 'ios';
  productId: string;
  purchaseToken: string;
  transactionId?: string;
  expectedPackageName: string;
  expectedBundleId: string | null;
};

export interface FortunePackVerifier {
  verify(input: FortuneVerifyInput): Promise<FortuneVerification>;
  finish(input: {
    platform: 'android' | 'ios';
    productId: string;
    purchaseToken: string;
    canonicalId: string;
  }): Promise<'finished' | 'pending' | 'inactive'>;
}

/**
 * Play consume success is an empty 2xx body.
 * 409 is concurrentUpdate: retry, it is not proof the item was consumed.
 * 410 is purchaseTokenNoLongerValid: the token is gone, not "already consumed".
 * https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.products/consume
 * https://developers.google.com/android-publisher/api-ref/rest/v3/purchases.subscriptions
 */
export function classifyPlayConsumeHttp(status: number): 'finished' | 'pending' | 'recheck' {
  if (status >= 200 && status < 300) return 'finished';
  if (status === 409) return 'pending';
  if (status === 410) return 'recheck';
  return 'pending';
}

export function evaluatePlayConsumable(
  body: Record<string, unknown>,
  expected: { packageName: string; productId: string; purchaseToken: string },
): FortuneVerification {
  const token = expected.purchaseToken.trim();
  if (!token || !expected.packageName.trim()) {
    return { kind: 'rejected', reason: 'invalid_store_purchase' };
  }
  const packageName = asString(body.packageName);
  if (packageName && packageName !== expected.packageName) {
    return { kind: 'rejected', reason: 'package_mismatch' };
  }
  const productId = asString(body.productId);
  if (productId && productId !== expected.productId) {
    return { kind: 'rejected', reason: 'product_mismatch' };
  }
  const purchaseState = Number(body.purchaseState);
  if (purchaseState === 2) return { kind: 'pending', reason: 'product_pending' };
  if (purchaseState === 1) {
    return { kind: 'inactive', reason: 'product_canceled', canonicalId: token };
  }
  if (purchaseState !== 0) return { kind: 'rejected', reason: 'unknown_purchase_state' };
  return {
    kind: 'purchased',
    canonicalId: token,
    productId: expected.productId,
    storeAppId: expected.packageName,
    externalAccountId: asString(body.obfuscatedExternalAccountId),
    alreadyFinished: Number(body.consumptionState) === 1,
  };
}

export type FortuneAppleEnvironment = 'Production' | 'Sandbox';

/** IOS-REL-05A — App Store environment refused for this ledger (no credit, no revoke). */
export const FORTUNE_APPLE_ENVIRONMENT_NOT_ALLOWED = 'environment_not_allowed';
/** IOS-REL-05A — APPLE_IAP_ENVIRONMENT disagrees with the service isolation: closed before any call. */
export const FORTUNE_APPLE_ENVIRONMENT_MISCONFIGURED = 'apple_environment_misconfigured';

/**
 * IOS-REL-05A — the ONLY App Store environment this process's fortune-pack
 * ledger accepts. The existing isolated Sandbox services (iOS review
 * service, reading-billing QA) → Sandbox; every other process → Production,
 * so a Sandbox / TestFlight transaction never writes a production credit.
 */
export function fortuneAppleAllowedEnvironment(
  config: Pick<AppConfig, 'iosReviewService' | 'readingBillingQa'>,
): FortuneAppleEnvironment {
  return config.iosReviewService === true || config.readingBillingQa === true ? 'Sandbox' : 'Production';
}

export function evaluateAppleConsumable(
  payload: {
    bundleId?: string | null;
    productId?: string | null;
    transactionId?: string | null;
    type?: string | null;
    revocationDate?: number | null;
    appAccountToken?: string | null;
    inAppOwnershipType?: string | null;
    environment?: string | null;
  },
  expected: {
    bundleId: string;
    productId: string;
    /** Environment this ledger accepts (fortuneAppleAllowedEnvironment). */
    allowedEnvironment: FortuneAppleEnvironment;
    /** Environment whose verifier accepted the signed transaction. */
    verifiedEnvironment: FortuneAppleEnvironment;
  },
): FortuneVerification {
  // IOS-REL-05A — FIRST check, before the revocation → inactive branch, so a
  // wrong-environment transaction can never reach grant or settleInactive.
  if (
    expected.verifiedEnvironment !== expected.allowedEnvironment ||
    typeof payload.environment !== 'string' ||
    payload.environment !== expected.allowedEnvironment
  ) {
    return { kind: 'rejected', reason: FORTUNE_APPLE_ENVIRONMENT_NOT_ALLOWED };
  }
  if (!expected.bundleId.trim()) return { kind: 'rejected', reason: 'bundle_mismatch' };
  if (payload.bundleId && payload.bundleId !== expected.bundleId) {
    return { kind: 'rejected', reason: 'bundle_mismatch' };
  }
  if (!payload.productId || payload.productId !== expected.productId) {
    return { kind: 'rejected', reason: 'product_mismatch' };
  }
  const transactionId = payload.transactionId?.trim() ?? '';
  if (!transactionId) return { kind: 'rejected', reason: 'missing_transaction_id' };
  if (payload.revocationDate != null) {
    return { kind: 'inactive', reason: 'revoked', canonicalId: transactionId };
  }
  if (payload.type !== Type.CONSUMABLE && payload.type !== 'Consumable') {
    return { kind: 'rejected', reason: 'not_consumable' };
  }
  if (payload.inAppOwnershipType && payload.inAppOwnershipType !== 'PURCHASED') {
    return { kind: 'rejected', reason: 'ownership_mismatch' };
  }
  return {
    kind: 'purchased',
    canonicalId: transactionId,
    productId: expected.productId,
    storeAppId: expected.bundleId,
    externalAccountId: asString(payload.appAccountToken),
    alreadyFinished: false,
  };
}

/** Tests only: replaces the App Store signed-data verification / Server API read (production omits both). */
export type FortuneAppleSeams = {
  verifyAppleJws?: (jws: string, environment: Environment) => Promise<JWSTransactionDecodedPayload>;
  getAppleTransactionInfo?: (
    transactionId: string,
    environment: Environment,
  ) => Promise<{ signedTransactionInfo?: string | null }>;
};

export function createFortunePackVerifier(
  config: AppConfig,
  seams: { fetchImpl?: typeof fetch; getAccessToken?: () => Promise<string> } & FortuneAppleSeams = {},
): FortunePackVerifier {
  const fetchImpl = seams.fetchImpl ?? fetch;
  const appleSeams: FortuneAppleSeams = {
    verifyAppleJws: seams.verifyAppleJws,
    getAppleTransactionInfo: seams.getAppleTransactionInfo,
  };
  return {
    async verify(input) {
      if (input.platform === 'android') return verifyAndroid(config, input, fetchImpl, seams.getAccessToken);
      return verifyApple(config, input, appleSeams);
    },
    async finish(input) {
      if (input.platform === 'ios') return 'pending';
      return consumeAndroid(config, input, fetchImpl, seams.getAccessToken);
    },
  };
}

async function verifyAndroid(
  config: AppConfig,
  input: FortuneVerifyInput,
  fetchImpl: typeof fetch,
  getAccessToken?: () => Promise<string>,
): Promise<FortuneVerification> {
  if (!playConfigured(config) || input.expectedPackageName !== config.playPackageName) {
    return { kind: 'unavailable', reason: 'provider_not_configured' };
  }
  try {
    const token = await accessToken(config, getAccessToken);
    const url =
      `${PLAY_BASE}/${encodeURIComponent(config.playPackageName)}` +
      `/purchases/products/${encodeURIComponent(input.productId)}` +
      `/tokens/${encodeURIComponent(input.purchaseToken)}`;
    const res = await fetchImpl(url, { headers: { authorization: `Bearer ${token}` } });
    if (res.status === 404 || res.status === 410) {
      // D-209 (ACK R1) — only 410 Gone is definitive (credits may be revoked
      // by the service). applicationNotFound is our configuration and any
      // other 404 may come from a wrong package / target: unavailable, so the
      // service returns an error (retry) and never revokes a credit.
      const kind = await classifyPlayNotFoundResponse(res);
      if (kind === 'definitive') {
        return { kind: 'inactive', reason: 'not_found', canonicalId: input.purchaseToken.trim() };
      }
      return {
        kind: 'unavailable',
        reason: kind === 'config' ? PLAY_APPLICATION_NOT_FOUND_REASON : PLAY_NOT_FOUND_UNCONFIRMED_REASON,
      };
    }
    if (!res.ok) return { kind: 'unavailable', reason: `play_http_${res.status}` };
    const body = (await res.json()) as Record<string, unknown>;
    return evaluatePlayConsumable(body, {
      packageName: config.playPackageName,
      productId: input.productId,
      purchaseToken: input.purchaseToken,
    });
  } catch {
    return { kind: 'unavailable', reason: 'provider_unavailable' };
  }
}

async function consumeAndroid(
  config: AppConfig,
  input: { productId: string; purchaseToken: string },
  fetchImpl: typeof fetch,
  getAccessToken?: () => Promise<string>,
): Promise<'finished' | 'pending' | 'inactive'> {
  if (!playConfigured(config)) return 'pending';
  try {
    const token = await accessToken(config, getAccessToken);
    const url =
      `${PLAY_BASE}/${encodeURIComponent(config.playPackageName)}` +
      `/purchases/products/${encodeURIComponent(input.productId)}` +
      `/tokens/${encodeURIComponent(input.purchaseToken)}:consume`;
    const res = await fetchImpl(url, { method: 'POST', headers: { authorization: `Bearer ${token}` } });
    const classified = classifyPlayConsumeHttp(res.status);
    if (classified === 'finished') return 'finished';
    if (classified === 'pending') return 'pending';
    const current = await verifyAndroid(
      config,
      {
        platform: 'android',
        productId: input.productId,
        purchaseToken: input.purchaseToken,
        expectedPackageName: config.playPackageName,
        expectedBundleId: null,
      },
      fetchImpl,
      getAccessToken,
    );
    if (current.kind === 'purchased' && current.alreadyFinished) return 'finished';
    if (current.kind === 'inactive') return 'inactive';
    return 'pending';
  } catch {
    return 'pending';
  }
}

async function verifyApple(
  config: AppConfig,
  input: FortuneVerifyInput,
  seams: FortuneAppleSeams,
): Promise<FortuneVerification> {
  if (!appleConfigured(config) || !config.appleBundleId || input.expectedBundleId !== config.appleBundleId) {
    return { kind: 'unavailable', reason: 'provider_not_configured' };
  }
  // IOS-REL-05A — fail closed before any App Store call when the configured
  // environment disagrees with this service's isolation.
  const allowedEnvironment = fortuneAppleAllowedEnvironment(config);
  if (config.applePreferEnvironment !== allowedEnvironment) {
    return { kind: 'unavailable', reason: FORTUNE_APPLE_ENVIRONMENT_MISCONFIGURED };
  }
  try {
    const loaded = await loadAppleTransaction(config, input, allowedEnvironment, seams);
    if (!loaded) return { kind: 'rejected', reason: 'transaction_not_found' };
    return evaluateAppleConsumable(loaded.payload, {
      bundleId: config.appleBundleId,
      productId: input.productId,
      allowedEnvironment,
      verifiedEnvironment: loaded.verifiedEnvironment,
    });
  } catch {
    return { kind: 'unavailable', reason: 'provider_unavailable' };
  }
}

/**
 * IOS-REL-05A — reads the transaction ONLY in the allowed environment (JWS
 * and Server API paths alike). There is no fallback to the other
 * environment; the verified environment is returned with the payload.
 */
async function loadAppleTransaction(
  config: AppConfig,
  input: FortuneVerifyInput,
  allowedEnvironment: FortuneAppleEnvironment,
  seams: FortuneAppleSeams,
): Promise<{ payload: JWSTransactionDecodedPayload; verifiedEnvironment: FortuneAppleEnvironment } | null> {
  const environment = allowedEnvironment === 'Sandbox' ? Environment.SANDBOX : Environment.PRODUCTION;
  const decode = (jws: string) =>
    seams.verifyAppleJws ? seams.verifyAppleJws(jws, environment) : decodeAppleJws(config, jws, environment);
  const verified = (payload: JWSTransactionDecodedPayload) => ({ payload, verifiedEnvironment: allowedEnvironment });
  if (looksLikeJws(input.purchaseToken)) {
    try {
      return verified(await decode(input.purchaseToken));
    } catch {
      return null;
    }
  }
  const transactionId = input.transactionId?.trim() || null;
  if (!transactionId) return null;
  try {
    const response = seams.getAppleTransactionInfo
      ? await seams.getAppleTransactionInfo(transactionId, environment)
      : await new AppStoreServerAPIClient(
          config.applePrivateKey!,
          config.appleKeyId!,
          config.appleIssuerId!,
          config.appleBundleId!,
          environment,
        ).getTransactionInfo(transactionId);
    if (!response.signedTransactionInfo) return null;
    return verified(await decode(response.signedTransactionInfo));
  } catch {
    return null;
  }
}

async function decodeAppleJws(
  config: AppConfig,
  jws: string,
  environment: Environment,
): Promise<JWSTransactionDecodedPayload> {
  if (environment === Environment.PRODUCTION && config.appleAppAppleId == null) {
    throw new Error('missing_app_apple_id');
  }
  const verifier = new SignedDataVerifier(
    config.appleRootCertificates,
    true,
    environment,
    config.appleBundleId!,
    config.appleAppAppleId ?? undefined,
  );
  return verifier.verifyAndDecodeTransaction(jws);
}

function playConfigured(config: AppConfig): boolean {
  return Boolean(config.playPackageName && (config.googlePlayCredentials || config.googlePlayUseAdc));
}

function appleConfigured(config: AppConfig): boolean {
  return Boolean(
    config.appleBundleId &&
      config.appleIssuerId &&
      config.appleKeyId &&
      config.applePrivateKey &&
      config.appleRootCertificates.length > 0,
  );
}

// ---------------------------------------------------------------- PO FIX 22: Play consumable client

export type PlayConsumableReadResult =
  | { status: 'ok'; body: Record<string, unknown> }
  | { status: 'not_found'; httpStatus: number; reasons: readonly string[] }
  | { status: 'unavailable'; reason: string };

export type PlayConsumableConsumeResult =
  | { status: 'consumed' }
  | { status: 'not_found'; httpStatus: number; reasons: readonly string[] }
  | { status: 'http_error'; httpStatus: number; reasons: readonly string[] }
  | { status: 'unavailable'; reason: string };

export interface PlayConsumableClient {
  read(input: { packageName: string; productId: string; purchaseToken: string }): Promise<PlayConsumableReadResult>;
  consume(input: { productId: string; purchaseToken: string }): Promise<PlayConsumableConsumeResult>;
}

export type PlayConsumableClientConfig = Pick<AppConfig, 'playPackageName' | 'googlePlayCredentials' | 'googlePlayUseAdc'>;

/**
 * Billing-owned `purchases.products.get` / `:consume` for the configured
 * package. Server configuration only: no fetch, token or lookup seam can be
 * injected, and the token comes from the same `accessToken` site as fortune
 * packs. Another package is refused before any network call. 404 / 410 carry
 * the status and error reasons so callers classify them with
 * `classifyPlayNotFound` (only 410 is definitive).
 */
export function createPlayConsumableClient(config: PlayConsumableClientConfig): PlayConsumableClient {
  const packageName = typeof config?.playPackageName === 'string' ? config.playPackageName : '';
  const credentials = config?.googlePlayCredentials ?? null;
  const configured = Boolean(packageName && (credentials || config?.googlePlayUseAdc === true));
  const tokenConfig = { googlePlayCredentials: credentials };
  const urlFor = (productId: string, purchaseToken: string) =>
    `${PLAY_BASE}/${encodeURIComponent(packageName)}` +
    `/purchases/products/${encodeURIComponent(productId)}` +
    `/tokens/${encodeURIComponent(purchaseToken)}`;
  const send = async (url: string, method: 'GET' | 'POST'): Promise<Response> => {
    const token = await withTimeout(accessToken(tokenConfig), PLAY_TOKEN_TIMEOUT_MS);
    return fetch(url, {
      method,
      headers: { authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(PLAY_VERIFY_REQUEST_TIMEOUT_MS),
    });
  };
  return Object.freeze({
    async read(input: { packageName: string; productId: string; purchaseToken: string }): Promise<PlayConsumableReadResult> {
      if (!configured) return { status: 'unavailable', reason: 'provider_not_configured' };
      if (input.packageName !== packageName) return { status: 'unavailable', reason: 'package_not_configured' };
      try {
        const res = await send(urlFor(input.productId, input.purchaseToken), 'GET');
        if (res.status === 404 || res.status === 410) {
          return { status: 'not_found', httpStatus: res.status, reasons: await playErrorReasons(res) };
        }
        if (!res.ok) return { status: 'unavailable', reason: `play_http_${res.status}` };
        const body: unknown = await res.json();
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          return { status: 'unavailable', reason: 'play_response_invalid' };
        }
        return { status: 'ok', body: body as Record<string, unknown> };
      } catch {
        return { status: 'unavailable', reason: 'provider_unavailable' };
      }
    },
    async consume(input: { productId: string; purchaseToken: string }): Promise<PlayConsumableConsumeResult> {
      if (!configured) return { status: 'unavailable', reason: 'provider_not_configured' };
      try {
        const res = await send(`${urlFor(input.productId, input.purchaseToken)}:consume`, 'POST');
        if (res.ok) return { status: 'consumed' };
        const reasons = await playErrorReasons(res);
        if (res.status === 404 || res.status === 410) return { status: 'not_found', httpStatus: res.status, reasons };
        return { status: 'http_error', httpStatus: res.status, reasons };
      } catch {
        return { status: 'unavailable', reason: 'provider_unavailable' };
      }
    },
  });
}

async function accessToken(
  config: Pick<AppConfig, 'googlePlayCredentials'>,
  override?: () => Promise<string>,
): Promise<string> {
  if (override) return override();
  const auth = config.googlePlayCredentials
    ? new GoogleAuth({ credentials: config.googlePlayCredentials, scopes: [PLAY_SCOPE] })
    : new GoogleAuth({ scopes: [PLAY_SCOPE] });
  const client = await auth.getClient();
  const token = await client.getAccessToken();
  if (!token.token) throw new Error('missing_access_token');
  return token.token;
}

function looksLikeJws(value: string): boolean {
  return value.split('.').length === 3;
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}
