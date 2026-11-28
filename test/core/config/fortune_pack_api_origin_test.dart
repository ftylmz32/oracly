import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/api/api_endpoints.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_keys.dart';
import 'package:oracly_new/core/config/release_endpoint_policy.dart';

void main() {
  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    AppConfig.reset();
    OraclyRuntimeConfig.testEnv = null;
  });
  test(
    'production fortune-pack calls use the same deployed origin as AI and billing',
    () async {
      await AppConfig.initialize(
        EnvironmentConfig.fromEnv({'APP_ENV': 'production'}),
      );
      const base = OraclyRuntimeConfig.internalBackendBaseUrl;
      expect(
        ApiEndpoints.fortunePackAccess,
        '$base/v1/billing/fortune-packs/access',
      );
      expect(
        ApiEndpoints.fortunePackVerify,
        '$base/v1/billing/fortune-packs/verify',
      );
      expect(
        ApiEndpoints.fortunePackAccountTag,
        '$base/v1/billing/fortune-packs/account-tag',
      );
      expect(
        ApiEndpoints.fortunePackRecover,
        '$base/v1/billing/fortune-packs/recover',
      );
    },
  );
  test(
    'explicit valid API override is preserved; insecure release override fails closed',
    () async {
      await AppConfig.initialize(
        EnvironmentConfig.fromEnv({
          'APP_ENV': 'production',
          'API_BASE_URL': 'https://custom.example',
        }),
      );
      expect(
        ApiEndpoints.fortunePackAccess,
        'https://custom.example/v1/billing/fortune-packs/access',
      );
      await AppConfig.initialize(
        EnvironmentConfig.fromEnv({
          'APP_ENV': 'production',
          'API_BASE_URL': 'http://127.0.0.1:8787',
        }),
      );
      expect(
        ApiEndpoints.fortunePackAccess,
        '${OraclyRuntimeConfig.internalBackendBaseUrl}/v1/billing/fortune-packs/access',
      );
    },
  );
  test(
    'iOS release fortune and ritual calls follow the billing tag, Android stays stable',
    () async {
      const ios = 'https://${ReleaseEndpointPolicy.iosReleaseHost}';
      debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
      OraclyRuntimeConfig.testEnv = {
        OraclyRuntimeKeys.appEnv: 'production',
        OraclyRuntimeKeys.billingVerifyUrl: '$ios/v1/billing/verify',
        OraclyRuntimeKeys.aiProxyUrl: '$ios/v1/ai/complete',
      };
      await AppConfig.initialize(
        EnvironmentConfig.fromEnv({'APP_ENV': 'production'}),
      );
      expect(
        ApiEndpoints.fortunePackVerify,
        '$ios/v1/billing/fortune-packs/verify',
      );
      expect(
        ApiEndpoints.fortunePackAccess,
        '$ios/v1/billing/fortune-packs/access',
      );
      expect(
        ApiEndpoints.fortunePackRecover,
        '$ios/v1/billing/fortune-packs/recover',
      );
      expect(ApiEndpoints.ritualQuota, '$ios/v1/ritual-quota');
      expect(ApiEndpoints.readings, '$ios/v1/readings');
      expect(ApiEndpoints.syncPush, '$ios/v1/sync/push');
      expect(
        Uri.parse(ApiEndpoints.fortunePackVerify).host,
        ReleaseEndpointPolicy.iosReleaseHost,
      );
      debugDefaultTargetPlatformOverride = TargetPlatform.android;
      await AppConfig.initialize(
        EnvironmentConfig.fromEnv({'APP_ENV': 'production'}),
      );
      expect(
        ApiEndpoints.fortunePackVerify,
        '${OraclyRuntimeConfig.internalBackendBaseUrl}/v1/billing/fortune-packs/verify',
      );
    },
  );
}
