/// P1 — completed tarot readings charge exactly once, including fallback.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/gems/economy/gem_economy.dart';
import 'package:oracly_new/features/gems/services/gem_starter_grant.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_service.dart';
import 'package:oracly_new/features/tarot/domain/models/reading_session.dart';
import 'package:oracly_new/features/tarot/domain/models/tarot_spread.dart';
import 'package:oracly_new/features/tarot/economy/tarot_economy.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_charge.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_completion.dart';
import 'package:oracly_new/features/tarot/presentation/widgets/card_reveal/card_reveal_spread.dart';
import 'package:shared_preferences/shared_preferences.dart';
import 'support/fake_gem_authority.dart';

/// 2026-11-10 contract: Deep Tarot (multi-card) is an active-Premium
/// privilege and is never priced in Gems. Each former "charge" guard is kept
/// as its new-contract equivalent: Premium members get the reading with no
/// Gem movement; non-members are refused before any provider call, whatever
/// their Gem balance; failures never fake a reading.
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late LocalStorage storage;
  late GemWalletService wallet;
  late TarotReadingCharge charge;
  late TarotReadingCompletion completion;
  late FakeGemAuthority authority;

  TarotReadingCompletion nonMember() => TarotReadingCompletion(
        charge: TarotReadingCharge(wallet, storage, premiumActive: () => false),
      );

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    storage = LocalStorage(await SharedPreferences.getInstance());
    authority = FakeGemAuthority();
    wallet = authority.wallet(storage);
    charge = TarotReadingCharge(wallet, storage, premiumActive: () => true);
    completion = TarotReadingCompletion(charge: charge);
  });

  test('precondition: Deep Tarot needs Premium and has no Gem price', () {
    expect(TarotEconomy.requiresPremium(TarotSpreadType.threeCard), isTrue);
    expect(TarotEconomy.costFor(TarotSpreadType.threeCard), isNull);
    expect(GemEconomy.surfaced, isFalse);
  });

  test('normal Premium reading is delivered and spends no gems', () async {
    authority.balance = 50;
    await wallet.refresh();
    final content = await completion.complete(_session('normal'));
    expect(content, isNotNull);
    expect(content!.generalMeaning.trim(), isNotEmpty);
    expect(wallet.balance, 50);
    expect(charge.alreadyCharged('normal'), isFalse);
  });

  test('provider failure does not spend gems', () async {
    authority.balance = 50;
    await wallet.refresh();
    final content = await completion.complete(
      _session('fallback'),
      load: () async => throw Exception('interpretation engine failed'),
    );
    expect(content, isNull);
    expect(wallet.balance, 50);
    expect(charge.alreadyCharged('fallback'), isFalse);
  });

  test('retry after failure succeeds with no gem movement', () async {
    authority.balance = 50;
    await wallet.refresh();
    expect(
      await completion.complete(
        _session('retry'),
        load: () async => throw Exception('first fail'),
      ),
      isNull,
    );
    expect(wallet.balance, 50);
    expect(await completion.complete(_session('retry')), isNotNull);
    expect(wallet.balance, 50);
  });

  test('a non-member is never presented a completed Deep Tarot reading',
      () async {
    final content = await nonMember().complete(_session('unpaid'));
    expect(content, isNull);
    expect(wallet.balance, 0);
    expect(charge.alreadyCharged('unpaid'), isFalse);
  });

  test('duplicate retry never spends; a failing retry is not faked', () async {
    authority.balance = 50;
    await wallet.refresh();
    final first = await completion.complete(_session('dup'));
    final retry = await completion.complete(
      _session('dup'),
      load: () async => throw Exception('retry after fallback'),
    );
    expect(first, isNotNull);
    expect(retry, isNull, reason: 'no emergency fallback without a charge');
    expect(wallet.balance, 50);
  });

  test('gems never buy Deep Tarot and the balance never moves', () async {
    authority.balance = 500;
    await wallet.refresh();
    expect(await nonMember().complete(_session('short')), isNull);
    expect(wallet.balance, 500);
    expect(wallet.balance, greaterThanOrEqualTo(0));
    expect(charge.alreadyCharged('short'), isFalse);
  });

  test('starter grant is retired; single-card tarot stays free', () async {
    final starter = GemStarterGrant(wallet, storage);
    expect(await starter.ensureOnce(), isFalse);
    expect(wallet.balance, 0);
    final single = await nonMember().complete(
      _session('first', spread: TarotSpreadType.single),
    );
    expect(single, isNotNull, reason: 'single card needs neither gems nor Premium');
    expect(wallet.balance, 0);
    expect(await starter.ensureOnce(), isFalse);
    expect(wallet.balance, 0);
  });

  test('cancel or back before commit does not charge', () async {
    authority.balance = 50;
    await wallet.refresh();
    final content = await completion.complete(
      _session('cancel'),
      shouldCommit: () => false,
    );
    expect(content, isNull);
    expect(wallet.balance, 50);
    expect(charge.alreadyCharged('cancel'), isFalse);
  });
}

ReadingSession _session(
  String id, {
  TarotSpreadType spread = TarotSpreadType.threeCard,
}) {
  final reveal = CardRevealSpread.forIndex(0);
  return ReadingSession(
    id: id,
    deckId: 'classic',
    spread: spread,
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
