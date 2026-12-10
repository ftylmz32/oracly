/// Asks the server for one signed ad attempt. A seen ad is not progress.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../../core/api/api_endpoints.dart';
import '../../../core/config/ios_review_session_router.dart';
import '../../ads/ads_request_policy.dart';
import 'free_fortune_access_copy.dart';

class FreeFortuneAttempt {
  const FreeFortuneAttempt({this.customData, this.reason, this.completed = 0});

  final String? customData;
  final String? reason;
  final int completed;
}

FreeFortuneAttempt? parseFreeFortuneAttempt(String body) {
  try {
    final decoded = jsonDecode(body);
    if (decoded is! Map || decoded['confirmed'] != true) return null;
    final custom = decoded['customData'];
    return FreeFortuneAttempt(
      customData: custom is String && custom.isNotEmpty ? custom : null,
      reason: decoded['reason'] is String ? decoded['reason'] as String : null,
      completed: decoded['completed'] is int ? decoded['completed'] as int : 0,
    );
  } catch (_) {
    return null;
  }
}

Future<FreeFortuneAttempt?> issueFreeFortuneAttempt({
  required String kind,
  required Future<String?> Function() accessToken,
  required Future<String?> Function() appCheckToken,
  http.Client? client,
}) async {
  if (IosReviewSessionRouter.isFinancialRoutingBlocked) return null;
  final httpClient = client ?? http.Client();
  try {
    final token = (await accessToken())?.trim() ?? '';
    final appCheck = (await appCheckToken())?.trim() ?? '';
    final headers = <String, String>{'content-type': 'application/json'};
    if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
    if (appCheck.isNotEmpty) headers['X-Firebase-AppCheck'] = appCheck;
    final response = await httpClient
        .post(
          Uri.parse(ApiEndpoints.ritualRewardedAttempt),
          headers: headers,
          body: jsonEncode({'kind': kind}),
        )
        .timeout(const Duration(seconds: 8));
    if (response.statusCode != 200) return null;
    return parseFreeFortuneAttempt(response.body);
  } catch (_) {
    return null;
  } finally {
    if (client == null) httpClient.close();
  }
}

/// Progress moves only when [completed] reports a higher server count.
Future<String?> settleFreeFortuneWatch({
  required Future<FreeFortuneAttempt?> Function() attempt,
  required Future<DebugAdObservation> Function(String customData) show,
  required Future<int> Function() completed,
}) async {
  final before = await completed();
  final issued = await attempt();
  if (issued == null) return FreeFortuneAccessCopy.awaitingServer;
  if (issued.reason == 'daily_quota') return FreeFortuneAccessCopy.quotaFull;
  final custom = issued.customData;
  if (custom == null) {
    await completed();
    return null;
  }
  final seen = await show(custom);
  final after = await completed();
  if (after > before) return null;
  return adsObservationNote(seen);
}
