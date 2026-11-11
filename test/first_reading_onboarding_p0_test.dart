/// P0 — first-session tarot entry (starter gems retired 2026-11-10).
library;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/copy/first_session_copy.dart';
import 'package:oracly_new/core/copy/onboarding_copy.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/data/repositories/mock_user_repository.dart';
import 'package:oracly_new/core/first_session/first_session_scope.dart';
import 'package:oracly_new/features/daily_rewards/services/daily_rewards_service.dart';
import 'package:oracly_new/features/gems/copy/gems_copy.dart';
import 'package:oracly_new/features/gems/economy/gem_economy.dart';
import 'package:oracly_new/features/gems/services/gem_starter_grant.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_service.dart';
import 'package:oracly_new/features/tarot/domain/models/tarot_spread.dart';
import 'package:oracly_new/features/tarot/economy/tarot_economy.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_charge.dart';
import 'package:oracly_new/features/tarot/first_session/tarot_first_reading.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'support/fake_gem_authority.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late LocalStorage storage;
  late GemWalletService wallet;
  late GemStarterGrant starter;
  late FakeGemAuthority authority;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    storage = LocalStorage(await SharedPreferences.getInstance());
    authority = FakeGemAuthority(serverDay: '2026-08-09');
    wallet = authority.wallet(storage);
    starter = GemStarterGrant(wallet, storage);
  });

  // 2026-11-10: the Gem economy is no longer surfaced, so new users get NO
  // starter Gems and no starter request is ever sent. The first reading is
  // the free one-card tarot, which needs neither Gems nor Premium.
  test('new user receives no starter grant, and the first reading is free',
      () async {
    expect(GemEconomy.surfaced, isFalse);
    expect(TarotEconomy.readingCost, 0);
    expect(TarotEconomy.costFor(TarotFirstReading.spread), isNull);
    expect(TarotEconomy.isFree(TarotFirstReading.spread), isTrue);
    expect(await starter.ensureOnce(), isFalse);
    expect(wallet.balance, 0);
    expect(await starter.ensureOnce(), isFalse);
    expect(wallet.balance, 0);
    expect(authority.balance, 0, reason: 'server never credited a starter');
  });

  test('restart does not grant starter gems either', () async {
    await starter.ensureOnce();
    final restarted = GemStarterGrant(
      authority.wallet(storage),
      storage,
    );
    expect(restarted.alreadyGranted, isFalse);
    expect(await restarted.ensureOnce(), isFalse);
    expect(authority.wallet(storage).balance, 0);
  });

  test('repeated onboarding tap never grants', () async {
    expect(await starter.ensureOnce(), isFalse);
    expect(await starter.ensureOnce(), isFalse);
    expect(await starter.ensureOnce(), isFalse);
    expect(wallet.balance, 0);
  });

  test('first tarot reading is free; Deep Tarot needs Premium, not Gems',
      () async {
    await starter.ensureOnce();
    final nonMember =
        TarotReadingCharge(wallet, storage, premiumActive: () => false);
    expect(
      nonMember.canAfford(TarotFirstReading.spread, sessionId: 'first'),
      isTrue,
    );
    expect(
      nonMember.canAfford(TarotSpreadType.threeCard, sessionId: 'second'),
      isFalse,
    );
    final member =
        TarotReadingCharge(wallet, storage, premiumActive: () => true);
    expect(
      member.canAfford(TarotSpreadType.threeCard, sessionId: 'second'),
      isTrue,
    );
    expect(wallet.balance, 0);
  });

  test('a zero wallet never goes negative', () async {
    await starter.ensureOnce();
    expect(wallet.balance, 0);
    expect(
      () => wallet.spend(amount: 20, reason: GemsCopy.reasonTarot),
      throwsA(isA<GemSpendException>()),
    );
    expect(wallet.balance, greaterThanOrEqualTo(0));
  });

  test('daily +25 still credits on its own, with no starter grant', () async {
    await starter.ensureOnce();
    final rewards = DailyRewardsService(
      MockUserRepository(storage),
      storage,
      wallet,
    );
    final before = await rewards.load(asOf: DateTime.utc(2026, 8, 9));
    expect(before.claimedToday, isFalse);
    expect(wallet.balance, 0);

    final claimed = await rewards.claim(asOf: DateTime.utc(2026, 8, 9));
    expect(claimed.claimedToday, isTrue);
    expect(wallet.balance, GemEconomy.dailyReward);
    expect(wallet.balance, 25);
  });

  test('onboarding copy explains first reading without pay or premium', () {
    expect(OnboardingCopy.pages, hasLength(1));
    expect(OnboardingCopy.title, 'ORACLY');
    expect(
      OnboardingCopy.startFirstReading.toLowerCase(),
      isNot(contains('kart')),
    );
    expect(
      OnboardingCopy.startFirstReading.toLowerCase(),
      isNot(contains('premium')),
    );
    expect(
      OnboardingCopy.pages.any((p) => p.title.contains('Premium')),
      isFalse,
    );
    expect(
      OnboardingCopy.tagline.toLowerCase(),
      isNot(contains('satın')),
    );
    expect(
      OnboardingCopy.tagline.toLowerCase(),
      isNot(contains('premium')),
    );
    expect(FirstSessionCopy.cardSelectionTitle, 'İlk kartın.');
  });

  test('first-session tarot entry is single card for both CTAs', () {
    expect(TarotFirstReading.spread, TarotSpreadType.single);
    expect(TarotFirstReading.spread.cardCount, 1);
  });

  testWidgets('first-session scope uses first spread, returning does not',
      (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: FirstSessionScope(
          isFirstSession: true,
          child: _SpreadProbe(),
        ),
      ),
    );
    await tester.pump();
    expect(find.text('first-spread'), findsOneWidget);

    await tester.pumpWidget(
      const MaterialApp(
        home: FirstSessionScope(
          isFirstSession: false,
          child: _SpreadProbe(),
        ),
      ),
    );
    await tester.pump();
    expect(find.text('returning-spread'), findsOneWidget);
  });
}

class _SpreadProbe extends StatelessWidget {
  const _SpreadProbe();

  @override
  Widget build(BuildContext context) {
    final first = FirstSessionScope.of(context);
    return Text(first ? 'first-spread' : 'returning-spread');
  }
}
