/// 2026-11-11 — reviewer-access lifecycle on the client.
/// Server is authoritative (`GET /v1/review-access/status`); the code is used
/// once; the local expiry bounds the grant offline; account switch never
/// carries it over; real (paid) Premium is never affected; a server Premium
/// denial makes a stale "Premium" UI re-verify.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/data/repositories/mock_premium_repository.dart';
import 'package:oracly_new/core/data/repositories/mock_user_repository.dart';
import 'package:oracly_new/core/data/repositories/review_access_repository.dart';
import 'package:oracly_new/core/domain/models/premium_plan.dart';
import 'package:oracly_new/core/services/premium_service.dart';
import 'package:oracly_new/core/storage/in_memory_secure_storage.dart';
import 'package:oracly_new/core/storage/premium_credential_keys.dart';
import 'package:oracly_new/core/storage/secure_storage.dart';
import 'package:oracly_new/features/premium/controllers/premium_status_controller.dart';
import 'package:oracly_new/features/premium/models/review_access_result.dart';
import 'package:oracly_new/features/premium/models/review_access_status.dart';
import 'package:oracly_new/features/premium/services/premium_denial_signal.dart';
import 'package:oracly_new/features/premium/services/review_access_service.dart';
import 'package:oracly_new/features/premium/services/unavailable_premium_purchase.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _day = Duration(days: 1);

/// A server whose state the test changes over time.
class _Server implements ReviewAccessService {
  _Server(this.clock);

  final DateTime Function() clock;
  String validCode = 'PLAY-REVIEW-1';
  int? grantExpiresAtMs;
  bool revoked = false;
  bool disabled = false;
  bool lockedNewClaims = false;
  bool oldBackend = false; // v5-and-older: no expiry, no status route
  ReviewAccessStatus? forcedStatus;
  int activateCalls = 0;
  int statusCalls = 0;
  final submitted = <String>[];

  @override
  bool get isConfigured => true;

  @override
  Future<ReviewAccessResult> activate(String code) async {
    activateCalls += 1;
    submitted.add(code);
    if (oldBackend) {
      return code == validCode
          ? ReviewAccessResult.granted()
          : ReviewAccessResult.denied('invalid_code');
    }
    if (disabled) return ReviewAccessResult.denied('disabled');
    if (lockedNewClaims) return ReviewAccessResult.denied('locked');
    if (code != validCode) return ReviewAccessResult.denied('invalid_code');
    grantExpiresAtMs ??= clock().add(const Duration(days: 14)).millisecondsSinceEpoch;
    return ReviewAccessResult.granted(expiresAtMs: grantExpiresAtMs);
  }

  @override
  Future<ReviewAccessStatus> status() async {
    statusCalls += 1;
    if (forcedStatus != null) return forcedStatus!;
    if (oldBackend) return ReviewAccessStatus.unknown('http_404');
    if (disabled) return ReviewAccessStatus.inactive('disabled');
    final expires = grantExpiresAtMs;
    if (expires == null) return ReviewAccessStatus.inactive('none');
    if (revoked) return ReviewAccessStatus.inactive('revoked');
    if (clock().millisecondsSinceEpoch >= expires) {
      return ReviewAccessStatus.inactive('expired');
    }
    return ReviewAccessStatus.active(expires);
  }
}

class _World {
  _World(this.storage, this.secure, this.server, this.premiumRepo, this.service, this.status);

  final LocalStorage storage;
  final SecureStorage secure;
  final _Server server;
  final MockPremiumRepository premiumRepo;
  final PremiumService service;
  final PremiumStatusController status;

  ReviewAccessRepository get repo => ReviewAccessRepository(storage, secureStorage: secure);
}

DateTime _now = DateTime.utc(2026, 11, 11, 12);

Future<_World> _world({String owner = 'owner-a'}) async {
  SharedPreferences.setMockInitialValues({});
  final storage = LocalStorage(await SharedPreferences.getInstance());
  await storage.setString(UserLocalDataIsolation.ownerKey, owner);
  final secure = InMemorySecureStorage();
  return _session(storage, secure, _Server(() => _now));
}

Future<_World> _session(LocalStorage storage, SecureStorage secure, _Server server) async {
  final premiumRepo = MockPremiumRepository(storage, secureStorage: secure);
  final service = PremiumService(
    premiumRepo,
    MockUserRepository(storage),
    const UnavailablePremiumPurchase(),
    null,
    ReviewAccessRepository(storage, secureStorage: secure),
    server,
  )..reviewClock = () => _now;
  final status = PremiumStatusController(service, now: () => _now);
  await status.load();
  return _World(storage, secure, server, premiumRepo, service, status);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUp(() => _now = DateTime.utc(2026, 11, 11, 12));

  test('1. first activation succeeds and stores only the server expiry', () async {
    final w = await _world();
    final result = await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
    expect(result.granted, isTrue);
    expect(w.status.isPremium, isTrue);
    expect(await w.repo.readExpiresAtMs(), w.server.grantExpiresAtMs);
    expect(await w.secure.read(PremiumCredentialKeys.reviewAccessCode), isNull);
  });

  test('2. later checks use status only — the code is never sent again', () async {
    final w = await _world();
    await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
    expect(w.server.activateCalls, 1);
    for (var i = 0; i < 3; i++) {
      _now = _now.add(const Duration(minutes: 5));
      await w.status.forceReconcile();
      expect(w.status.isPremium, isTrue);
    }
    final restarted = await _session(w.storage, w.secure, w.server);
    expect(restarted.status.isPremium, isTrue);
    expect(w.server.activateCalls, 1);
    expect(w.server.submitted, ['PLAY-REVIEW-1']);
    expect(w.server.statusCalls, greaterThanOrEqualTo(4));
  });

  test('3. an active grant is not lost when new activations are locked', () async {
    final w = await _world();
    await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
    w.server.lockedNewClaims = true;
    final retry = await w.status.activateReviewAccessResult('typo');
    expect(retry.granted, isFalse);
    expect(retry.reason, 'locked');
    await w.status.forceReconcile();
    expect(w.status.isPremium, isTrue, reason: 'status is not subject to the lock');
    expect(w.repo.isGrantedLocally, isTrue);
  });

  test('4. an expired grant is dropped — online via status, and offline via the local expiry', () async {
    final w = await _world();
    await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
    _now = _now.add(const Duration(days: 14, minutes: 1));
    await w.status.forceReconcile();
    expect(w.status.isPremium, isFalse);
    expect(w.repo.isGrantedLocally, isFalse);

    final o = await _world();
    await o.status.activateReviewAccessResult('PLAY-REVIEW-1');
    o.server.forcedStatus = ReviewAccessStatus.unknown('network_or_parse');
    _now = _now.add(_day);
    await o.status.forceReconcile();
    expect(o.status.isPremium, isTrue, reason: 'proven and still within its expiry');
    _now = _now.add(const Duration(days: 14));
    final statusCallsBefore = o.server.statusCalls;
    await o.status.forceReconcile();
    expect(o.status.isPremium, isFalse, reason: 'local expiry passed — no network needed');
    expect(o.server.statusCalls, statusCallsBefore, reason: 'decided offline');
  });

  test('5. a revoked or disabled grant is dropped on the next check', () async {
    for (final mutate in <void Function(_Server)>[(s) => s.revoked = true, (s) => s.disabled = true]) {
      final w = await _world();
      await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
      mutate(w.server);
      await w.status.forceReconcile();
      expect(w.status.isPremium, isFalse);
      expect(w.repo.isGrantedLocally, isFalse);
      expect(await w.repo.readExpiresAtMs(), isNull);
    }
  });

  test('6. network error / 503 / old backend never create a Premium grant', () async {
    for (final status in [
      ReviewAccessStatus.unknown('network_or_parse'),
      ReviewAccessStatus.unknown('http_503'),
    ]) {
      final w = await _world();
      w.server.forcedStatus = status;
      // Activation itself failing transiently:
      final failing = _Server(() => _now)..forcedStatus = status;
      final w2 = await _session(w.storage, w.secure, failing);
      expect(w2.status.isPremium, isFalse);
      expect(w2.repo.isGrantedLocally, isFalse);
    }
    // Server said "granted" but gave no expiry (older backend): not kept.
    final old = await _world();
    old.server.oldBackend = true;
    final result = await old.status.activateReviewAccessResult('PLAY-REVIEW-1');
    expect(result.granted, isFalse);
    expect(result.definitive, isFalse);
    expect(old.repo.isGrantedLocally, isFalse);
    expect(old.status.isPremium, isFalse);
  });

  test('7. real paid Premium is unaffected when the review grant ends', () async {
    final w = await _world();
    await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
    await w.premiumRepo.activatePlan(PremiumPlanKind.yearly, authoritative: true);
    w.server.revoked = true;
    await w.status.forceReconcile();
    expect(w.premiumRepo.isActiveNow, isTrue, reason: 'commerce record untouched');
    expect(w.status.isReviewAccessActive, isFalse);
  });

  test('8. a tampered local flag/expiry cannot make a normal user Premium', () async {
    final w = await _world();
    await w.storage.setBool(ReviewAccessRepository.grantedKey, true);
    await w.secure.write(
      PremiumCredentialKeys.reviewAccessExpiresAtMs,
      '${DateTime.utc(2099).millisecondsSinceEpoch}',
    );
    final tampered = await _session(w.storage, w.secure, w.server);
    expect(tampered.status.isPremium, isFalse, reason: 'server says none');
    expect(tampered.repo.isGrantedLocally, isFalse);
  });

  test('account switch: another account on the same device never inherits the grant', () async {
    final w = await _world(owner: 'owner-a');
    await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
    expect(w.storage.getString(ReviewAccessRepository.ownerKey), 'owner-a');
    await w.storage.setString(UserLocalDataIsolation.ownerKey, 'owner-b');
    final b = await _session(w.storage, w.secure, w.server);
    expect(b.status.isPremium, isFalse);
    expect(b.repo.isGrantedLocally, isFalse);
  });

  group('9. server Premium denial → re-verification (Deep Tarot / Soulmate / Luna)', () {
    test('403 forbidden/premium_required are recognised; other errors are not', () {
      expect(PremiumDenialSignal.isPremiumDenial(403, 'forbidden'), isTrue);
      expect(PremiumDenialSignal.isPremiumDenial(403, 'premium_required'), isTrue);
      expect(PremiumDenialSignal.isPremiumDenial(401, 'forbidden'), isFalse);
      expect(PremiumDenialSignal.isPremiumDenial(403, 'app_check_required'), isFalse);
      expect(PremiumDenialSignal.isPremiumDenial(503, 'premium_required'), isFalse);
    });

    test('a stale Premium UI re-verifies once on a denial and drops the revoked grant', () async {
      final w = await _world();
      await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
      w.server.revoked = true;
      final before = w.server.statusCalls;
      PremiumDenialSignal.notify();
      await Future<void>.delayed(Duration.zero);
      await pumpEventQueue();
      expect(w.server.statusCalls, before + 1);
      expect(w.status.isPremium, isFalse);
    });

    test('throttled, and never runs for a user who is not shown as Premium', () async {
      final w = await _world();
      await w.status.activateReviewAccessResult('PLAY-REVIEW-1');
      expect(await w.status.onServerPremiumDenial(), isTrue);
      expect(await w.status.onServerPremiumDenial(), isFalse, reason: 'throttled');
      _now = _now.add(PremiumStatusController.denialHealThrottle);
      expect(await w.status.onServerPremiumDenial(), isTrue);

      final free = await _world();
      expect(await free.status.onServerPremiumDenial(), isFalse);
      expect(free.server.statusCalls, 0);
    });
  });
}
