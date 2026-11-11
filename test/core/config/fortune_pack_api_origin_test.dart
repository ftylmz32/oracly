import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/api/api_endpoints.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_config.dart';

void main() {
  tearDown(AppConfig.reset);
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
}
