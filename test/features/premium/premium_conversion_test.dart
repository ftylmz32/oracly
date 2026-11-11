/// Premium conversion — unlock copy, honest purchase, gem confirm, free value.
library;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/copy/premium_copy.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/gems/copy/gems_copy.dart';
import 'package:oracly_new/features/gems/economy/gem_economy.dart';
import 'package:oracly_new/features/premium/models/premium_models.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_entry_action.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_reference_screen.dart';
import 'package:oracly_new/features/premium/services/premium_dev_override.dart';
import 'package:oracly_new/features/premium/services/unavailable_premium_purchase.dart';
import 'package:oracly_new/features/tarot/economy/tarot_economy.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_charge.dart';
import 'package:oracly_new/shared/widgets/oracly_gold_button.dart';
import 'package:shared_preferences/shared_preferences.dart';
import '../../support/fake_gem_authority.dart';

import '../../test_helpers/provider_scope_harness.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('unlock list is complete and never a hard gate line', () {
    expect(PremiumCopy.unlocks, hasLength(3));
    expect(PremiumCopy.unlocks, contains(PremiumCopy.benefitSoulmateTitle));
    expect(PremiumCopy.unlocks, contains(PremiumCopy.benefitOrTitle));
    expect(PremiumCopy.unlocks, contains(PremiumCopy.benefitJourneyTitle));
    expect(PremiumCopy.whatTitle, 'ÜCRETSİZ KALAN');
    expect(PremiumCopy.whyTitle, 'PREMIUM EKLER');
    expect(PremiumCopy.heroTitle, 'SANA ÖZEL DAHA FAZLASI');
    expect(PremiumCopy.heroSubtitle, contains('Ruh Eşi'));
    expect(PremiumCopy.benefitJourneyBody, contains('ana sayfa'));
    expect(PremiumCopy.benefitJourneyBody, contains('gözlem sayısı'));
    expect(PremiumCopy.benefitJourneyBody, contains('ücretsiz'));
    expect(PremiumCopy.benefitOrBody, contains('bir kez'));
    expect(PremiumCopy.benefitOrBody.toLowerCase(), contains('ses'));
    expect(PremiumCopy.heroLead.toLowerCase(), contains('açık kalır'));
    expect(PremiumCopy.gateTitle.toLowerCase(), isNot(contains('gerekli')));
    expect(PremiumCopy.ctaUnavailable, 'Mağaza satın alması henüz açılmadı.');
    expect(
      premiumEntryActionLabel(
        checking: true,
        canBuy: false,
        alreadyHere: false,
      ),
      isNull,
    );
    expect(
      premiumEntryActionLabel(
        checking: false,
        canBuy: false,
        alreadyHere: true,
      ),
      isNull,
    );
    expect(
      premiumEntryActionLabel(
        checking: false,
        canBuy: false,
        alreadyHere: false,
      ),
      PremiumCopy.ctaInspect,
    );
    expect(
      premiumEntryActionLabel(
        checking: false,
        canBuy: true,
        alreadyHere: true,
      ),
      PremiumCopy.seePlans,
    );
    expect(PremiumCatalogue.showcaseBenefits, hasLength(3));
    expect(
      PremiumCatalogue.showcaseBenefits.every((b) => b.requiresPremium),
      isTrue,
    );
  });

  test('free capabilities stay ungated and nothing is priced in gems', () {
    expect(
      PremiumCatalogue.includedCapabilities.every((b) => !b.requiresPremium),
      isTrue,
    );
    // Legacy label formatting still works for existing balances…
    expect(GemsCopy.costLabel(GemEconomy.tarotReading), '20 Mücevher');
    // …but no reading carries a Gem price any more (2026-11-10).
    expect(TarotEconomy.readingCost, 0);
    expect(GemEconomy.surfaced, isFalse);
  });

  test('repeated tarot commits never deduct anything', () async {
    SharedPreferences.setMockInitialValues({});
    final storage = LocalStorage(await SharedPreferences.getInstance());
    final authority = FakeGemAuthority();
    final wallet = authority.wallet(storage);
    final charge = TarotReadingCharge(wallet, storage);
    expect(await charge.commit('s1'), isTrue, reason: 'inert, unjournaled');
    expect(wallet.balance, 0);
    expect(charge.alreadyCharged('s1'), isFalse);

    authority.balance = 50;
    await wallet.refresh();
    expect(await charge.commit('s1'), isTrue);
    expect(wallet.balance, 50);
    expect(await charge.commit('s1'), isTrue);
    expect(wallet.balance, 50);
    expect(authority.balance, 50);
  });

  test('purchase port stays unconfigured; debug override is not entitlement', () {
    expect(const UnavailablePremiumPurchase().isConfigured, isFalse);
    expect(PremiumDevOverride.isActive, isFalse);
  });

  testWidgets('membership screen shows unlocks, free value, no fake price',
      (tester) async {
    await tester.binding.setSurfaceSize(const Size(360, 2600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    SharedPreferences.setMockInitialValues({});
    final storage = await LocalStorage.open();
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: storage,
        child: const MaterialApp(home: PremiumReferenceScreen()),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 80));
    expect(find.text(PremiumCopy.heroTitle), findsOneWidget);
    expect(find.text(PremiumCopy.heroSubtitle), findsOneWidget);
    expect(find.text(PremiumCopy.benefitSoulmateTitle), findsWidgets);
    expect(find.text(PremiumCopy.benefitOrTitle), findsWidgets);
    expect(find.text(PremiumCopy.benefitJourneyTitle), findsWidgets);
    expect(find.text(PremiumCopy.seePlans), findsOneWidget);
    expect(find.text(PremiumCopy.heroLead), findsOneWidget);
    expect(find.text(PremiumCopy.benefitDiscoveryTitle), findsNothing);
    expect(find.text(PremiumCopy.ctaExplore), findsNothing);
    expect(find.byType(OraclyGoldButton), findsNothing);
    expect(find.text(PremiumCopy.ctaUnavailable), findsOneWidget);
    // Gem note is hidden: the Gem economy is no longer surfaced.
    expect(find.text(PremiumCopy.gemNote(20)), findsNothing);
    expect(find.textContaining('₺'), findsNothing);
    expect(find.textContaining('son şans'), findsNothing);
    expect(tester.takeException(), isNull);
  });
}
