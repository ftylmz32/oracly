/// Publishes the privacy toggle to the server consent record.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

const aiConsentTextVersion = '2026-11-26';

Future<bool> publishAiConsent({
  required bool allowed,
  required String? endpoint,
  required Future<String?> Function() token,
  http.Client? client,
}) async {
  final url = endpoint?.trim() ?? '';
  if (url.isEmpty) return true;
  final httpClient = client ?? http.Client();
  try {
    final access = (await token())?.trim();
    if (access == null || access.isEmpty) return false;
    final response = await httpClient
        .post(
          Uri.parse(url),
          headers: {
            'content-type': 'application/json',
            'authorization': 'Bearer $access',
          },
          body: jsonEncode({
            'allowed': allowed,
            'textVersion': aiConsentTextVersion,
          }),
        )
        .timeout(const Duration(seconds: 15));
    return response.statusCode == 200;
  } catch (_) {
    return false;
  } finally {
    if (client == null) httpClient.close();
  }
}
