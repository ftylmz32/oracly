/// Remembers the signed-in account before a Play purchase starts.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

Future<String?> requestPremiumAccountTag({
  required String? verifyUrl,
  required Future<String?> Function() token,
  http.Client? client,
}) async {
  final verify = verifyUrl?.trim() ?? '';
  if (!verify.endsWith('/v1/billing/verify')) return null;
  final url = verify.replaceFirst(
    RegExp(r'/verify$'),
    '/account-tag',
  );
  final httpClient = client ?? http.Client();
  try {
    final access = (await token())?.trim();
    if (access == null || access.isEmpty) return null;
    final response = await httpClient
        .post(
          Uri.parse(url),
          headers: {
            'content-type': 'application/json',
            'authorization': 'Bearer $access',
          },
          body: '{}',
        )
        .timeout(const Duration(seconds: 15));
    if (response.statusCode != 200) return null;
    final body = jsonDecode(response.body);
    final tag = body is Map ? body['androidTag'] : null;
    return tag is String && tag.length == 64 ? tag : null;
  } catch (_) {
    return null;
  } finally {
    if (client == null) httpClient.close();
  }
}
