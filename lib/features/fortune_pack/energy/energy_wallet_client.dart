/// Energy wallet calls of the Play QA service. Every number comes from the
/// server; a refused or lost answer never becomes a balance or a reward.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../../core/api/api_endpoints.dart';
import '../../../core/config/ios_review_session_router.dart';
import 'energy_balance.dart';

/// Auth and App Check headers required by every energy route.
Future<Map<String, String>> energyHeaders({
  required Future<String?> Function() accessToken,
  required Future<String?> Function() appCheckToken,
}) async {
  final headers = <String, String>{'content-type': 'application/json'};
  final token = (await accessToken())?.trim() ?? '';
  final appCheck = (await appCheckToken())?.trim() ?? '';
  if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
  if (appCheck.isNotEmpty) headers['X-Firebase-AppCheck'] = appCheck;
  return headers;
}

/// `{success: true, data: {...}}` → data; anything else → null.
Map<dynamic, dynamic>? energyEnvelopeData(String body) {
  try {
    final decoded = jsonDecode(body);
    if (decoded is! Map || decoded['success'] != true) return null;
    final data = decoded['data'];
    return data is Map ? data : null;
  } catch (_) {
    return null;
  }
}

String? energyErrorCode(String body) {
  try {
    final decoded = jsonDecode(body);
    final error = decoded is Map ? decoded['error'] : null;
    return error is Map && error['code'] is String ? error['code'] as String : null;
  } catch (_) {
    return null;
  }
}

enum EnergyAdRefusal {
  dailyLimit,
  pendingVerification,
  accountRequired,
  unavailable,
}

class EnergyAdAttempt {
  const EnergyAdAttempt({this.attemptId, this.customData, this.refusal});

  final String? attemptId;
  final String? customData;
  final EnergyAdRefusal? refusal;

  bool get issued => attemptId != null && customData != null;
}

class EnergyWalletClient {
  EnergyWalletClient({
    required this.accessToken,
    required this.appCheckToken,
    http.Client? client,
  }) : _client = client ?? http.Client();

  final Future<String?> Function() accessToken;
  final Future<String?> Function() appCheckToken;
  final http.Client _client;

  static const _timeout = Duration(seconds: 12);

  Future<Map<String, String>> _headers() =>
      energyHeaders(accessToken: accessToken, appCheckToken: appCheckToken);

  /// Null for any failure: the screen then shows no number.
  Future<EnergyBalance?> balance() async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) return null;
    try {
      final response = await _client
          .get(Uri.parse(ApiEndpoints.energyBalance), headers: await _headers())
          .timeout(_timeout);
      if (response.statusCode != 200) return null;
      final data = energyEnvelopeData(response.body);
      final available = data?['available'];
      if (available is! int || available < 0) return null;
      final status = switch (data?['adRewardStatus']) {
        'available' => EnergyAdStatus.available,
        'pending_verification' => EnergyAdStatus.pendingVerification,
        'daily_limit' => EnergyAdStatus.dailyLimit,
        'unavailable' => EnergyAdStatus.unavailable,
        _ => data?['adRewardAvailable'] == true
            ? EnergyAdStatus.available
            : EnergyAdStatus.unavailable,
      };
      return EnergyBalance.verified(
        available,
        adRewardOpen: status == EnergyAdStatus.available,
        adRewardStatus: status,
        firstFreeAvailable: data?['firstFreeAvailable'] == true,
        weeklyFreeAvailable: data?['weeklyFreeAvailable'] == true,
      );
    } catch (_) {
      return null;
    }
  }

  Future<EnergyAdAttempt> issueAdAttempt(String adUnitId) async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) {
      return const EnergyAdAttempt(refusal: EnergyAdRefusal.unavailable);
    }
    try {
      final response = await _client
          .post(
            Uri.parse(ApiEndpoints.energyAdAttempts),
            headers: await _headers(),
            body: jsonEncode({'adUnitId': adUnitId}),
          )
          .timeout(_timeout);
      if (response.statusCode == 200) {
        final data = energyEnvelopeData(response.body);
        final id = data?['attemptId'];
        final custom = data?['customData'];
        if (id is String && id.isNotEmpty && custom is String && custom.isNotEmpty) {
          return EnergyAdAttempt(attemptId: id, customData: custom);
        }
        return const EnergyAdAttempt(refusal: EnergyAdRefusal.unavailable);
      }
      final code = energyErrorCode(response.body);
      return EnergyAdAttempt(
        refusal: code == 'energy_ad_daily_limit'
            ? EnergyAdRefusal.dailyLimit
            : code == 'energy_ad_pending_verification'
            ? EnergyAdRefusal.pendingVerification
            : response.statusCode == 403
            ? EnergyAdRefusal.accountRequired
            : EnergyAdRefusal.unavailable,
      );
    } catch (_) {
      return const EnergyAdAttempt(refusal: EnergyAdRefusal.unavailable);
    }
  }

  Future<bool> startAdAttempt(String attemptId) async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) return false;
    try {
      final response = await _client
          .post(
            Uri.parse(ApiEndpoints.energyAdAttemptStart(attemptId)),
            headers: await _headers(),
            body: '{}',
          )
          .timeout(_timeout);
      return response.statusCode == 200 && energyEnvelopeData(response.body) != null;
    } catch (_) {
      return false;
    }
  }

  /// Releases an uncredited attempt slot on load failure / dismiss so the
  /// user's daily right is not consumed without a reward.
  Future<bool> cancelAdAttempt(String attemptId) async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) return false;
    try {
      final response = await _client
          .post(
            Uri.parse(ApiEndpoints.energyAdAttemptCancel(attemptId)),
            headers: await _headers(),
            body: '{}',
          )
          .timeout(_timeout);
      return response.statusCode == 200 && energyEnvelopeData(response.body) != null;
    } catch (_) {
      return false;
    }
  }
}
