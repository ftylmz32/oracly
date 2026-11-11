/// Review access must survive a fresh PremiumService/PremiumStatusController
/// instance built on the SAME underlying storage — simulating an app
/// restart (or adb install -r, which preserves app data on Android) without
/// re-entering the reviewer code.
///
/// 2026-11-11: the code is sent ONLY on first activation. Every later check
/// is `GET /v1/review-access/status`; the local expiry is the offline bound.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/data/repositories/mock_premium_repository.dart';
import 'package:oracly_new/core/data/repositories/mock_user_repository.dart';
import 'package:oracly_new/core/data/repositories/review_access_repository.dart';
import 'package:oracly_new/core/services/premium_service.dart';
import 'package:oracly_new/core/storage/in_memory_secure_storage.dart';
import 'package:oracly_new/core/storage/premium_credential_keys.dart';
import 'package:oracly_new/core/storage/secure_storage.dart';
import 'package:oracly_new/features/premium/controllers/premium_status_controller.dart';
import 'package:oracly_new/features/premium/models/premium_entitlement_state.dart';
import 'package:oracly_new/features/premium/models/review_access_result.dart';
import 'package:oracly_new/features/premium/models/review_access_status.dart';
import 'package:oracly_new/features/premium/services/review_access_service.dart';
import 'package:oracly_new/features/premium/services/unavailable_premium_purchase.dart';
import 'package:shared_preferences/shared_preferences.dart';

final _expiry = DateTime.utc(2099).millisecondsSinceEpoch;

/// Server behaviour is scripted per session.
class _ScriptedReviewAccessService implements ReviewAccessService {
  _ScriptedReviewAccessService({
    ReviewAccessResult Function(String code)? onActivate,
    ReviewAccessStatus Function()? onStatus,
  }) : _activate = onActivate ??
           ((code) => code == 'PLAY-REVIEW-1'
               ? ReviewAccessResult.granted(expiresAtMs: _expiry)
               : ReviewAccessResult.denied('invalid_code')),
       _status = onStatus ?? (() => ReviewAccessStatus.active(_expiry));

  final ReviewAccessResult Function(String code) _activate;
  final ReviewAccessStatus Function() _status;
  int activateCalls = 0;
  int statusCalls = 0;

  @override
  bool get isConfigured => true;

  @override
  Future<ReviewAccessResult> activate(String code) async {
    activateCalls += 1;
    return _activate(code);
  }

  @override
  Future<ReviewAccessStatus> status() async {
    statusCalls += 1;
    return _status();
  }
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  /// Simulates an app process restart: SAME persisted storage, brand-new
  /// repository/service/PremiumService/PremiumStatusController graph.
  Future<(PremiumStatusController, _ScriptedReviewAccessService)> freshSessionOn(
    LocalStorage storage,
    SecureStorage secure, {
    ReviewAccessResult Function(String code)? onActivate,
    ReviewAccessStatus Function()? onStatus,
  }) async {
    final premium = MockPremiumRepository(storage, secureStorage: secure);
    final users = MockUserRepository(storage);
    final reviewRepo = ReviewAccessRepository(storage, secureStorage: secure);
    final reviewService = _ScriptedReviewAccessService(
      onActivate: onActivate,
      onStatus: onStatus,
    );
    final controller = PremiumStatusController(
      PremiumService(
        premium,
        users,
        const UnavailablePremiumPurchase(),
        null,
        reviewRepo,
        reviewService,
      ),
    );
    await controller.load();
    return (controller, reviewService);
  }

  Future<(LocalStorage, SecureStorage)> device() async {
    SharedPreferences.setMockInitialValues({});
    return (
      LocalStorage(await SharedPreferences.getInstance()),
      InMemorySecureStorage(),
    );
  }

  test('activate → restart → status confirms → Premium, and the code is never re-sent', () async {
    final (storage, secure) = await device();
    final (session1, _) = await freshSessionOn(storage, secure);
    expect(await session1.activateReviewAccess('PLAY-REVIEW-1'), isTrue);
    expect(session1.isPremium, isTrue);
    expect(await secure.read(PremiumCredentialKeys.reviewAccessCode), isNull,
        reason: 'the code is never stored');

    final (session2, server2) = await freshSessionOn(storage, secure);
    expect(session2.isPremium, isTrue);
    expect(session2.isReviewAccessActive, isTrue);
    expect(server2.activateCalls, 0, reason: 'later checks never activate');
    expect(server2.statusCalls, greaterThan(0));
  });

  test('revoked server-side → fresh instance → not Premium, local grant cleared', () async {
    final (storage, secure) = await device();
    final (session1, _) = await freshSessionOn(storage, secure);
    expect(await session1.activateReviewAccess('PLAY-REVIEW-1'), isTrue);

    final (session2, _) = await freshSessionOn(
      storage,
      secure,
      onStatus: () => ReviewAccessStatus.inactive('revoked'),
    );
    expect(session2.isPremium, isFalse);
    expect(session2.isReviewAccessActive, isFalse);
    expect(ReviewAccessRepository(storage, secureStorage: secure).isGrantedLocally, isFalse);
  });

  test('commerce inactive + valid review grant on a fresh instance → Premium', () async {
    final (storage, secure) = await device();
    final (session1, _) = await freshSessionOn(storage, secure);
    await session1.activateReviewAccess('PLAY-REVIEW-1');

    final (session2, _) = await freshSessionOn(storage, secure);
    expect(session2.entitlement.allowsPremiumFeatures, isFalse);
    expect(session2.isPremium, isTrue);
  });

  test('no stored review access → unchanged free behaviour, no server call', () async {
    final (storage, secure) = await device();
    final (session, server) = await freshSessionOn(storage, secure);
    expect(session.isPremium, isFalse);
    expect(session.isReviewAccessActive, isFalse);
    expect(server.statusCalls, 0);
    expect(server.activateCalls, 0);
  });

  test('transient status failure keeps an already-proven, unexpired grant; a definitive answer still wins', () async {
    final (storage, secure) = await device();
    final (session1, _) = await freshSessionOn(storage, secure);
    expect(await session1.activateReviewAccess('PLAY-REVIEW-1'), isTrue);

    for (final reason in ['network_or_parse', 'http_503', 'http_401', 'http_404']) {
      final (session, _) = await freshSessionOn(
        storage,
        secure,
        onStatus: () => ReviewAccessStatus.unknown(reason),
      );
      expect(session.isPremium, isTrue, reason: reason);
    }

    final (session3, _) = await freshSessionOn(
      storage,
      secure,
      onStatus: () => ReviewAccessStatus.inactive('expired'),
    );
    expect(session3.isPremium, isFalse);
  });

  test('legacy local flag from an older build (stored code, no expiry): code deleted, '
      'never Premium on a transient failure, adopted only when the server confirms', () async {
    final (storage, secure) = await device();
    await storage.setBool(ReviewAccessRepository.grantedKey, true);
    await secure.write(PremiumCredentialKeys.reviewAccessCode, 'OLD-CODE');

    final (offline, server) = await freshSessionOn(
      storage,
      secure,
      onStatus: () => ReviewAccessStatus.unknown('network_or_parse'),
    );
    expect(offline.isPremium, isFalse, reason: 'no known expiry → never assumed');
    expect(server.activateCalls, 0, reason: 'the legacy code is never re-sent');
    expect(await secure.read(PremiumCredentialKeys.reviewAccessCode), isNull);

    final (online, _) = await freshSessionOn(storage, secure);
    expect(online.isPremium, isTrue);
    expect(
      await ReviewAccessRepository(storage, secureStorage: secure).readExpiresAtMs(),
      _expiry,
    );
  });

  test('entitlement state for the review grant stays separate from commerce', () async {
    final (storage, secure) = await device();
    final (session, _) = await freshSessionOn(storage, secure);
    await session.activateReviewAccess('PLAY-REVIEW-1');
    expect(session.entitlement, isNot(PremiumEntitlementState.active));
  });
}
