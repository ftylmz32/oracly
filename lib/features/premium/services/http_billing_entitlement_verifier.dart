/// HTTP billing verify client — posts tokens; never invents [active].
///
/// The backend performs real Apple/Google store verification (App Store
/// Server API / Google Play Developer API). A reply of unverified /
/// provider_not_configured means this specific deployment has no store
/// credentials configured yet, not that verification is unimplemented.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../../core/config/ios_review_session_router.dart';
import '../models/premium_verify_result.dart';
import 'premium_entitlement_verifier.dart';

class HttpBillingEntitlementVerifier implements PremiumEntitlementVerifier {
  HttpBillingEntitlementVerifier({
    required this.verifyUrl,
    this.verifyUrlResolver,
    this.accessTokenProvider,
    http.Client? client,
  }) : _client = client ?? http.Client();

  final String verifyUrl;
  final String? Function()? verifyUrlResolver;
  final Future<String?> Function()? accessTokenProvider;
  final http.Client _client;

  String get _effectiveVerifyUrl =>
      (verifyUrlResolver?.call() ?? verifyUrl).trim();

  @override
  bool get isRemoteVerifierConfigured => _effectiveVerifyUrl.isNotEmpty;

  @override
  Future<PremiumVerifyResult> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
  }) async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) {
      return PremiumVerifyResult.error('review_isolation_unavailable');
    }
    if (!isRemoteVerifierConfigured) {
      return PremiumVerifyResult.unverified('provider_not_configured');
    }
    try {
      final headers = <String, String>{'content-type': 'application/json'};
      final token = (await accessTokenProvider?.call())?.trim();
      if (token != null && token.isNotEmpty && !token.startsWith('sk-')) {
        headers['Authorization'] = 'Bearer $token';
      }
      final response = await _client
          .post(
            Uri.parse(_effectiveVerifyUrl),
            headers: headers,
            body: jsonEncode({
              'platform': platform,
              'productId': productId,
              'purchaseToken': purchaseToken,
              'transactionId': ?transactionId,
            }),
          )
          .timeout(const Duration(seconds: 20));
      if (response.statusCode == 401) {
        return PremiumVerifyResult.unverified('auth_required');
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return PremiumVerifyResult.error('http_${response.statusCode}');
      }
      final body = jsonDecode(response.body);
      if (body is! Map) {
        return PremiumVerifyResult.error('invalid_response');
      }
      return _map(body);
    } catch (_) {
      return PremiumVerifyResult.error('network_or_parse');
    }
  }

  PremiumVerifyResult _map(Map<dynamic, dynamic> body) {
    final status = (body['status'] ?? '').toString().toLowerCase();
    final reason = body['reason']?.toString();
    return switch (status) {
      'active' => PremiumVerifyResult.active(reason),
      'inactive' => PremiumVerifyResult.inactive(reason),
      'pending' => PremiumVerifyResult.pending(reason),
      'expired' => PremiumVerifyResult.expired(reason),
      'error' => PremiumVerifyResult.error(reason),
      'unverified' => PremiumVerifyResult.unverified(
          reason ?? 'provider_not_configured',
        ),
      _ => PremiumVerifyResult.unverified(reason ?? 'unknown_status'),
    };
  }
}
