/// Firebase ID token for the reviewer-access calls, resolved like every other
/// authenticated backend call (see ProxyAiHeaders / AiProxyReadiness): the
/// LIVE Firebase session is authoritative, a missing guest session is created
/// (anonymous sign-in, the app's normal first-run behaviour) and a stale ID
/// token is refreshed once. The token manager is only a fallback.
///
/// Why: Google Play reviewers (2026-11-18, production logs) got HTTP 401 on
/// POST /v1/review-access/activate while the same device's wallet calls,
/// which resolve the live session, answered 200 seconds before and after.
/// The review service read only the token manager captured when the provider
/// was first built; before Firebase Auth was ready that is the empty
/// secure-storage manager, so no Authorization header was ever sent.
/// Never invents or logs a token.
library;

import '../../../core/auth/firebase/firebase_auth_gateway.dart';

typedef StoredAccessToken = Future<String?> Function();

abstract final class ReviewAccessAuthToken {
  ReviewAccessAuthToken._();

  static Future<String?> resolve({
    required FirebaseAuthGateway? Function() liveGateway,
    StoredAccessToken? stored,
  }) async {
    FirebaseAuthGateway? gateway;
    try {
      gateway = liveGateway();
    } catch (_) {
      gateway = null;
    }
    if (gateway != null) {
      try {
        if (gateway.currentUser == null) await gateway.signInAnonymously();
      } catch (_) {
        // Fall through: an existing token or the stored fallback may still work.
      }
      for (final refresh in const [false, true]) {
        try {
          final token = (await gateway.currentIdToken(forceRefresh: refresh))?.trim();
          if (token != null && token.isNotEmpty && !token.startsWith('sk-')) {
            return token;
          }
        } catch (_) {
          // Try the forced refresh, then the stored fallback.
        }
      }
    }
    String? fallback;
    try {
      fallback = (await stored?.call())?.trim();
    } catch (_) {
      fallback = null;
    }
    if (fallback == null || fallback.isEmpty || fallback.startsWith('sk-')) {
      return null;
    }
    return fallback;
  }
}
