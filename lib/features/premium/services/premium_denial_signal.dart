/// A server Premium gate refused a request (Deep Tarot / Soulmate `forbidden`,
/// Luna `premium_required`). The Premium status controller listens and
/// re-verifies — so a client that still *shows* Premium (expired or revoked
/// review access, lapsed subscription) heals itself instead of looping on 403.
/// Carries no data; never grants anything.
library;

import 'dart:async';

abstract final class PremiumDenialSignal {
  PremiumDenialSignal._();

  static final StreamController<void> _controller =
      StreamController<void>.broadcast(sync: false);

  static Stream<void> get stream => _controller.stream;

  /// True for the server's Premium-gate refusals only.
  static bool isPremiumDenial(int statusCode, String? errorCode) {
    if (statusCode != 403) return false;
    final code = (errorCode ?? '').trim().toLowerCase();
    return code == 'forbidden' || code == 'premium_required';
  }

  static void notify() {
    if (_controller.isClosed) return;
    _controller.add(null);
  }
}
