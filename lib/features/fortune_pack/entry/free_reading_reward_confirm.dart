/// Confirms a completed rewarded ad with the ritual-quota server.
library;

import 'dart:convert';
import 'dart:math';

import 'package:http/http.dart' as http;

import '../../../core/api/api_endpoints.dart';
import '../../../core/config/ios_review_session_router.dart';

Future<bool> confirmFreeReadingReward({
  required Future<String?> Function() accessToken,
  http.Client? client,
}) async {
  if (IosReviewSessionRouter.isFinancialRoutingBlocked) return false;
  final httpClient = client ?? http.Client();
  try {
    final token = (await accessToken())?.trim() ?? '';
    final headers = <String, String>{'content-type': 'application/json'};
    if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
    final id =
        'qa-${DateTime.now().microsecondsSinceEpoch}-${Random().nextInt(1 << 20)}';
    final response = await httpClient
        .post(
          Uri.parse(ApiEndpoints.ritualRewardedComplete),
          headers: headers,
          body: jsonEncode({'correlationId': id}),
        )
        .timeout(const Duration(seconds: 6));
    return response.statusCode == 200;
  } catch (_) {
    return false;
  } finally {
    if (client == null) httpClient.close();
  }
}
