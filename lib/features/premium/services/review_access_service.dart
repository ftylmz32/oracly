/// HTTP client for the reviewer-access routes — never invents [granted]:
/// * POST /v1/review-access/activate — ONLY for the first, user-typed code;
/// * GET  /v1/review-access/status   — every later check (no code sent).
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../../core/config/ios_review_session_router.dart';
import '../models/review_access_result.dart';
import '../models/review_access_status.dart';

abstract class ReviewAccessService {
  bool get isConfigured;
  Future<ReviewAccessResult> activate(String code);

  /// Server state of the signed-in account's own grant. Never sends a code.
  Future<ReviewAccessStatus> status();
}

class HttpReviewAccessService implements ReviewAccessService {
  HttpReviewAccessService({
    required this.activateUrl,
    String? statusUrl,
    this.accessTokenProvider,
    this.appCheckTokenProvider,
    http.Client? client,
  }) : statusUrl = statusUrl ?? _statusFrom(activateUrl),
       _client = client ?? http.Client();

  /// App Check header name — the server requires it like every protected route.
  static const appCheckHeader = 'X-Firebase-AppCheck';

  final String? activateUrl;
  final String? statusUrl;
  final Future<String?> Function()? accessTokenProvider;

  /// SDK-managed App Check token (never logged). Null/empty → header omitted;
  /// the server then answers 401 in release, which stays non-definitive.
  final Future<String?> Function()? appCheckTokenProvider;
  final http.Client _client;

  static String? _statusFrom(String? activateUrl) {
    final uri = Uri.tryParse(activateUrl ?? '');
    if (uri == null || !uri.hasScheme) return null;
    return uri.replace(path: '/v1/review-access/status', query: null).toString();
  }

  @override
  bool get isConfigured => (activateUrl ?? '').trim().isNotEmpty;

  Future<Map<String, String>> _headers({bool json = false}) async {
    final headers = <String, String>{
      if (json) 'content-type': 'application/json',
    };
    final token = (await accessTokenProvider?.call())?.trim();
    if (token != null && token.isNotEmpty && !token.startsWith('sk-')) {
      headers['Authorization'] = 'Bearer $token';
    }
    String? appCheck;
    try {
      appCheck = (await appCheckTokenProvider?.call())?.trim();
    } catch (_) {
      appCheck = null;
    }
    if (appCheck != null && appCheck.isNotEmpty) {
      headers[appCheckHeader] = appCheck;
    }
    return headers;
  }

  static int? _epochMs(Object? value) {
    if (value is int && value > 0) return value;
    if (value is double && value.isFinite && value > 0) return value.toInt();
    return null;
  }

  @override
  Future<ReviewAccessResult> activate(String code) async {
    final url = activateUrl;
    if (url == null || url.isEmpty) {
      // Genuinely not configured on this build — a real, definitive answer.
      return ReviewAccessResult.denied('not_configured');
    }
    final trimmed = code.trim();
    if (trimmed.isEmpty) {
      return ReviewAccessResult.denied('invalid_request', definitive: false);
    }
    try {
      final response = await _client
          .post(
            Uri.parse(url),
            headers: await _headers(json: true),
            body: jsonEncode({'code': trimmed}),
          )
          .timeout(const Duration(seconds: 20));
      if (response.statusCode == 401) {
        // Could be a stale/expired Firebase token on a cold start, not
        // necessarily an invalid reviewer code — not definitive.
        return ReviewAccessResult.denied('auth_required', definitive: false);
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        // Server/network-layer failure (5xx, rate limit, etc.) — not the
        // server telling us the code is wrong.
        return ReviewAccessResult.denied(
          'http_${response.statusCode}',
          definitive: false,
        );
      }
      final body = jsonDecode(response.body);
      if (body is! Map) {
        return ReviewAccessResult.denied('invalid_response', definitive: false);
      }
      final granted = body['granted'] == true;
      if (granted) {
        final primaryExpiry = _epochMs(body['expiresAtMs']);
        final rawOrigin = body['reviewSessionOrigin'];
        if (rawOrigin != null && IosReviewSessionRouter.isIosPlatform) {
          final origin = IosReviewSessionRouter.validateOrigin(
            rawOrigin is String ? rawOrigin : null,
          );
          if (origin == null) {
            IosReviewSessionRouter.markIsolationUnavailable();
            return ReviewAccessResult.denied(
              'invalid_review_origin',
              definitive: false,
            );
          }
          return await _bootstrapIsolatedActivate(origin, trimmed, primaryExpiry);
        }
        return ReviewAccessResult.granted(expiresAtMs: primaryExpiry);
      }
      // A well-formed 2xx JSON answer with granted:false is the real
      // server verdict (wrong code, or the code was disabled/reconfigured).
      return ReviewAccessResult.denied(
        (body['reason'] as String?) ?? 'invalid_code',
      );
    } catch (_) {
      return ReviewAccessResult.denied('network_or_parse', definitive: false);
    }
  }

  @override
  Future<ReviewAccessStatus> status() async {
    final url = statusUrl;
    if (url == null || url.isEmpty) return ReviewAccessStatus.unknown('not_configured');
    try {
      final response = await _client
          .get(Uri.parse(url), headers: await _headers())
          .timeout(const Duration(seconds: 20));
      if (response.statusCode != 200) {
        // 401 (token/App Check), 404 (older backend), 429, 503 (storage):
        // none of these is a verdict about the grant.
        return ReviewAccessStatus.unknown('http_${response.statusCode}');
      }
      final body = jsonDecode(response.body);
      if (body is! Map) return ReviewAccessStatus.unknown('invalid_response');
      final active = body['active'];
      if (active == true) {
        final expires = _epochMs(body['expiresAtMs']);
        if (expires == null) return ReviewAccessStatus.unknown('invalid_response');
        final rawOrigin = body['reviewSessionOrigin'];
        if (rawOrigin != null && IosReviewSessionRouter.isIosPlatform) {
          final origin = IosReviewSessionRouter.validateOrigin(
            rawOrigin is String ? rawOrigin : null,
          );
          if (origin == null) {
            IosReviewSessionRouter.markIsolationUnavailable();
            return ReviewAccessStatus.unknown('invalid_review_origin');
          }
          return await _confirmIsolatedStatus(origin, expires);
        }
        return ReviewAccessStatus.active(expires);
      }
      if (active == false) {
        final reason = body['reason'];
        return ReviewAccessStatus.inactive(reason is String && reason.isNotEmpty ? reason : 'none');
      }
      return ReviewAccessStatus.unknown('invalid_response');
    } catch (_) {
      return ReviewAccessStatus.unknown('network_or_parse');
    }
  }

  Future<ReviewAccessResult> _bootstrapIsolatedActivate(
    String origin,
    String code,
    int? primaryExpiry,
  ) async {
    try {
      final res = await _client
          .post(
            Uri.parse('$origin/v1/review-access/activate'),
            headers: await _headers(json: true),
            body: jsonEncode({'code': code}),
          )
          .timeout(const Duration(seconds: 20));
      if (res.statusCode == 403) {
        IosReviewSessionRouter.markIsolationUnavailable();
        return ReviewAccessResult.denied('review_isolation_forbidden');
      }
      if (res.statusCode < 200 || res.statusCode >= 300) {
        IosReviewSessionRouter.markIsolationUnavailable();
        return ReviewAccessResult.denied(
          'review_isolation_http_${res.statusCode}',
          definitive: false,
        );
      }
      final body = jsonDecode(res.body);
      if (body is! Map || body['granted'] != true) {
        IosReviewSessionRouter.markIsolationUnavailable();
        return ReviewAccessResult.denied(
          'review_isolation_denied',
          definitive: body is Map && body['granted'] == false,
        );
      }
      final isoExpiry = _epochMs(body['expiresAtMs']);
      final effectiveExpiry = (primaryExpiry != null && isoExpiry != null)
          ? (primaryExpiry < isoExpiry ? primaryExpiry : isoExpiry)
          : (isoExpiry ?? primaryExpiry);
      return ReviewAccessResult.granted(
        expiresAtMs: effectiveExpiry,
        reviewSessionOrigin: origin,
      );
    } catch (_) {
      IosReviewSessionRouter.markIsolationUnavailable();
      return ReviewAccessResult.denied(
        'review_isolation_unavailable',
        definitive: false,
      );
    }
  }

  Future<ReviewAccessStatus> _confirmIsolatedStatus(
    String origin,
    int primaryExpiry,
  ) async {
    try {
      final res = await _client
          .get(
            Uri.parse('$origin/v1/review-access/status'),
            headers: await _headers(),
          )
          .timeout(const Duration(seconds: 20));
      if (res.statusCode == 403) {
        return ReviewAccessStatus.inactive('review_isolation_forbidden');
      }
      if (res.statusCode != 200) {
        IosReviewSessionRouter.markIsolationUnavailable();
        return ReviewAccessStatus.unknown(
          'review_isolation_http_${res.statusCode}',
        );
      }
      final body = jsonDecode(res.body);
      if (body is! Map) {
        IosReviewSessionRouter.markIsolationUnavailable();
        return ReviewAccessStatus.unknown('invalid_response');
      }
      if (body['active'] == true) {
        final isoExpiry = _epochMs(body['expiresAtMs']);
        if (isoExpiry == null) {
          IosReviewSessionRouter.markIsolationUnavailable();
          return ReviewAccessStatus.unknown('invalid_response');
        }
        final effectiveExpiry =
            primaryExpiry < isoExpiry ? primaryExpiry : isoExpiry;
        return ReviewAccessStatus.active(
          effectiveExpiry,
          reviewSessionOrigin: origin,
        );
      }
      if (body['active'] == false) {
        return ReviewAccessStatus.inactive('review_isolation_inactive');
      }
      IosReviewSessionRouter.markIsolationUnavailable();
      return ReviewAccessStatus.unknown('invalid_response');
    } catch (_) {
      IosReviewSessionRouter.markIsolationUnavailable();
      return ReviewAccessStatus.unknown('review_isolation_unavailable');
    }
  }
}
