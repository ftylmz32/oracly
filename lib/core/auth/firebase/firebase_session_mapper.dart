/// Maps a Firebase user + ID token onto [AuthSession]. Does not decode JWT.
library;

import '../models/auth_session.dart';
import 'firebase_auth_user.dart';

abstract final class FirebaseSessionMapper {
  FirebaseSessionMapper._();

  static AuthSession fromUser({
    required FirebaseAuthUserSnapshot user,
    required String idToken,
    AuthProviderKind provider = AuthProviderKind.anonymous,
  }) {
    final resolved = user.isAnonymous
        ? AuthProviderKind.anonymous
        : _resolveProvider(user, provider);
    return AuthSession(
      userId: user.uid,
      provider: resolved,
      accessToken: idToken,
      refreshToken: '',
      expiresAt: DateTime.now().add(const Duration(hours: 1)),
      email: user.email,
      displayName: user.displayName,
      isGuest: user.isAnonymous,
    );
  }

  static AuthProviderKind _resolveProvider(
    FirebaseAuthUserSnapshot user,
    AuthProviderKind fallback,
  ) {
    if (fallback != AuthProviderKind.anonymous &&
        fallback != AuthProviderKind.guest) {
      return fallback;
    }
    if (user.providerIds.contains('google.com')) return AuthProviderKind.google;
    if (user.providerIds.contains('apple.com')) return AuthProviderKind.apple;
    if (user.providerIds.contains('password')) return AuthProviderKind.email;
    return fallback;
  }
}
