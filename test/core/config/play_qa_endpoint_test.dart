import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/app_environment.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_config.dart';
import 'package:oracly_new/core/config/release_startup_gate.dart';
import 'package:oracly_new/core/api/local_api_base.dart';

void main() {
  const qaHost = 'https://oracly-api-play-qa-test.a.run.app';
  const production = OraclyRuntimeConfig.internalBackendBaseUrl;

  setUp(() {
    OraclyRuntimeConfig.testEnv = null;
    AppConfig.reset();
  });
  tearDown(() {
    OraclyRuntimeConfig.testEnv = null;
    AppConfig.reset();
  });

  test('a QA build with no address does not become production', () {
    final config = EnvironmentConfig.fromEnv({'APP_ENV': 'qa'});
    expect(config.environment, AppEnvironment.qa);
    expect(config.apiBaseUrl, isEmpty);
    expect(config.apiBaseUrl, isNot(production));
  });

  test('a QA build rejects the production host and its revision tag', () {
    for (final raw in [
      production,
      'https://candidate---oracly-api-uya7zqzwra-ew.a.run.app',
      'http://oracly-api-play-qa-test.a.run.app',
    ]) {
      final config = EnvironmentConfig.fromEnv({
        'APP_ENV': 'play-qa',
        'API_BASE_URL': raw,
      });
      expect(config.apiBaseUrl, isEmpty, reason: raw);
    }
  });

  test('a QA build keeps an explicit non-production HTTPS origin', () {
    final config = EnvironmentConfig.fromEnv({
      'APP_ENV': 'qa',
      'ORACLY_AI_PROXY_URL': '$qaHost/v1/ai/complete',
    });
    expect(config.apiBaseUrl, qaHost);
  });

  test('startup blocks QA until both endpoints are outside production', () async {
    OraclyRuntimeConfig.testEnv = {'APP_ENV': 'qa'};
    expect(
      ReleaseStartupGate.evaluate(OraclyRuntimeConfig.resolve()),
      ReleaseStartupDecision.blockMisconfiguredRelease,
    );
    OraclyRuntimeConfig.testEnv = {
      'APP_ENV': 'qa',
      'ORACLY_AI_PROXY_URL': production,
      'ORACLY_BILLING_VERIFY_URL': '$qaHost/v1/billing/verify',
    };
    expect(
      ReleaseStartupGate.evaluate(OraclyRuntimeConfig.resolve()),
      ReleaseStartupDecision.blockMisconfiguredRelease,
    );
    OraclyRuntimeConfig.testEnv = {
      'APP_ENV': 'qa',
      'ORACLY_AI_PROXY_URL': '$qaHost/v1/ai/complete',
      'ORACLY_BILLING_VERIFY_URL': '$qaHost/v1/billing/verify',
    };
    final runtime = OraclyRuntimeConfig.resolve();
    expect(runtime.environment.isPlayQa, isTrue);
    expect(runtime.aiProxyUrl, '$qaHost/v1/ai/complete');
    expect(
      ReleaseStartupGate.evaluate(runtime),
      ReleaseStartupDecision.allow,
    );
    OraclyRuntimeConfig.testEnv = {
      'APP_ENV': 'qa',
      'ORACLY_AI_PROXY_URL': production,
    };
    final rejected = EnvironmentConfig.fromEnv({
      'APP_ENV': 'qa',
      'API_BASE_URL': production,
    });
    expect(rejected.apiBaseUrl, isEmpty);
    await AppConfig.initialize(rejected);
    expect(resolveOraclyApiBase(), isEmpty);
  });
}
