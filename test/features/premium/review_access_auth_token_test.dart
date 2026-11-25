// Reviewer-access calls must carry the live Firebase ID token.
// Regression for Google Play review 2026-11-18: activation answered 401 while
// the same device's wallet calls answered 200 (no Authorization header).
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/firebase/firebase_auth_gateway.dart';
import 'package:oracly_new/core/auth/firebase/firebase_auth_user.dart';
import 'package:oracly_new/features/premium/services/review_access_auth_token.dart';

class _Gateway implements FirebaseAuthGateway {
  _Gateway({this.user, this.staleFirst = false});

  FirebaseAuthUserSnapshot? user;
  final String token = 'live-id-token';
  final bool staleFirst;
  int anonymousSignIns = 0;
  final refreshes = <bool>[];

  @override
  bool get isInitialized => true;

  @override
  FirebaseAuthUserSnapshot? get currentUser => user;

  @override
  Future<String?> currentIdToken({bool forceRefresh = false}) async {
    refreshes.add(forceRefresh);
    if (user == null) return null;
    if (staleFirst && !forceRefresh) return null;
    return token;
  }

  @override
  Future<FirebaseAuthUserSnapshot> signInAnonymously() async {
    anonymousSignIns++;
    return user = const FirebaseAuthUserSnapshot(uid: 'anon', isAnonymous: true);
  }

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

const _user = FirebaseAuthUserSnapshot(uid: 'u1', isAnonymous: true);

void main() {
  test('uses the live session even when the stored token manager is empty (the 401 case)', () async {
    final gateway = _Gateway(user: _user);
    final token = await ReviewAccessAuthToken.resolve(
      liveGateway: () => gateway,
      stored: () async => null,
    );
    expect(token, 'live-id-token');
  });

  test('prefers the live session over a stale stored token', () async {
    final token = await ReviewAccessAuthToken.resolve(
      liveGateway: () => _Gateway(user: _user),
      stored: () async => 'old-stored-token',
    );
    expect(token, 'live-id-token');
  });

  test('creates the guest session when none exists yet (fresh install, Premium first)', () async {
    final gateway = _Gateway();
    final token = await ReviewAccessAuthToken.resolve(liveGateway: () => gateway);
    expect(gateway.anonymousSignIns, 1);
    expect(token, 'live-id-token');
  });

  test('refreshes once when the cached ID token is unavailable', () async {
    final gateway = _Gateway(user: _user, staleFirst: true);
    final token = await ReviewAccessAuthToken.resolve(liveGateway: () => gateway);
    expect(gateway.refreshes, [false, true]);
    expect(token, 'live-id-token');
  });

  test('falls back to the stored token only without a live session, and never returns empty or an API key', () async {
    expect(await ReviewAccessAuthToken.resolve(liveGateway: () => null, stored: () async => 'stored'), 'stored');
    expect(await ReviewAccessAuthToken.resolve(liveGateway: () => null, stored: () async => '  '), isNull);
    expect(await ReviewAccessAuthToken.resolve(liveGateway: () => null, stored: () async => 'sk-secret'), isNull);
    expect(
      await ReviewAccessAuthToken.resolve(liveGateway: () => throw StateError('not ready'), stored: () async => null),
      isNull,
    );
  });
}
