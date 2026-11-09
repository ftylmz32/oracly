/// Posts fortune-pack verify and account-tag. A bad reply grants nothing.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../purchase/fortune_pack_store_port.dart';

class HttpFortunePackServer implements FortunePackServer {
  HttpFortunePackServer({
    required this.verifyUrl,
    required this.accountTagUrl,
    required this.accessToken,
    http.Client? client,
  }) : _client = client ?? http.Client();

  final String verifyUrl;
  final String accountTagUrl;
  final Future<String?> Function() accessToken;
  final http.Client _client;

  @override
  Future<FortunePackServerReceipt> accountTag() {
    return _post(accountTagUrl, const {});
  }

  @override
  Future<FortunePackServerReceipt> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
    bool clientFinished = false,
  }) {
    return _post(verifyUrl, {
      'platform': platform,
      'productId': productId,
      'purchaseToken': purchaseToken,
      'transactionId': ?transactionId,
      'clientFinished': clientFinished,
    });
  }

  Future<FortunePackServerReceipt> _post(String url, Map<String, Object?> body) async {
    try {
      final headers = <String, String>{'content-type': 'application/json'};
      final token = (await accessToken())?.trim() ?? '';
      if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
      final response = await _client
          .post(Uri.parse(url), headers: headers, body: jsonEncode(body))
          .timeout(const Duration(seconds: 20));
      final decoded = jsonDecode(response.body);
      if (decoded is! Map) return const FortunePackServerReceipt(status: 'error');
      return _receipt(decoded);
    } catch (_) {
      return const FortunePackServerReceipt(status: 'error', reason: 'network');
    }
  }

  FortunePackServerReceipt _receipt(Map<dynamic, dynamic> body) {
    final units = body['units'];
    return FortunePackServerReceipt(
      status: (body['status'] ?? 'error').toString(),
      units: units is int ? units : 0,
      storeFinish: body['storeFinish']?.toString(),
      reason: body['reason']?.toString(),
      androidTag: body['androidTag']?.toString(),
      appleAccountToken: body['appleAccountToken']?.toString(),
    );
  }
}
