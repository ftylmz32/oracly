/// 2026-11-10: the activate route now requires App Check (like every other
/// protected route) and stores the grant server-side. The client must send
/// the App Check token, never invent `granted`, and treat server-side
/// storage trouble (503) as non-definitive.
library;

import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:oracly_new/features/premium/services/review_access_service.dart';

void main() {
  const url = 'https://api.example/v1/review-access/activate';

  test('sends Firebase auth + App Check headers and only the code', () async {
    late http.Request seen;
    final service = HttpReviewAccessService(
      activateUrl: url,
      accessTokenProvider: () async => 'firebase-id-token',
      appCheckTokenProvider: () async => 'app-check-token',
      client: MockClient((request) async {
        seen = request;
        return http.Response(jsonEncode({'granted': true}), 200);
      }),
    );
    final result = await service.activate('  rv-code  ');
    expect(result.granted, isTrue);
    expect(seen.headers['Authorization'], 'Bearer firebase-id-token');
    expect(seen.headers[HttpReviewAccessService.appCheckHeader], 'app-check-token');
    expect(jsonDecode(seen.body), {'code': 'rv-code'});
  });

  test('a missing App Check token omits the header; a 401 is not definitive', () async {
    late http.Request seen;
    final service = HttpReviewAccessService(
      activateUrl: url,
      accessTokenProvider: () async => 'firebase-id-token',
      appCheckTokenProvider: () async => null,
      client: MockClient((request) async {
        seen = request;
        return http.Response('', 401);
      }),
    );
    final result = await service.activate('rv-code');
    expect(seen.headers.containsKey(HttpReviewAccessService.appCheckHeader), isFalse);
    expect(result.granted, isFalse);
    expect(result.definitive, isFalse);
  });

  test('server storage unavailable (503) is never a grant and not definitive', () async {
    final service = HttpReviewAccessService(
      activateUrl: url,
      appCheckTokenProvider: () async => throw StateError('app check down'),
      client: MockClient(
        (_) async => http.Response(jsonEncode({'granted': false, 'reason': 'unavailable'}), 503),
      ),
    );
    final result = await service.activate('rv-code');
    expect(result.granted, isFalse);
    expect(result.definitive, isFalse);
  });

  test('server verdicts (used / expired / revoked / locked / disabled) are definitive denials', () async {
    for (final reason in ['code_already_used', 'expired', 'revoked', 'locked', 'disabled']) {
      final service = HttpReviewAccessService(
        activateUrl: url,
        client: MockClient(
          (_) async => http.Response(jsonEncode({'granted': false, 'reason': reason}), 200),
        ),
      );
      final result = await service.activate('rv-code');
      expect(result.granted, isFalse, reason: reason);
      expect(result.reason, reason);
      expect(result.definitive, isTrue, reason: reason);
    }
  });

  test('activation carries the server expiry; an older backend gives none', () async {
    final withExpiry = HttpReviewAccessService(
      activateUrl: url,
      client: MockClient(
        (_) async => http.Response(jsonEncode({'granted': true, 'expiresAtMs': 1795000000000}), 200),
      ),
    );
    expect((await withExpiry.activate('rv-code')).expiresAtMs, 1795000000000);
    final old = HttpReviewAccessService(
      activateUrl: url,
      client: MockClient((_) async => http.Response(jsonEncode({'granted': true}), 200)),
    );
    final r = await old.activate('rv-code');
    expect(r.granted, isTrue);
    expect(r.expiresAtMs, isNull);
  });

  test('status is a GET to /status with auth + App Check, never a code', () async {
    late http.Request seen;
    final service = HttpReviewAccessService(
      activateUrl: url,
      accessTokenProvider: () async => 'firebase-id-token',
      appCheckTokenProvider: () async => 'app-check-token',
      client: MockClient((request) async {
        seen = request;
        return http.Response(jsonEncode({'active': true, 'expiresAtMs': 1795000000000}), 200);
      }),
    );
    final status = await service.status();
    expect(seen.method, 'GET');
    expect(seen.url.toString(), 'https://api.example/v1/review-access/status');
    expect(seen.url.query, isEmpty);
    expect(seen.body, isEmpty);
    expect(seen.headers['Authorization'], 'Bearer firebase-id-token');
    expect(seen.headers[HttpReviewAccessService.appCheckHeader], 'app-check-token');
    expect(status.active, isTrue);
    expect(status.expiresAtMs, 1795000000000);
  });

  test('status: inactive answers are definitive; transport/server trouble is unknown', () async {
    for (final reason in ['none', 'expired', 'revoked', 'disabled', 'not_configured']) {
      final s = await HttpReviewAccessService(
        activateUrl: url,
        client: MockClient(
          (_) async => http.Response(jsonEncode({'active': false, 'expiresAtMs': null, 'reason': reason}), 200),
        ),
      ).status();
      expect((s.active, s.definitive, s.reason), (false, true, reason));
    }
    for (final response in [
      http.Response(jsonEncode({'active': false, 'reason': 'unavailable'}), 503),
      http.Response('', 401),
      http.Response('', 404), // older backend without the route
      http.Response('', 429),
      http.Response('not json', 200),
      http.Response(jsonEncode({'active': true}), 200), // active without expiry
    ]) {
      final s = await HttpReviewAccessService(
        activateUrl: url,
        client: MockClient((_) async => response),
      ).status();
      expect(s.active, isFalse, reason: '${response.statusCode} ${response.body}');
      expect(s.definitive, isFalse, reason: '${response.statusCode} ${response.body}');
    }
    final thrown = await HttpReviewAccessService(
      activateUrl: url,
      client: MockClient((_) async => throw Exception('offline')),
    ).status();
    expect((thrown.active, thrown.definitive), (false, false));
  });
}
