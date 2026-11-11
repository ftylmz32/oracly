/// Honest tarot gem/premium contract — free one-card, paid deeper spreads.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/copy/premium_copy.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/modules/oracly_feature_id.dart';
import 'package:oracly_new/core/modules/oracly_feature_registry.dart';
import 'package:oracly_new/features/daily_ritual/services/daily_ritual_reflections.dart';
import 'package:oracly_new/features/gems/copy/gems_copy.dart';
import 'package:oracly_new/features/gems/economy/gem_economy.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_service.dart';
import 'package:oracly_new/features/premium/models/premium_models.dart';
import 'package:oracly_new/features/premium/services/premium_dev_override.dart';
import 'package:oracly_new/features/premium/services/unavailable_premium_purchase.dart';
import 'package:oracly_new/features/tarot/domain/models/reading_session.dart';
import 'package:oracly_new/features/tarot/domain/models/tarot_spread.dart';
import 'package:oracly_new/features/tarot/economy/tarot_economy.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_charge.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_completion.dart';
import 'package:oracly_new/features/tarot/first_session/tarot_first_reading.dart';
import 'package:oracly_new/features/tarot/presentation/widgets/card_reveal/card_reveal_spread.dart';
import 'package:oracly_new/features/tarot/presentation/widgets/tarot_entry/tarot_entry_spread_choice.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../../support/fake_gem_authority.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late LocalStorage storage;
  late GemWalletService wallet;
  late TarotReadingCharge charge;
  late TarotReadingCompletion completion;
  late TarotReadingCompletion nonMember;
  late FakeGemAuthority authority;

  // 2026-11-10: Deep Tarot (more than one card) is an active-Premium
  // privilege; nothing is priced in Gems. [completion] is a Premium member,
  // [nonMember] is not. The legacy Gem balance must never move.
  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    storage = LocalStorage(await SharedPreferences.getInstance());
    authority = FakeGemAuthority(balance: 50);
    wallet = authority.wallet(storage);
    await wallet.refresh();
    charge = TarotReadingCharge(wallet, storage, premiumActive: () => true);
    completion = TarotReadingCompletion(charge: charge);
    nonMember = TarotReadingCompletion(
      charge: TarotReadingCharge(wallet, storage, premiumActive: () => false),
    );
  });

  test('one-card, daily ritual, and first session stay free', () {
    expect(TarotEconomy.costFor(TarotSpreadType.single), isNull);
    expect(TarotEconomy.isFree(TarotFirstReading.spread), isTrue);
    expect(DailyRitualReflections.drawCta(), 'Kart çek');
    expect(OraclyFeatureRegistry.byId(OraclyFeatureId.tarot)?.requiresPremium, isFalse);
  });

  test('deeper spreads require Premium and have no Gem price', () {
    for (final spread in [
      TarotSpreadType.threeCard,
      TarotSpreadType.fiveCard,
      TarotSpreadType.sevenCard,
    ]) {
      expect(TarotEconomy.costFor(spread), isNull);
      expect(TarotEconomy.requiresPremium(spread), isTrue);
    }
    expect(TarotEconomy.requiresPremium(TarotSpreadType.single), isFalse);
    expect(
      TarotEntrySpreadChoice.offered().map((c) => c.type),
      containsAll([
        TarotSpreadType.single,
        TarotSpreadType.fiveCard,
        TarotSpreadType.sevenCard,
      ]),
    );
    expect(PremiumCatalogue.premiumExperiences, hasLength(3));
    expect(const UnavailablePremiumPurchase().isConfigured, isFalse);
    expect(PremiumCopy.ctaUnavailable, contains('henüz'));
    expect(PremiumDevOverride.isActive, isFalse);
    expect(GemsCopy.spendBody, contains('Tek kart ücretsizdir'));
    expect(PremiumCopy.accessRequired, isNotEmpty);
    expect(GemEconomy.surfaced, isFalse);
  });

  test('single-card success does not deduct', () async {
    expect(
      await completion.complete(_session('free', TarotSpreadType.single)),
      isNotNull,
    );
    expect(wallet.balance, 50);
    expect(wallet.history.where((t) => t.amount < 0), isEmpty);
  });

  test('Premium deep reading: delivered without any Gem debit; failure, cancel, and retry stay honest',
      () async {
    expect(
      await completion.complete(
        _session('fail'),
        load: () async => throw Exception('provider'),
      ),
      isNull,
    );
    expect(wallet.balance, 50);
    expect(
      await completion.complete(_session('cancel'), shouldCommit: () => false),
      isNull,
    );
    expect(wallet.balance, 50);
    expect(await completion.complete(_session('ok')), isNotNull);
    expect(wallet.balance, 50);
    expect(await completion.complete(_session('ok')), isNotNull);
    expect(wallet.balance, 50);
    expect(wallet.history.where((t) => t.amount < 0), isEmpty);
  });

  test('non-member: empty wallet still gets the free one-card reading; Deep Tarot is blocked', () async {
    authority.balance = 0;
    await wallet.refresh();
    expect(
      await nonMember.complete(_session('empty', TarotSpreadType.single)),
      isNotNull,
    );
    expect(wallet.balance, 0);
    expect(
      await nonMember.complete(_session('blocked')),
      isNull,
    );
    // A full legacy Gem balance does not open Deep Tarot either.
    authority.balance = 500;
    await wallet.refresh();
    expect(await nonMember.complete(_session('rich-non-member')), isNull);
    expect(wallet.balance, 500);
  });
}

ReadingSession _session(String id, [TarotSpreadType? spread]) {
  final reveal = CardRevealSpread.forIndex(0);
  return ReadingSession(
    id: id,
    deckId: 'classic',
    spread: spread ?? TarotSpreadType.threeCard,
    intention: const TarotIntention(text: 'Genel rehberlik'),
    shuffleSeed: 7,
    startedAt: DateTime(2026, 8, 9),
    drawnCards: [
      TarotDrawnCard(
        card: reveal.card,
        positionIndex: 0,
        isReversed: false,
        positionLabel: 'Şimdi',
      ),
    ],
  );
}
