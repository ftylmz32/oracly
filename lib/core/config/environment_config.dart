/// OR-1130 — Environment-specific runtime configuration.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter_dotenv/flutter_dotenv.dart';

import 'app_environment.dart';
import 'oracly_runtime_config.dart';
import 'oracly_runtime_keys.dart';
import 'play_qa_endpoint.dart';

/// Resolves API hosts and feature flags from environment variables.
class EnvironmentConfig {
  EnvironmentConfig({
    required this.environment,
    required this.apiBaseUrl,
    required this.apiVersion,
    required this.enableLogging,
    required this.enableCertificatePinning,
    required this.syncIntervalSeconds,
  });

  final AppEnvironment environment;
  final String apiBaseUrl;
  final String apiVersion;
  final bool enableLogging;
  final bool enableCertificatePinning;
  final int syncIntervalSeconds;

  static EnvironmentConfig fromEnv([Map<String, String>? env]) {
    // Release may skip dotenv.load; never throw NotInitializedError on cold start.
    Map<String, String> source = env ?? const {};
    if (env == null) {
      try {
        source = Map<String, String>.from(dotenv.env);
      } catch (_) {
        source = const {};
      }
    }
    final dartEnv = OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.appEnv);
    final environment = AppEnvironment.fromString(
      source['APP_ENV'] ?? dartEnv ?? (kReleaseMode ? 'production' : null),
    );
    final baseUrl = _resolveBaseUrl(environment, source);

    return EnvironmentConfig(
      environment: environment,
      apiBaseUrl: baseUrl,
      apiVersion: source['API_VERSION'] ?? 'v1',
      enableLogging: _parseBool(
        source['ENABLE_LOGGING'],
        defaultValue: !environment.isProduction,
      ),
      // R6 — certificate pinning intentionally unsupported (platform TLS).
      // ENABLE_CERT_PINNING is ignored so production cannot claim pinning
      // while ApiClient still uses an ordinary http.Client.
      enableCertificatePinning: false,
      syncIntervalSeconds:
          int.tryParse(source['SYNC_INTERVAL_SECONDS'] ?? '') ?? 300,
    );
  }

  // The deployed Fastify origin; api.oracly.app is not this API service.
  static const _productionFallback = OraclyRuntimeConfig.internalBackendBaseUrl;

  static String _resolveBaseUrl(
    AppEnvironment env,
    Map<String, String> source,
  ) {
    if (env.isPlayQa) {
      return PlayQaEndpoint.originOrEmpty(
        source['API_BASE_URL'] ??
            source['QA_API_BASE_URL'] ??
            _baseFromAiProxy(source['ORACLY_AI_PROXY_URL']),
      );
    }
    final override = source['API_BASE_URL'];
    var raw = (override != null && override.isNotEmpty)
        ? override
        : switch (env) {
            AppEnvironment.development => source['DEV_API_BASE_URL'] ?? '',
            AppEnvironment.staging =>
              source['STAGING_API_BASE_URL'] ??
                  'https://staging-api.oracly.app',
            AppEnvironment.production =>
              source['PROD_API_BASE_URL'] ?? _productionFallback,
            AppEnvironment.qa => '',
          };
    if (raw.trim().isEmpty && env.isDevelopment && !kReleaseMode) {
      raw =
          _baseFromAiProxy(
            OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.aiProxyUrl),
          ) ??
          '';
    }
    return _lockReleaseApiBase(raw, env);
  }

  /// Same host as ORACLY_AI_PROXY_URL so ritual-quota and fortune packs
  /// hit the local QA backend without a second dart-define.
  static String? _baseFromAiProxy(String? proxyUrl) {
    final raw = proxyUrl?.trim() ?? '';
    if (raw.isEmpty) return null;
    final uri = Uri.tryParse(raw);
    if (uri == null || !uri.hasScheme || uri.host.isEmpty) return null;
    final port = uri.hasPort ? ':${uri.port}' : '';
    return '${uri.scheme}://${uri.host}$port';
  }

  /// Release / production must not inherit localhost, LAN, or plain HTTP.
  static String _lockReleaseApiBase(String raw, AppEnvironment env) {
    if (!kReleaseMode && !env.isProduction) return raw;
    final trimmed = raw.trim();
    final uri = Uri.tryParse(trimmed);
    if (uri == null || !uri.hasScheme || uri.host.isEmpty) {
      return _productionFallback;
    }
    if (uri.scheme.toLowerCase() != 'https') return _productionFallback;
    final host = uri.host.toLowerCase();
    if (host == 'localhost' ||
        host == '127.0.0.1' ||
        host == '::1' ||
        host == '0.0.0.0' ||
        host.endsWith('.local')) {
      return _productionFallback;
    }
    return trimmed;
  }

  static bool _parseBool(String? value, {required bool defaultValue}) {
    if (value == null) return defaultValue;
    return value.toLowerCase() == 'true' || value == '1';
  }
}
