/// IOS-REL-03: In-memory, fail-closed Apple Review isolated session router.
///
/// * iOS only — Android and Web always return null / unblocked.
/// * Purely in-memory — never reads local storage, headers, or client config.
/// * Enforces EXACT match against the single explicitly configured trusted
///   review origin (`ORACLY_IOS_REVIEW_API_ORIGIN`). If unconfigured, routing
///   remains closed.
/// * Fails closed on financial routes when an allowlisted Apple review account
///   cannot reach the isolated review server (never falls back to production).
/// * Automatically clears on sign-out, account switch, deletion, or expiry.
library;

import 'package:flutter/foundation.dart';

import '../auth/user_local_data_isolation.dart';

const _configuredIosReviewOrigin = String.fromEnvironment(
  'ORACLY_IOS_REVIEW_API_ORIGIN',
  defaultValue: '',
);

abstract final class IosReviewSessionRouter {
  static final _reviewHostFormat = RegExp(
    r'^oracly-api-ios-review-[a-z0-9]+-[a-z0-9]+\.a\.run\.app$',
  );

  static String? _origin;
  static int? _expiresAtMs;
  static int? _boundEpoch;
  static bool _isolationBlocked = false;
  static bool _listenerAttached = false;

  /// Test-only overrides.
  @visibleForTesting
  static bool? debugIsIosOverride;

  @visibleForTesting
  static String? debugConfiguredOriginOverride;

  @visibleForTesting
  static DateTime Function() clock = DateTime.now;

  static bool get isIosPlatform =>
      debugIsIosOverride ??
      (!kIsWeb && defaultTargetPlatform == TargetPlatform.iOS);

  /// Normalizes a strict single HTTPS Cloud Run origin without path/query/port.
  static String? _normalizeOrigin(String? raw) {
    final trimmed = raw?.trim() ?? '';
    if (trimmed.isEmpty) return null;
    final uri = Uri.tryParse(trimmed);
    if (uri == null || uri.scheme.toLowerCase() != 'https') return null;
    if (uri.userInfo.isNotEmpty || uri.hasPort) return null;
    if ((uri.path.isNotEmpty && uri.path != '/') ||
        uri.hasQuery ||
        uri.hasFragment) {
      return null;
    }
    final host = uri.host.toLowerCase();
    if (!_reviewHostFormat.hasMatch(host)) return null;
    return 'https://$host';
  }

  /// Single explicitly configured trusted review origin, or null (closed).
  static String? get trustedOrigin =>
      _normalizeOrigin(debugConfiguredOriginOverride ?? _configuredIosReviewOrigin);

  /// Requires EXACT match against [trustedOrigin]. Unconfigured -> always null.
  static String? validateOrigin(String? raw) {
    final expected = trustedOrigin;
    if (expected == null) return null;
    final candidate = _normalizeOrigin(raw);
    if (candidate == null || candidate != expected) return null;
    return candidate;
  }

  /// Activates isolated review routing ONLY on iOS with an exact trusted origin
  /// and a future server expiry.
  static bool activate({
    required String? origin,
    required int expiresAtMs,
  }) {
    if (!isIosPlatform) {
      clear();
      return false;
    }
    final valid = validateOrigin(origin);
    final nowMs = clock().millisecondsSinceEpoch;
    if (valid == null || expiresAtMs <= nowMs) {
      clear();
      return false;
    }
    _attachEpochListener();
    _origin = valid;
    _expiresAtMs = expiresAtMs;
    _boundEpoch = UserLocalDataIsolation.accountSwitchEpoch.value;
    _isolationBlocked = false;
    return true;
  }

  /// Fails closed for financial routes when the server confirmed an Apple
  /// review account but the isolated review service is unreachable.
  static void markIsolationUnavailable() {
    if (!isIosPlatform) return;
    _attachEpochListener();
    _origin = null;
    _expiresAtMs = null;
    _boundEpoch = UserLocalDataIsolation.accountSwitchEpoch.value;
    _isolationBlocked = true;
  }

  /// True when an Apple review account's isolated service is unreachable and
  /// financial requests MUST NOT fall back to production.
  static bool get isFinancialRoutingBlocked {
    if (!isIosPlatform || !_isolationBlocked) return false;
    if (_boundEpoch != UserLocalDataIsolation.accountSwitchEpoch.value) {
      clear();
      return false;
    }
    return true;
  }

  /// Active isolated review origin for the current iOS session, or null.
  static String? get activeOrigin {
    if (!isIosPlatform || _isolationBlocked) return null;
    final origin = _origin;
    final expiresAtMs = _expiresAtMs;
    final boundEpoch = _boundEpoch;
    if (origin == null || expiresAtMs == null || boundEpoch == null) {
      return null;
    }
    if (UserLocalDataIsolation.accountSwitchEpoch.value != boundEpoch) {
      clear();
      return null;
    }
    if (clock().millisecondsSinceEpoch >= expiresAtMs) {
      clear();
      return null;
    }
    if (origin != trustedOrigin) {
      clear();
      return null;
    }
    return origin;
  }

  static bool get isActive => activeOrigin != null;

  static void clear() {
    _origin = null;
    _expiresAtMs = null;
    _boundEpoch = null;
    _isolationBlocked = false;
  }

  static void _attachEpochListener() {
    if (_listenerAttached) return;
    _listenerAttached = true;
    UserLocalDataIsolation.accountSwitchEpoch.addListener(clear);
  }
}
