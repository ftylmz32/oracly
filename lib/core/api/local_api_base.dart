/// Resolves the API host for local QA when AppConfig has an empty base.
library;

import '../config/app_config.dart';
import '../config/oracly_runtime_config.dart';
import '../config/oracly_runtime_keys.dart';
import '../config/play_qa_endpoint.dart';

String resolveOraclyApiBase() {
  final configured = AppConfig.instance.apiBaseUrl.trim();
  if (AppConfig.instance.environment.isPlayQa) {
    return PlayQaEndpoint.originOrEmpty(
      configured.isNotEmpty
          ? configured
          : OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.aiProxyUrl),
    );
  }
  if (configured.isNotEmpty) return configured;
  final proxy =
      OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.aiProxyUrl)?.trim() ?? '';
  if (proxy.isEmpty) return '';
  final uri = Uri.tryParse(proxy);
  if (uri == null || !uri.hasScheme || uri.host.isEmpty) return '';
  final port = uri.hasPort ? ':${uri.port}' : '';
  return '${uri.scheme}://${uri.host}$port';
}
