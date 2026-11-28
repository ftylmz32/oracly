/// A1B release endpoint contract: production is explicit, HTTPS-only, and
/// cannot inherit an implicit development loopback fallback.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_keys.dart';

void main() {
  setUp(() => OraclyRuntimeConfig.testEnv = null);
  tearDown(() => OraclyRuntimeConfig.testEnv = null);

  test('production defines resolve only to the accepted R5 HTTPS routes', () {
    final values =
        jsonDecode(File('tool/dart_defines.production.json').readAsStringSync())
            as Map<String, dynamic>;
    OraclyRuntimeConfig.testEnv = values.map(
      (key, value) => MapEntry(key, '$value'),
    );

    final config = OraclyRuntimeConfig.resolve(releaseLocked: true);
    expect(config.environment.name, 'production');
    expect(
      config.aiProxyUrl,
      'https://ios---oracly-api-uya7zqzwra-ew.a.run.app/v1/ai/complete',
    );
    expect(
      config.billingVerifyUrl,
      'https://ios---oracly-api-uya7zqzwra-ew.a.run.app/v1/billing/verify',
    );
    expect(config.isReleaseConfigComplete, isTrue);
  });

  test('missing production endpoints fail closed', () {
    OraclyRuntimeConfig.testEnv = {OraclyRuntimeKeys.appEnv: 'production'};
    final config = OraclyRuntimeConfig.resolve(releaseLocked: true);
    expect(config.aiProxyUrl, isNull);
    expect(config.billingVerifyUrl, isNull);
    expect(config.isReleaseConfigComplete, isFalse);
  });

  test(
    'malformed, non-HTTPS, and loopback production endpoints fail closed',
    () {
      for (final endpoint in <String>[
        'not a URL',
        'http://api.oracly.app/v1/ai/complete',
        'http://localhost:8080/v1/ai/complete',
      ]) {
        OraclyRuntimeConfig.testEnv = {
          OraclyRuntimeKeys.appEnv: 'production',
          OraclyRuntimeKeys.aiProxyUrl: endpoint,
          OraclyRuntimeKeys.billingVerifyUrl: endpoint,
        };
        final config = OraclyRuntimeConfig.resolve(releaseLocked: true);
        expect(config.aiProxyUrl, isNull, reason: endpoint);
        expect(config.billingVerifyUrl, isNull, reason: endpoint);
      }
    },
  );

  test(
    'codemagic.yaml embeds only the permanent iOS tag — a retired revision '
    'tag such as r31b-200bc15b--- still fails',
    () {
      final yaml = File('codemagic.yaml').readAsStringSync();
      const iosHost = 'ios---oracly-api-uya7zqzwra-ew.a.run.app';
      expect(yaml, contains('https://$iosHost/v1/ai/complete'));
      expect(yaml, contains('https://$iosHost/v1/billing/verify'));
      expect(yaml, contains('"API_BASE_URL": "https://$iosHost"'));
      final defineBlock = yaml.split('Create production dart-defines').last;
      final urlLines = defineBlock
          .split('\n')
          .where((line) =>
              line.contains('https://') &&
              (line.contains('/v1/ai/complete') ||
                  line.contains('/v1/billing/verify')))
          .toList();
      expect(urlLines, isNotEmpty);
      for (final line in urlLines) {
        expect(line.contains(iosHost), isTrue, reason: line);
        expect(line.contains('qa'), isFalse, reason: line);
        expect(line.contains('r31b'), isFalse, reason: line);
      }
    },
  );

  test('a locked release accepts the permanent iOS tag and rejects other tags', () {
    const ios =
        'https://ios---oracly-api-uya7zqzwra-ew.a.run.app/v1/ai/complete';
    const retired =
        'https://r31b-200bc15b---oracly-api-uya7zqzwra-ew.a.run.app/v1/ai/complete';
    const qa =
        'https://oracly-api-play-qa-uya7zqzwra-ew.a.run.app/v1/ai/complete';
    OraclyRuntimeConfig.testEnv = {
      OraclyRuntimeKeys.appEnv: 'production',
      OraclyRuntimeKeys.aiProxyUrl: ios,
      OraclyRuntimeKeys.billingVerifyUrl: ios,
    };
    expect(
      OraclyRuntimeConfig.resolve(releaseLocked: true).aiProxyUrl,
      ios,
    );
    const stable =
        'https://oracly-api-uya7zqzwra-ew.a.run.app/v1/ai/complete';
    for (final endpoint in [retired, qa, stable]) {
      OraclyRuntimeConfig.testEnv = {
        OraclyRuntimeKeys.appEnv: 'production',
        OraclyRuntimeKeys.aiProxyUrl: endpoint,
        OraclyRuntimeKeys.billingVerifyUrl: endpoint,
      };
      expect(
        OraclyRuntimeConfig.resolve(releaseLocked: true).aiProxyUrl,
        isNull,
        reason: endpoint,
      );
    }
  });

  test('development loopback requires explicit configuration', () {
    final implicit = EnvironmentConfig.fromEnv(const {
      'APP_ENV': 'development',
    });
    final explicit = EnvironmentConfig.fromEnv(const {
      'APP_ENV': 'development',
      'DEV_API_BASE_URL': 'http://localhost:8080',
    });
    expect(implicit.apiBaseUrl, isEmpty);
    expect(explicit.apiBaseUrl, 'http://localhost:8080');
  });
}
