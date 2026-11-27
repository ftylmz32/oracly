/// Android Play acknowledgement follows a server-active verify.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/data/repositories/mock_premium_repository.dart';
import 'package:oracly_new/core/data/repositories/mock_user_repository.dart';
import 'package:oracly_new/core/domain/models/premium_plan.dart';
import 'package:oracly_new/core/services/premium_service.dart';
import 'package:oracly_new/core/storage/in_memory_secure_storage.dart';
import 'package:oracly_new/features/premium/models/premium_purchase_result.dart';
import 'package:oracly_new/features/premium/models/premium_verify_result.dart';
import 'package:oracly_new/features/premium/providers/premium_purchase_port_provider.dart';

import 'support/server_first_ack_fakes.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => SharedPreferences.setMockInitialValues({}));

  test('active verify acknowledges Android; a failed verify does not', () async {
    final iap = AckIap();
    final repo = MockPremiumRepository(
      LocalStorage(await SharedPreferences.getInstance()),
      secureStorage: InMemorySecureStorage(),
    );
    final verifier = ScriptedAckVerifier([
      PremiumVerifyResult.error('offline'),
      PremiumVerifyResult.active('subscription_active'),
    ]);
    final service = PremiumService(
      repo,
      MockUserRepository(LocalStorage(await SharedPreferences.getInstance())),
      createStorePremiumPurchase(() => repo, client: iap),
      verifier,
    )..forceReleaseMode = true;
    await service.preparePurchase();

    final first = service.purchase(PremiumPlanKind.monthly);
    iap.emit(androidMonthlyPurchase());
    final pending = await first;
    expect(pending.outcome, PremiumPurchaseOutcome.pending);
    expect(iap.completes, 0);
    expect(await repo.isPremiumActive(), isFalse);
    expect((await repo.readPurchaseCredentials())?.purchaseToken, 'tok');

    final second = service.purchase(PremiumPlanKind.monthly);
    iap.emit(androidMonthlyPurchase());
    final granted = await second;
    expect(granted.granted, isTrue);
    expect(iap.completes, 1);
    expect(await repo.isPremiumActive(), isTrue);
  });

  test('pending Play state neither grants nor acknowledges', () async {
    final iap = AckIap();
    final repo = MockPremiumRepository(
      LocalStorage(await SharedPreferences.getInstance()),
      secureStorage: InMemorySecureStorage(),
    );
    final service = PremiumService(
      repo,
      MockUserRepository(LocalStorage(await SharedPreferences.getInstance())),
      createStorePremiumPurchase(() => repo, client: iap),
      ScriptedAckVerifier([PremiumVerifyResult.pending('subscription_pending')]),
    )..forceReleaseMode = true;
    await service.preparePurchase();
    final future = service.purchase(PremiumPlanKind.monthly);
    iap.emit(androidMonthlyPurchase());
    expect((await future).outcome, PremiumPurchaseOutcome.pending);
    expect(iap.completes, 0);
    expect(await repo.isPremiumActive(), isFalse);
  });

  test('iOS still finishes StoreKit before the server reply', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    addTearDown(() => debugDefaultTargetPlatformOverride = null);
    final iap = AckIap();
    final repo = MockPremiumRepository(
      LocalStorage(await SharedPreferences.getInstance()),
      secureStorage: InMemorySecureStorage(),
    );
    final service = PremiumService(
      repo,
      MockUserRepository(LocalStorage(await SharedPreferences.getInstance())),
      createStorePremiumPurchase(() => repo, client: iap),
      ScriptedAckVerifier([PremiumVerifyResult.error('offline')]),
    )..forceReleaseMode = true;
    await service.preparePurchase();
    final future = service.purchase(PremiumPlanKind.monthly);
    iap.emit(androidMonthlyPurchase());
    expect((await future).outcome, PremiumPurchaseOutcome.pending);
    expect(iap.completes, 1);
    expect(await repo.isPremiumActive(), isFalse);
  });
}
