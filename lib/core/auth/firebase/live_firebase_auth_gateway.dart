/// Live Firebase Auth. Construct only after [FirebaseAuthBootstrap.isReady].
library;

import 'package:firebase_auth/firebase_auth.dart';
import 'package:flutter/foundation.dart' show listEquals;

import '../client_auth_deletion_policy.dart';
import '../models/auth_session.dart';
import 'firebase_auth_gateway.dart';
import 'firebase_auth_user.dart';
import 'live_firebase_auth_reauth.dart';
import 'live_firebase_provider_sign_in.dart';

class LiveFirebaseAuthGateway
    implements FirebaseAuthGateway, ProviderSignInGateway {
  LiveFirebaseAuthGateway([FirebaseAuth? auth])
      : _auth = auth ?? FirebaseAuth.instance;

  final FirebaseAuth _auth;

  @override
  bool get isInitialized => true;

  @override
  FirebaseAuthUserSnapshot? get currentUser => _map(_auth.currentUser);

  @override
  Stream<FirebaseAuthUserSnapshot?> authStateChanges() =>
      _auth.userChanges().map(_map).distinct(_sameIdentity);

  static bool _sameIdentity(
    FirebaseAuthUserSnapshot? a,
    FirebaseAuthUserSnapshot? b,
  ) {
    if (identical(a, b)) return true;
    if (a == null || b == null) return false;
    return a.uid == b.uid &&
        a.isAnonymous == b.isAnonymous &&
        a.email == b.email &&
        a.displayName == b.displayName &&
        listEquals(a.providerIds, b.providerIds);
  }

  @override
  Future<(FirebaseAuthUserSnapshot, bool)> linkOrSignInWithProvider(
    AuthProviderKind provider,
  ) async {
    final (user, linked) =
        await LiveFirebaseProviderSignIn.linkOrSignIn(_auth, provider);
    return (_require(user), linked);
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInWithExistingProvider(
    AuthProviderKind provider,
  ) async {
    final user =
        await LiveFirebaseProviderSignIn.signInExisting(_auth, provider);
    return _require(user);
  }

  @override
  Future<String?> currentIdToken({bool forceRefresh = false}) async {
    final user = _auth.currentUser;
    if (user == null) return null;
    return user.getIdToken(forceRefresh);
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInAnonymously() async {
    return _run(() async {
      final cred = await _auth.signInAnonymously();
      return _require(cred.user);
    });
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInWithEmail({
    required String email,
    required String password,
  }) async {
    return _run(() async {
      final cred = await _auth.signInWithEmailAndPassword(
        email: email,
        password: password,
      );
      return _require(cred.user);
    });
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInWithGoogle({
    required String idToken,
    String? accessToken,
  }) async {
    return _run(() async {
      final cred = await _auth.signInWithCredential(
        GoogleAuthProvider.credential(
          idToken: idToken,
          accessToken: accessToken,
        ),
      );
      return _require(cred.user);
    });
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInWithApple({
    required String idToken,
  }) async {
    return _run(() async {
      final oauth = OAuthProvider('apple.com').credential(idToken: idToken);
      final cred = await _auth.signInWithCredential(oauth);
      return _require(cred.user);
    });
  }

  @override
  Future<void> reauthenticateWithGoogle({
    required String idToken,
    String? accessToken,
  }) =>
      LiveFirebaseAuthReauth.withCredential(
        _auth,
        GoogleAuthProvider.credential(
          idToken: idToken,
          accessToken: accessToken,
        ),
      );

  @override
  Future<void> reauthenticateWithGoogleProvider() =>
      LiveFirebaseAuthReauth.withProvider(
        _auth,
        GoogleAuthProvider()..addScope('email'),
      );

  @override
  Future<void> reauthenticateWithApple({required String idToken}) =>
      LiveFirebaseAuthReauth.withCredential(
        _auth,
        OAuthProvider('apple.com').credential(idToken: idToken),
      );

  @override
  Future<void> reauthenticateWithAppleProvider() =>
      LiveFirebaseAuthReauth.withProvider(
        _auth,
        AppleAuthProvider()..addScope('email'),
      );

  @override
  Future<void> reauthenticateWithEmail({
    required String email,
    required String password,
  }) =>
      LiveFirebaseAuthReauth.withCredential(
        _auth,
        EmailAuthProvider.credential(email: email, password: password),
      );

  @override
  Future<void> signOut() => _auth.signOut();

  @override
  Future<void> deleteCurrentUser() async {
    // D-199 — last barrier before the real `user.delete()`: a shared Auth
    // user is deleted only in a verified production build.
    if (!ClientAuthDeletionPolicy.allowsIdentityDelete) {
      throw AuthGatewayException(
        'client-auth-delete-disabled',
        code: 'client-auth-delete-disabled',
      );
    }
    try {
      final user = _auth.currentUser;
      if (user == null) {
        throw AuthGatewayException('no-current-user', code: 'no-current-user');
      }
      await user.delete();
    } on AuthGatewayException {
      rethrow;
    } on FirebaseAuthException catch (e) {
      throw AuthGatewayException(e.code, code: e.code);
    }
  }

  Future<FirebaseAuthUserSnapshot> _run(
    Future<FirebaseAuthUserSnapshot> Function() action,
  ) async {
    try {
      return await action();
    } on FirebaseAuthException catch (e) {
      throw AuthGatewayException(e.code, code: e.code);
    }
  }

  FirebaseAuthUserSnapshot _require(User? user) {
    final mapped = _map(user);
    if (mapped == null) {
      throw AuthGatewayException('missing-user', code: 'missing-user');
    }
    return mapped;
  }

  FirebaseAuthUserSnapshot? _map(User? user) {
    if (user == null) return null;
    return FirebaseAuthUserSnapshot(
      uid: user.uid,
      email: user.email,
      displayName: user.displayName,
      isAnonymous: user.isAnonymous,
      providerIds: [for (final info in user.providerData) info.providerId],
    );
  }
}
