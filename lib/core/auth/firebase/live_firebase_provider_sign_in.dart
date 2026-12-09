/// Native Firebase Auth provider linking & sign-in (Google / Apple).
/// Keeps anonymous UID intact via `linkWithProvider` when upgrading a guest.
library;

import 'package:firebase_auth/firebase_auth.dart';

import '../models/auth_session.dart';
import 'firebase_auth_gateway.dart';
import 'firebase_auth_user.dart';

abstract class ProviderSignInGateway {
  /// Links current anonymous user to [provider] (preserving UID), or signs in.
  /// Returns `(snapshot, wasLinked)`.
  Future<(FirebaseAuthUserSnapshot, bool)> linkOrSignInWithProvider(
    AuthProviderKind provider,
  );

  /// Signs into an existing registered [provider] account (after collision).
  Future<FirebaseAuthUserSnapshot> signInWithExistingProvider(
    AuthProviderKind provider,
  );
}

abstract final class LiveFirebaseProviderSignIn {
  LiveFirebaseProviderSignIn._();

  static AuthProvider _buildProvider(AuthProviderKind kind) {
    switch (kind) {
      case AuthProviderKind.google:
        return GoogleAuthProvider()..addScope('email');
      case AuthProviderKind.apple:
        return AppleAuthProvider()..addScope('email');
      case AuthProviderKind.email:
      case AuthProviderKind.anonymous:
      case AuthProviderKind.guest:
        throw AuthGatewayException(
          'unsupported-provider',
          code: 'unsupported-provider',
        );
    }
  }

  static Future<(User, bool)> linkOrSignIn(
    FirebaseAuth auth,
    AuthProviderKind kind,
  ) async {
    final provider = _buildProvider(kind);
    try {
      final current = auth.currentUser;
      if (current != null && current.isAnonymous) {
        final cred = await current.linkWithProvider(provider);
        final user = cred.user ?? auth.currentUser;
        if (user == null) {
          throw AuthGatewayException('missing-user', code: 'missing-user');
        }
        return (user, true);
      }
      final cred = await auth.signInWithProvider(provider);
      final user = cred.user ?? auth.currentUser;
      if (user == null) {
        throw AuthGatewayException('missing-user', code: 'missing-user');
      }
      return (user, false);
    } on AuthGatewayException {
      rethrow;
    } on FirebaseAuthException catch (e) {
      throw AuthGatewayException(e.code, code: e.code);
    }
  }

  static Future<User> signInExisting(
    FirebaseAuth auth,
    AuthProviderKind kind,
  ) async {
    final provider = _buildProvider(kind);
    try {
      final cred = await auth.signInWithProvider(provider);
      final user = cred.user ?? auth.currentUser;
      if (user == null) {
        throw AuthGatewayException('missing-user', code: 'missing-user');
      }
      return user;
    } on AuthGatewayException {
      rethrow;
    } on FirebaseAuthException catch (e) {
      throw AuthGatewayException(e.code, code: e.code);
    }
  }
}
