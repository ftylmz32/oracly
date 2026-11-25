/// Play QA origins. A missing or production address stays empty.
library;

import 'oracly_runtime_config.dart';

abstract final class PlayQaEndpoint {
  PlayQaEndpoint._();

  static bool isQa(String? raw) {
    final value = raw?.trim().toLowerCase();
    return value == 'qa' || value == 'play-qa';
  }

  static bool isProductionHost(String? host) {
    final value = host?.trim().toLowerCase() ?? '';
    if (value.isEmpty) return false;
    final production = Uri.parse(OraclyRuntimeConfig.internalBackendBaseUrl).host;
    return value == production || value.endsWith('---$production');
  }

  /// Full URL when it is HTTPS and not the production Cloud Run host.
  static String? accepted(String? raw) {
    final trimmed = raw?.trim() ?? '';
    final uri = Uri.tryParse(trimmed);
    if (uri == null || uri.scheme.toLowerCase() != 'https' || uri.host.isEmpty) {
      return null;
    }
    if (isProductionHost(uri.host)) return null;
    if (uri.host.toLowerCase().endsWith('.local')) return null;
    final lower = trimmed.toLowerCase();
    if (lower.contains('replace_with') ||
        lower.contains('placeholder') ||
        lower.contains('example.com')) {
      return null;
    }
    return trimmed;
  }

  /// Origin only. Empty when [accepted] rejects the address.
  static String originOrEmpty(String? raw) {
    final url = accepted(raw);
    if (url == null) return '';
    final uri = Uri.parse(url);
    final port = uri.hasPort ? ':${uri.port}' : '';
    return '${uri.scheme}://${uri.host}$port';
  }
}
