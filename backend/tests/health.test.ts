import { describe, expect, it } from 'vitest';
import { readinessCapabilities } from '../src/routes/health.js';
import { testApp, testConfig } from './helpers.js';

describe('health', () => {
  it('returns ok without secrets and without auth', async () => {
    const app = await testApp(testConfig());
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual({ status: 'ok' });
    expect(JSON.stringify(body).toLowerCase()).not.toContain('sk-');
    expect(JSON.stringify(body)).not.toContain('OPENAI');
    expect(JSON.stringify(body)).not.toContain('Authorization');
    await app.close();
  });

  it('readiness stays unauthenticated and hides configuration', async () => {
    const readyApp = await testApp(testConfig());
    const ready = await readyApp.inject({ method: 'GET', url: '/ready' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().status).toBe('ready');
    expect(ready.json().capabilities).toMatchObject({
      alive: true,
      authenticationConfigured: true,
      textProviderConfigured: true,
      visionConfigured: true,
      imageGenerationConfigured: true,
    });
    expect(JSON.stringify(ready.json()).toLowerCase()).not.toContain('sk-');
    expect(JSON.stringify(ready.json())).not.toContain('openai');
    await readyApp.close();

    const notReady = await testApp(
      testConfig({ APP_ENV: 'production', OPENAI_API_KEY: '' }),
    );
    const res = await notReady.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json().status).toBe('not_ready');
    expect(res.json().capabilities.textProviderConfigured).toBe(false);
    expect(JSON.stringify(res.json())).not.toContain('JWT');
    await notReady.close();

    const noVerifier = await testApp(testConfig({ APP_ENV: 'production' }));
    const blocked = await noVerifier.inject({ method: 'GET', url: '/ready' });
    expect(blocked.statusCode).toBe(503);
    expect(JSON.stringify(blocked.json())).not.toContain('openai');
    await noVerifier.close();

    const firebaseReady = await testApp(
      testConfig({
        APP_ENV: 'production',
        FIREBASE_PROJECT_ID: 'oracly-7f613',
        READING_STAGING_BUCKET: 'test-reading-staging',
        READING_TASK_QUEUE: 'test-reading-queue',
        READING_TASK_TARGET_URL: 'https://example.test/internal/reading-tasks/process',
        READING_TASK_SERVICE_ACCOUNT: 'worker@example.test',
      }),
    );
    const ok = await firebaseReady.inject({ method: 'GET', url: '/ready' });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().status).toBe('ready');
    expect(ok.json().capabilities.authenticationConfigured).toBe(true);
    expect(JSON.stringify(ok.json()).toLowerCase()).not.toContain('sk-');
    await firebaseReady.close();
  });

  it('reports billing provider configuration without gating readiness or leaking credentials', async () => {
    const unconfigured = await testApp(testConfig());
    const res1 = await unconfigured.inject({ method: 'GET', url: '/ready' });
    expect(res1.json().capabilities.billingGoogleConfigured).toBe(false);
    expect(res1.json().capabilities.billingAppleConfigured).toBe(false);
    // Billing being unconfigured must not block AI readiness.
    expect(res1.json().status).toBe('ready');
    await unconfigured.close();

    const googleConfigured = await testApp(
      testConfig({
        GOOGLE_PLAY_PACKAGE_NAME: 'app.oracly',
        GOOGLE_PLAY_SERVICE_ACCOUNT_JSON: '{"type":"service_account"}',
      }),
    );
    const res2 = await googleConfigured.inject({ method: 'GET', url: '/ready' });
    expect(res2.json().capabilities.billingGoogleConfigured).toBe(true);
    expect(res2.json().capabilities.billingAppleConfigured).toBe(false);
    expect(JSON.stringify(res2.json())).not.toContain('service_account');
    await googleConfigured.close();
  });

  // IOS-REL-06A — JWS-only signed-data verification (isolated iOS review
  // service) must not be reported as App Store Server API availability.
  it('IOS-REL-06A: separates App Store Server API from JWS-only Apple verification', () => {
    const base = testConfig();
    const placeholderKey = 'iosrel06a-placeholder-not-a-key';
    const placeholderKeyId = 'IOSREL06AKID';
    const serverApi = {
      appleBundleId: 'app.oracly.test',
      appleIssuerId: 'iosrel06a-issuer',
      appleKeyId: placeholderKeyId,
      applePrivateKey: placeholderKey,
      appleRootCertificates: [Buffer.from('iosrel06a-root')],
      applePreferEnvironment: 'Production' as const,
      iosReviewService: false,
      readingBillingQa: false,
    };

    const unconfigured = readinessCapabilities(base);
    expect(unconfigured.billingAppleConfigured).toBe(false);
    expect(unconfigured.billingAppleMode).toBe('unconfigured');

    const full = readinessCapabilities({ ...base, ...serverApi });
    expect(full.billingAppleConfigured).toBe(true);
    expect(full.billingAppleMode).toBe('server_api');

    const noKey = readinessCapabilities({ ...base, ...serverApi, applePrivateKey: null });
    expect(noKey.billingAppleConfigured).toBe(false);
    expect(noKey.billingAppleMode).toBe('unconfigured');

    const jwsOnly = readinessCapabilities({
      ...base,
      iosReviewService: true,
      applePreferEnvironment: 'Sandbox',
      appleBundleId: 'app.oracly.test',
      appleIssuerId: null,
      appleKeyId: null,
      applePrivateKey: null,
      appleRootCertificates: [Buffer.from('iosrel06a-root')],
    });
    expect(jwsOnly.billingAppleConfigured).toBe(false);
    expect(jwsOnly.billingAppleMode).toBe('jws_only');

    // Even with a full Server API configuration, the review service never
    // calls the Server API: still JWS-only, still not Server API available.
    const jwsOnlyWithKey = readinessCapabilities({
      ...base,
      ...serverApi,
      iosReviewService: true,
      applePreferEnvironment: 'Sandbox',
    });
    expect(jwsOnlyWithKey.billingAppleConfigured).toBe(false);
    expect(jwsOnlyWithKey.billingAppleMode).toBe('jws_only');

    const jwsOnlyNoCerts = readinessCapabilities({
      ...base,
      iosReviewService: true,
      applePreferEnvironment: 'Sandbox',
      appleBundleId: 'app.oracly.test',
      appleRootCertificates: [],
    });
    expect(jwsOnlyNoCerts.billingAppleConfigured).toBe(false);
    expect(jwsOnlyNoCerts.billingAppleMode).toBe('unconfigured');

    // Environment policy rejected (same rule as premiumAppleEnvironment):
    // never shown as a working mode.
    const productionPrefersSandbox = readinessCapabilities({
      ...base,
      ...serverApi,
      applePreferEnvironment: 'Sandbox',
    });
    expect(productionPrefersSandbox.billingAppleConfigured).toBe(false);
    expect(productionPrefersSandbox.billingAppleMode).toBe('misconfigured');

    const reviewPrefersProduction = readinessCapabilities({
      ...base,
      iosReviewService: true,
      applePreferEnvironment: 'Production',
      appleBundleId: 'app.oracly.test',
      appleIssuerId: null,
      appleKeyId: null,
      applePrivateKey: null,
      appleRootCertificates: [Buffer.from('iosrel06a-root')],
    });
    expect(reviewPrefersProduction.billingAppleConfigured).toBe(false);
    expect(reviewPrefersProduction.billingAppleMode).toBe('misconfigured');

    // Only booleans / the mode enum — never a credential value.
    for (const caps of [full, jwsOnlyWithKey]) {
      const json = JSON.stringify(caps);
      expect(json).not.toContain(placeholderKey);
      expect(json).not.toContain(placeholderKeyId);
      expect(json).not.toContain('iosrel06a-issuer');
    }
  });
});
