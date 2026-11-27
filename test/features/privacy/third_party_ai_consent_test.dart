import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/ai/production/ai_failure.dart';
import 'package:oracly_new/features/ai/production/ai_outcome.dart';
import 'package:oracly_new/features/ai/production/consent_gated_ai_transport.dart';
import 'package:oracly_new/features/ai/production/transport/ai_operation.dart';
import 'package:oracly_new/features/ai/production/transport/ai_proxy_request.dart';
import 'package:oracly_new/features/ai/production/transport/ai_transport.dart';
import 'package:oracly_new/features/privacy/services/third_party_ai_consent.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('consent is per owner and is read at send time', () async {
    SharedPreferences.setMockInitialValues(<String, Object>{});
    final storage = await LocalStorage.open();

    expect(ThirdPartyAiConsent.allows(storage), isFalse);
    expect(await ThirdPartyAiConsent.save(storage, true), isFalse);

    await storage.setString(UserLocalDataIsolation.ownerKey, 'owner-a');
    expect(ThirdPartyAiConsent.allows(storage), isFalse);
    expect(await ThirdPartyAiConsent.save(storage, true), isTrue);
    expect(ThirdPartyAiConsent.allows(storage), isTrue);

    final restarted = await LocalStorage.open();
    expect(ThirdPartyAiConsent.allows(restarted), isTrue);

    await ThirdPartyAiConsent.save(storage, false);
    expect(ThirdPartyAiConsent.allows(storage), isFalse);

    await ThirdPartyAiConsent.save(storage, true);
    await storage.setString(UserLocalDataIsolation.ownerKey, 'owner-b');
    expect(ThirdPartyAiConsent.allows(storage), isFalse);

    final inner = _CountingTransport();
    var allowed = true;
    final gate = ConsentGatedAiTransport(
      inner: inner,
      allowed: () => allowed,
    );
    allowed = false;
    final outcome = await gate.execute(
      const AiProxyRequest(operation: AiOperation.chat, payload: {}),
    );
    expect(outcome.isFailure, isTrue);
    expect(outcome.failure?.kind, AiFailureKind.thirdPartyConsent);
    expect(inner.calls, 0);
  });
}

class _CountingTransport implements AiTransport {
  int calls = 0;

  @override
  Future<AiOutcome<Map<String, dynamic>>> execute(AiProxyRequest request) {
    calls++;
    return Future.value(AiOutcome.success(const <String, dynamic>{}));
  }
}
