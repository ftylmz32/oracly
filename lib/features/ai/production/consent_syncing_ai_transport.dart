/// D-225 — heals a missing server consent record while the person's own
/// on-device consent for THIS binary's text version is still "allowed".
///
/// [allowed] must be true only for consent stored with the current text
/// version by a real toggle action (ThirdPartyAiConsent.allows). Legacy or
/// other-version consent reads false: no request, no sync. A server
/// `ai_consent_required` refusal triggers at most one record sync and at
/// most one retry of the same request (same idempotency key) — never a loop.
/// A failed sync returns the existing consent failure (privacy toggle copy).
library;

import 'ai_failure.dart';
import 'ai_outcome.dart';
import 'transport/ai_proxy_request.dart';
import 'transport/ai_transport.dart';

/// Publishes the given choice through the existing authenticated route.
typedef AiConsentPublisher = Future<bool> Function(bool allowed);

class ConsentSyncingAiTransport implements AiTransport {
  ConsentSyncingAiTransport({
    required this.inner,
    required this.allowed,
    required this.publish,
  });

  final AiTransport inner;
  final bool Function() allowed;
  final AiConsentPublisher publish;

  Future<bool>? _inFlight;

  @override
  Future<AiOutcome<Map<String, dynamic>>> execute(
    AiProxyRequest request,
  ) async {
    if (!allowed()) {
      return AiOutcome.failure(AiFailure.thirdPartyConsent());
    }
    final first = await inner.execute(request);
    if (first.failure?.kind != AiFailureKind.thirdPartyConsent) return first;
    // Re-read at sync time: a withdrawal during the call wins.
    if (!allowed()) return first;
    if (!await _sync()) return first;
    if (!allowed()) return first;
    return inner.execute(request);
  }

  /// Concurrent refusals share one record write.
  Future<bool> _sync() {
    final running = _inFlight;
    if (running != null) return running;
    final next = _publish();
    _inFlight = next;
    return next.whenComplete(() => _inFlight = null);
  }

  Future<bool> _publish() async {
    final ok = await _safe(true);
    if (allowed()) return ok;
    // Withdrawn while the grant was in flight: the server must not stay
    // stale with "allowed".
    await _safe(false);
    return false;
  }

  Future<bool> _safe(bool value) async {
    try {
      return await publish(value);
    } catch (_) {
      return false;
    }
  }
}
