/// Publishes the privacy toggle to the server consent record.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

const aiConsentTextVersion = '2026-11-26';

/// Consent record route on the same origin as the AI proxy; null when the
/// proxy is not configured.
String? aiConsentEndpointFor(String? proxyUrl) {
  final origin = proxyUrl?.trim().replaceFirst(RegExp(r'/v1/ai/complete$'), '');
  if (origin == null || origin.isEmpty) return null;
  return '$origin/v1/privacy/ai-consent';
}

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
    Future<http.Response> post(bool value) => httpClient
        .post(
          Uri.parse(url),
          headers: {
            'content-type': 'application/json',
            'authorization': 'Bearer $access',
          },
          body: jsonEncode({
            'allowed': value,
            'textVersion': aiConsentTextVersion,
          }),
        )
        .timeout(const Duration(seconds: 15));
    final response = await post(allowed);
    if (response.statusCode != 200) return false;
    if (!allowed || _sameVersion(response.body)) return true;
    // D-225: the server recorded a text this binary never showed — undo
    // the grant (best effort) and report failure; never keep it.
    await post(false);
    return false;
  } catch (_) {
    return false;
  } finally {
    if (client == null) httpClient.close();
  }
}

/// D-226: fail-closed — a missing version or unreadable body is not proof
/// that the server recorded the text this binary showed.
bool _sameVersion(String body) {
  try {
    final decoded = jsonDecode(body);
    if (decoded is! Map) return false;
    return decoded['textVersion'] == aiConsentTextVersion;
  } catch (_) {
    return false;
  }
}
