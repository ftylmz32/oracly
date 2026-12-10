/// Resolves the API host for local QA when AppConfig has an empty base.
library;

import 'package:flutter/foundation.dart';

import '../config/app_config.dart';
import '../config/ios_review_session_router.dart';
import '../config/oracly_runtime_config.dart';
import '../config/oracly_runtime_keys.dart';
import '../config/play_qa_endpoint.dart';
import '../config/release_endpoint_policy.dart';

/// [iosReleaseClient] is set in tests. Production iOS uses the device platform.
String resolveOraclyApiBase({bool? iosReleaseClient}) {
  final ios = iosReleaseClient ?? IosReviewSessionRouter.isIosPlatform;
  if (ios) {
    final reviewOrigin = IosReviewSessionRouter.activeOrigin;
    if (reviewOrigin != null) return reviewOrigin;
  }
  final configured = AppConfig.instance.apiBaseUrl.trim();
  if (AppConfig.instance.environment.isPlayQa) {
    return PlayQaEndpoint.originOrEmpty(
      configured.isNotEmpty
          ? configured
          : OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.aiProxyUrl),
    );
  }
  final tagged = _iosReleaseOrigin(iosReleaseClient);
  if (tagged != null && !_alreadyOnIosTag(configured)) return tagged;
  if (configured.isNotEmpty) return configured;
  return _originFromProxy(
    OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.aiProxyUrl),
  );
}

/// iOS release shares the host already accepted for billing verify.
/// Android keeps [AppConfig.apiBaseUrl], including the stable production URL.
String? _iosReleaseOrigin(bool? iosReleaseClient) {
  final ios = iosReleaseClient ??
      (!kIsWeb && defaultTargetPlatform == TargetPlatform.iOS);
  if (!ios) return null;
  final runtime = OraclyRuntimeConfig.resolve();
  if (!runtime.releaseLocked && !runtime.environment.isProduction) return null;
  final uri = Uri.tryParse(runtime.billingVerifyUrl ?? '');
  if (uri == null || uri.scheme.toLowerCase() != 'https') return null;
  if (uri.host.toLowerCase() != ReleaseEndpointPolicy.iosReleaseHost) {
    return null;
  }
  return uri.origin;
}

bool _alreadyOnIosTag(String configured) {
  return Uri.tryParse(configured)?.host.toLowerCase() ==
      ReleaseEndpointPolicy.iosReleaseHost;
}

String _originFromProxy(String? proxy) {
  final raw = proxy?.trim() ?? '';
  if (raw.isEmpty) return '';
  final uri = Uri.tryParse(raw);
  if (uri == null || !uri.hasScheme || uri.host.isEmpty) return '';
  final port = uri.hasPort ? ':${uri.port}' : '';
  return '${uri.scheme}://${uri.host}$port';
}
