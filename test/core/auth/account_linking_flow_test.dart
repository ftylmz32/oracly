import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/account_linking_auth_service.dart';
import 'package:oracly_new/core/auth/auth_copy.dart';
import 'package:oracly_new/core/auth/firebase/firebase_auth_gateway.dart';
import 'package:oracly_new/core/auth/firebase/firebase_auth_service.dart';
import 'package:oracly_new/core/auth/firebase/firebase_auth_user.dart';
import 'package:oracly_new/core/auth/firebase/live_firebase_provider_sign_in.dart';
import 'package:oracly_new/core/auth/models/auth_session.dart';
import 'package:oracly_new/core/auth/session_manager.dart';
import 'package:oracly_new/core/auth/token_manager.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation_result.dart';

class _MemTokens implements TokenManager {
  String? _access;
  @override
  Future<void> clearTokens() async => _access = null;
  @override
  Future<String?> getAccessToken({bool forceRefresh = false}) async => _access;
  @override
  Future<String?> getRefreshToken() async => null;
  @override
  Future<bool> hasValidAccessToken() async => _access != null;
  @override
  Future<bool> hasValidSession() async => _access != null;
  @override
  Future<void> saveTokens({
    required String accessToken,
    String? refreshToken,
    DateTime? expiresAt,
  }) async =>
      _access = accessToken;
}

class _FakeIsolation implements UserLocalDataIsolation {
  final List<String> seenUids = [];
  @override
  Future<UserLocalDataIsolationResult> onSignedIn(String uid) async {
    seenUids.add(uid);
    return UserLocalDataIsolationResult.noSwitchNeeded();
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

class _LinkableGateway implements FirebaseAuthGateway, ProviderSignInGateway {
  _LinkableGateway(this._user);

  final _ctrl = StreamController<FirebaseAuthUserSnapshot?>.broadcast();
  FirebaseAuthUserSnapshot? _user;
  AuthGatewayException? linkError;
  FirebaseAuthUserSnapshot? existingUser;
  int forceRefreshCount = 0;

  @override
  bool get isInitialized => true;
  @override
  FirebaseAuthUserSnapshot? get currentUser => _user;
  @override
  Stream<FirebaseAuthUserSnapshot?> authStateChanges() => _ctrl.stream;
  @override
  Future<String?> currentIdToken({bool forceRefresh = false}) async {
    if (forceRefresh) forceRefreshCount++;
    return _user == null ? null : 'real_jwt_${_user!.uid}';
  }

  @override
  Future<(FirebaseAuthUserSnapshot, bool)> linkOrSignInWithProvider(
    AuthProviderKind provider,
  ) async {
    if (linkError != null) throw linkError!;
    final cur = _user;
    if (cur != null && cur.isAnonymous) {
      _user = FirebaseAuthUserSnapshot(
        uid: cur.uid,
        email: 'fatih@example.com',
        displayName: 'Fatih',
        isAnonymous: false,
        providerIds: [
          provider == AuthProviderKind.apple ? 'apple.com' : 'google.com',
        ],
      );
      _ctrl.add(_user);
      return (_user!, true);
    }
    _user = existingUser ??
        const FirebaseAuthUserSnapshot(
          uid: 'uid-direct',
          email: 'fatih@example.com',
          isAnonymous: false,
          providerIds: ['google.com'],
        );
    _ctrl.add(_user);
    return (_user!, false);
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInWithExistingProvider(
    AuthProviderKind provider,
  ) async {
    _user = existingUser!;
    _ctrl.add(_user);
    return _user!;
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInAnonymously() async => _user!;
  @override
  Future<FirebaseAuthUserSnapshot> signInWithEmail({
    required String email,
    required String password,
  }) async =>
      _user!;
  @override
  Future<FirebaseAuthUserSnapshot> signInWithGoogle({
    required String idToken,
    String? accessToken,
  }) async =>
      _user!;
  @override
  Future<FirebaseAuthUserSnapshot> signInWithApple({
    required String idToken,
  }) async =>
      _user!;
  @override
  Future<void> signOut() async {
    _user = null;
    _ctrl.add(null);
  }

  @override
  Future<void> deleteCurrentUser() async {}
  @override
  Future<void> reauthenticateWithGoogle({
    required String idToken,
    String? accessToken,
  }) async {}
  @override
  Future<void> reauthenticateWithGoogleProvider() async {}
  @override
  Future<void> reauthenticateWithApple({required String idToken}) async {}
  @override
  Future<void> reauthenticateWithAppleProvider() async {}
  @override
  Future<void> reauthenticateWithEmail({
    required String email,
    required String password,
  }) async {}
}

void main() {
  test('links anonymous account in-place preserving UID and refreshing token',
      () async {
    final gw = _LinkableGateway(
      const FirebaseAuthUserSnapshot(uid: 'anon-123', isAnonymous: true),
    );
    final tokens = _MemTokens();
    final sessions = InMemorySessionManager(tokens);
    final isolation = _FakeIsolation();
    final auth = FirebaseAuthService(
      gateway: gw,
      tokens: tokens,
      sessions: sessions,
      isolation: isolation,
    );
    addTearDown(auth.dispose);

    expect(auth.isCurrentUserAnonymous, isTrue);
    final outcome = await auth.linkOrSignInWithProvider(AuthProviderKind.google);

    expect(outcome.status, AccountSignInStatus.linked);
    expect(outcome.session?.userId, 'anon-123');
    expect(outcome.session?.provider, AuthProviderKind.google);
    expect(auth.isCurrentUserAnonymous, isFalse);
    expect(gw.forceRefreshCount, greaterThanOrEqualTo(1));
    // Verify _syncSession stream event preserves google provider (no clobber).
    await Future<void>.delayed(Duration.zero);
    expect(sessions.currentSession?.provider, AuthProviderKind.google);
    expect(sessions.currentSession?.isGuest, isFalse);
  });

  test('collision does not switch account or lose anonymous session', () async {
    final gw = _LinkableGateway(
      const FirebaseAuthUserSnapshot(uid: 'anon-123', isAnonymous: true),
    )
      ..linkError = AuthGatewayException(
        'credential-already-in-use',
        code: 'credential-already-in-use',
      )
      ..existingUser = const FirebaseAuthUserSnapshot(
        uid: 'existing-999',
        email: 'existing@example.com',
        isAnonymous: false,
        providerIds: ['google.com'],
      );
    final tokens = _MemTokens();
    final sessions = InMemorySessionManager(tokens);
    final isolation = _FakeIsolation();
    final auth = FirebaseAuthService(
      gateway: gw,
      tokens: tokens,
      sessions: sessions,
      isolation: isolation,
    );
    addTearDown(auth.dispose);

    final collision =
        await auth.linkOrSignInWithProvider(AuthProviderKind.google);
    expect(collision.status, AccountSignInStatus.collision);
    expect(auth.currentUserId, 'anon-123');
    expect(auth.isCurrentUserAnonymous, isTrue);
    expect(isolation.seenUids, isEmpty);

    // Explicit switch after user confirmation
    final switched =
        await auth.signInWithExistingProvider(AuthProviderKind.google);
    expect(switched.status, AccountSignInStatus.signedIn);
    expect(switched.session?.userId, 'existing-999');
    expect(auth.isCurrentUserAnonymous, isFalse);
    expect(isolation.seenUids, contains('existing-999'));
  });

  test('maps cancelled and operation-not-allowed safely', () async {
    final gw = _LinkableGateway(
      const FirebaseAuthUserSnapshot(uid: 'anon-123', isAnonymous: true),
    );
    final auth = FirebaseAuthService(gateway: gw);
    addTearDown(auth.dispose);

    gw.linkError = AuthGatewayException(
      'web-context-canceled',
      code: 'web-context-canceled',
    );
    final cancelled =
        await auth.linkOrSignInWithProvider(AuthProviderKind.google);
    expect(cancelled.status, AccountSignInStatus.cancelled);

    gw.linkError = AuthGatewayException(
      'operation-not-allowed',
      code: 'operation-not-allowed',
    );
    final notAllowed =
        await auth.linkOrSignInWithProvider(AuthProviderKind.apple);
    expect(notAllowed.status, AccountSignInStatus.failed);
    expect(notAllowed.message, AuthCopy.notConfigured);
  });
}
