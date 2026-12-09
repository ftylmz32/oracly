/// Remembers the signed-in account before a store purchase starts.
/// Android: 64-hex Play obfuscated id. iOS: StoreKit 2 appAccountToken UUID.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../fortune_pack/account/fortune_account_tag.dart';

/// Server-issued account tags. A field is null when absent or malformed.
class PremiumAccountTag {
  const PremiumAccountTag({this.androidTag, this.appleAccountToken});

  final String? androidTag;

  /// Lowercase UUID, or null when the server sent none or a non-UUID.
  final String? appleAccountToken;
}

/// Android Play path: unchanged contract (64-char androidTag or null).
Future<String?> requestPremiumAccountTag({
  required String? verifyUrl,
  required Future<String?> Function() token,
  http.Client? client,
}) async {
  final tags = await requestPremiumAccountTags(
    verifyUrl: verifyUrl,
    token: token,
    client: client,
  );
  return tags?.androidTag;
}

Future<PremiumAccountTag?> requestPremiumAccountTags({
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
    if (body is! Map) return null;
    final tag = body['androidTag'];
    final apple = body['appleAccountToken'];
    return PremiumAccountTag(
      androidTag: tag is String && tag.length == 64 ? tag : null,
      appleAccountToken: apple is String && isAppleAccountToken(apple)
          ? apple.trim().toLowerCase()
          : null,
    );
  } catch (_) {
    return null;
  } finally {
    if (client == null) httpClient.close();
  }
}
