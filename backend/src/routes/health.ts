import type { FastifyInstance } from 'fastify';
import type { AppCheckVerifier } from '../auth/app-check.js';
import type { AppConfig } from '../config.js';
import { premiumAppleEnvironment } from '../billing/apple-store.js';
import {
  createBillingProviders,
  premiumAppleAllowedEnvironment,
  premiumAppleJwsOnly,
} from '../billing/verify.js';

export type ReadinessCapabilities = {
  alive: true;
  authenticationConfigured: boolean;
  appCheckConfigured: boolean;
  textProviderConfigured: boolean;
  visionConfigured: boolean;
  imageGenerationConfigured: boolean;
  readingStagingConfigured: boolean;
  readingDurabilityConfigured: boolean;
  /**
   * Observability only — never gates the /ready status code. A deployment
   * can be "ready" for AI traffic while billing verification is still
   * unconfigured; these booleans make that otherwise-invisible state
   * checkable without exposing any credential value.
   */
  billingGoogleConfigured: boolean;
  /**
   * IOS-REL-06A — true ONLY when Apple Premium verification runs through the
   * App Store Server API (complete Server API configuration, key included).
   * JWS-only signed-data verification (isolated iOS review service) is NOT
   * Server API availability and reports false here; see `billingAppleMode`.
   */
  billingAppleConfigured: boolean;
  /** IOS-REL-06A — how Apple Premium is verified in this process. */
  billingAppleMode: BillingAppleMode;
};

/**
 * IOS-REL-06A — `server_api`: SignedDataVerifier + App Store Server API;
 * `jws_only`: SignedDataVerifier only (no Server API call, no private key);
 * `unconfigured`: Apple Premium verification fails closed;
 * `misconfigured`: credentials present, but the App Store environment
 * configuration is rejected by Premium (`premiumAppleEnvironment` not ok —
 * APPLE_IAP_ENVIRONMENT ≠ service-isolation environment, or JWS-only outside
 * Sandbox), so every Premium verification fails closed before any call.
 */
export type BillingAppleMode =
  | 'server_api'
  | 'jws_only'
  | 'unconfigured'
  | 'misconfigured';

/**
 * Liveness vs readiness. Never expose secret values — only booleans.
 */
export async function registerHealth(
  app: FastifyInstance,
  config: AppConfig,
  appCheck?: AppCheckVerifier,
): Promise<void> {
  app.get('/health', async () => ({ status: 'ok' }));

  app.get('/ready', async (_request, reply) => {
    const capabilities = readinessCapabilities(config, appCheck);
    const ready =
      capabilities.authenticationConfigured &&
      capabilities.appCheckConfigured &&
      capabilities.textProviderConfigured &&
      (config.appEnv === 'development' ||
        (capabilities.readingStagingConfigured &&
          capabilities.readingDurabilityConfigured));
    if (!ready) {
      return reply.code(503).send({
        status: 'not_ready',
        capabilities,
      });
    }
    return { status: 'ready', capabilities };
  });
}

export function readinessCapabilities(
  config: AppConfig,
  appCheck?: AppCheckVerifier,
): ReadinessCapabilities {
  const authenticationConfigured =
    config.authMode === 'hs256' ||
    config.authMode === 'jwks' ||
    config.authMode === 'bypass' ||
    (config.appEnv === 'development' && config.authMode === 'opaque');
  const appCheckConfigured =
    !config.appCheckRequired ||
    (appCheck != null && appCheck.mode !== 'fail_closed');
  const textProviderConfigured = Boolean(config.openaiApiKey);
  const visionConfigured =
    textProviderConfigured && config.openaiVision === true;
  const imageGenerationConfigured =
    textProviderConfigured && Boolean(config.openaiImageModel.trim());
  const billingProviders = createBillingProviders(config);
  const appleJwsOnly = premiumAppleJwsOnly(config);
  const billingAppleMode = appleBillingMode(
    billingProviders.apple.configured,
    appleJwsOnly,
    // Same decision the verifier makes before any decode / App Store call.
    premiumAppleEnvironment({
      preferEnvironment: config.applePreferEnvironment,
      allowedEnvironment: premiumAppleAllowedEnvironment(config),
      jwsOnlySandbox: appleJwsOnly,
    }).ok,
  );
  const readingStagingConfigured = Boolean(config.readingStagingBucket);
  const readingDurabilityConfigured = Boolean(
    config.readingTaskQueue &&
      config.readingTaskTargetUrl &&
      config.readingTaskAudience &&
      config.readingTaskServiceAccount,
  );
  return {
    alive: true,
    authenticationConfigured,
    appCheckConfigured,
    textProviderConfigured,
    visionConfigured,
    imageGenerationConfigured,
    readingStagingConfigured,
    readingDurabilityConfigured,
    billingGoogleConfigured: billingProviders.google.configured,
    billingAppleConfigured: billingAppleMode === 'server_api',
    billingAppleMode,
  };
}

/**
 * IOS-REL-06A — the verifier's `configured` means "can verify" in either
 * mode; in JWS-only mode it holds without any Server API key, so it is split
 * here instead of being reported as Server API availability. A configured
 * verifier whose environment policy is rejected is `misconfigured`, never a
 * working mode.
 */
export function appleBillingMode(
  verifierConfigured: boolean,
  jwsOnly: boolean,
  environmentOk: boolean,
): BillingAppleMode {
  if (!verifierConfigured) return 'unconfigured';
  if (!environmentOk) return 'misconfigured';
  return jwsOnly ? 'jws_only' : 'server_api';
}
