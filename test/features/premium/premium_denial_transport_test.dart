/// A server Premium-gate refusal reaching the AI transport (Deep Tarot /
/// Soulmate `403 forbidden`, Luna `403 premium_required`) emits the denial
/// signal the Premium status controller re-verifies on. Other failures do not.
/// No real network: MockClient only.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:oracly_new/core/config/app_environment.dart';
import 'package:oracly_new/features/ai/production/ai_failure.dart';
import 'package:oracly_new/features/ai/production/ai_runtime_config.dart';
import 'package:oracly_new/features/ai/production/transport/ai_operation.dart';
import 'package:oracly_new/features/ai/production/transport/ai_proxy_request.dart';
import 'package:oracly_new/features/ai/production/transport/proxy_ai_transport.dart';
import 'package:oracly_new/features/premium/services/premium_denial_signal.dart';

import '../../support/test_app_check_token.dart';

const _config = AiRuntimeConfig(
  environment: AppEnvironment.production,
  proxyUrl: 'https://api.oracly.app/v1/ai/complete',
);

Future<(int signals, AiFailureKind? kind)> _run(int status, String code) async {
  var signals = 0;
  final sub = PremiumDenialSignal.stream.listen((_) => signals += 1);
  final transport = ProxyAiTransport(
    config: _config,
    appCheckToken: testAppCheckToken,
    accessToken: ({bool forceRefresh = false}) async => 'user-access-token',
    client: MockClient(
      (_) async => http.Response(
        jsonEncode({'success': false, 'error': {'code': code}}),
        status,
        headers: {'content-type': 'application/json'},
      ),
    ),
  );
  final outcome = await transport.execute(
    const AiProxyRequest(
      operation: AiOperation.chat,
      payload: {'userMessage': 'Merhaba, bugün nasılsın?'},
    ),
  );
  await Future<void>.delayed(Duration.zero);
  await sub.cancel();
  return (signals, outcome.failure?.kind);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('Deep Tarot / Soulmate gate (403 forbidden) emits one denial signal', () async {
    final (signals, kind) = await _run(403, 'forbidden');
    expect(signals, 1);
    expect(kind, AiFailureKind.unauthorized);
  });

  test('Luna gate (403 premium_required) emits one denial signal', () async {
    final (signals, kind) = await _run(403, 'premium_required');
    expect(signals, 1);
    expect(kind, AiFailureKind.premiumRequired);
  });

  test('App Check, auth, rate-limit and server errors do not', () async {
    for (final (status, code) in [
      (401, 'app_check_required'),
      (401, 'unauthorized'),
      (429, 'rate_limited'),
      (503, 'no_configuration'),
    ]) {
      final (signals, _) = await _run(status, code);
      expect(signals, 0, reason: '$status $code');
    }
  });
}
