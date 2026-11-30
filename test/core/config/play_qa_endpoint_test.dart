import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/app_environment.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_config.dart';
import 'package:oracly_new/core/config/play_qa_endpoint.dart';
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

  test('QAP-1.1: alternate spellings of production or local hosts fail closed',
      () {
    const rejected = [
      'https://oracly-api-uya7zqzwra-ew.a.run.app./v1',
      'https://oracly-api-uya7zqzwra-ew.a.run.app../v1',
      'https://oracly-api-uya7zqzwra-ew.a.run.app%2E/v1',
      'https://ORACLY-API-UYA7ZQZWRA-EW.A.RUN.APP/v1',
      'https://---oracly-api-uya7zqzwra-ew.a.run.app/v1',
      'https://oracly-api-play-qa-test.a.run.app./v1',
      'https://127.1/v1',
      'https://0x7f.0.0.1/v1',
      'https://2130706433/v1',
      'https://[::1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'https://[fd00::1]/v1',
      'https://[fe80::1]/v1',
      'https://localhost./v1',
      'https://10.1/v1',
      'https://172.16.0.1/v1',
      'https://0xc0.0xa8.0.1/v1',
      'https://0x7g.1/v1',
      'https://ip6-localhost/v1',
      'https://ip6-loopback/v1',
      'https://localhost.localdomain/v1',
      'https://qa-box.localdomain/v1',
      'https://single-label-host/v1',
    ];
    for (final raw in rejected) {
      expect(PlayQaEndpoint.accepted(raw), isNull, reason: raw);
      expect(PlayQaEndpoint.originOrEmpty(raw), isEmpty, reason: raw);
    }
    expect(PlayQaEndpoint.accepted('$qaHost/v1/ai/complete'),
        '$qaHost/v1/ai/complete');
    expect(PlayQaEndpoint.originOrEmpty('$qaHost/v1/ai/complete'), qaHost);
  });

  test('QAP-1.1: billing and API base paths share the same rejection', () {
    const local = 'https://127.1/v1/billing/verify';
    OraclyRuntimeConfig.testEnv = {
      'APP_ENV': 'qa',
      'ORACLY_AI_PROXY_URL': '$qaHost/v1/ai/complete',
      'ORACLY_BILLING_VERIFY_URL': local,
    };
    expect(
      ReleaseStartupGate.evaluate(OraclyRuntimeConfig.resolve()),
      ReleaseStartupDecision.blockMisconfiguredRelease,
    );
    final config = EnvironmentConfig.fromEnv({
      'APP_ENV': 'qa',
      'API_BASE_URL': 'https://0x7f.0.0.1',
    });
    expect(config.apiBaseUrl, isEmpty);
  });
}
