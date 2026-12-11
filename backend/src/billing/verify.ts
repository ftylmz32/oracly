/** Orchestrates platform routing for POST /v1/billing/verify. */

import type { AppConfig } from '../config.js';
import { createAppleStoreVerifier } from './apple-store.js';
import { isKnownProduct, isProductAllowedForPlatform } from './catalog.js';
import { fortuneAppleAllowedEnvironment } from './fortune-pack-store.js';
import { createGooglePlayVerifier } from './google-play.js';
import {
  billingResult,
  type BillingProviders,
  type BillingVerifyRequest,
  type BillingVerifyResult,
  type StoreVerifier,
} from './types.js';

/**
 * IOS-REL-06A — the ONLY App Store environment Premium accepts in this
 * process, from the service isolation (same rule as the IOS-REL-05A fortune
 * pack ledger): isolated Sandbox services (iOS review service, reading-billing
 * QA) → Sandbox; every other process → Production. A Sandbox / TestFlight
 * transaction therefore never creates a production Premium entitlement.
 */
export function premiumAppleAllowedEnvironment(
  config: Pick<AppConfig, 'iosReviewService' | 'readingBillingQa'>,
): 'Production' | 'Sandbox' {
  return fortuneAppleAllowedEnvironment(config);
}

/**
 * IOS-REL-06A (PO decision) — the iOS review service decides Premium from the
 * signed Sandbox transaction only (no App Store Server API, no private key;
 * the config.ts isolation gate keeps refusing an Apple private key there).
 */
export function premiumAppleJwsOnly(config: Pick<AppConfig, 'iosReviewService'>): boolean {
  return config.iosReviewService === true;
}

export function createBillingProviders(
  config: AppConfig,
  overrides: BillingProviders = {},
): { google: StoreVerifier; apple: StoreVerifier } {
  return {
    google:
      overrides.google ??
      createGooglePlayVerifier({
        packageName: config.playPackageName,
        credentials: config.googlePlayCredentials,
        useApplicationDefaultCredentials: config.googlePlayUseAdc,
      }),
    apple:
      overrides.apple ??
      createAppleStoreVerifier({
        bundleId: config.appleBundleId,
        appAppleId: config.appleAppAppleId,
        issuerId: config.appleIssuerId,
        keyId: config.appleKeyId,
        privateKey: config.applePrivateKey,
        rootCertificates: config.appleRootCertificates,
        preferEnvironment: config.applePreferEnvironment,
        allowedEnvironment: premiumAppleAllowedEnvironment(config),
        jwsOnlySandbox: premiumAppleJwsOnly(config),
      }),
  };
}

export async function verifyPurchase(
  request: BillingVerifyRequest,
  providers: { google: StoreVerifier; apple: StoreVerifier },
): Promise<BillingVerifyResult> {
  if (!isKnownProduct(request.productId)) {
    return billingResult('unverified', 'unknown_product');
  }
  // PART 4B REPAIR A — the single authoritative platform/product gate.
  // Rejected here, before any provider call, so an iOS request for a
  // platform-restricted product (e.g. lifetime) never reaches Apple at
  // all, never mind gets evaluated against a real signed transaction.
  if (!isProductAllowedForPlatform(request.productId, request.platform)) {
    return billingResult('unverified', 'platform_product_mismatch');
  }
  if (request.platform === 'android') {
    if (!providers.google.configured) {
      return billingResult('unverified', 'provider_not_configured');
    }
    return providers.google.verify(request);
  }
  if (!providers.apple.configured) {
    return billingResult('unverified', 'provider_not_configured');
  }
  return providers.apple.verify(request);
}