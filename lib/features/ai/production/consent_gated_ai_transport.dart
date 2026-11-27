/// Blocks a model call until the person allows third-party processing.
library;

import 'ai_failure.dart';
import 'ai_outcome.dart';
import 'transport/ai_proxy_request.dart';
import 'transport/ai_transport.dart';

class ConsentGatedAiTransport implements AiTransport {
  const ConsentGatedAiTransport({
    required this.inner,
    required this.allowed,
  });

  final AiTransport inner;
  final bool Function() allowed;

  @override
  Future<AiOutcome<Map<String, dynamic>>> execute(AiProxyRequest request) {
    if (!allowed()) {
      return Future.value(AiOutcome.failure(AiFailure.thirdPartyConsent()));
    }
    return inner.execute(request);
  }
}
