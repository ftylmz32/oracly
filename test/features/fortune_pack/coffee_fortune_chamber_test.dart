import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/design_system/oracly_app_bar_title.dart';
import 'package:oracly_new/features/fortune_pack/entry/coffee_fortune_chamber.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_provider.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer_copy.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_sample_copy.dart';

void main() {
  testWidgets('coffee opens Luna, then packs with purchase closed', (tester) async {
    await tester.binding.setSurfaceSize(const Size(400, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          fortunePackEntryBindingProvider.overrideWithValue(const ClosedFortunePackEntryBinding()),
          dailyRitualAllowanceProvider.overrideWith(
            (ref) async => const DailyRitualAllowance.unconfirmed(),
          ),
        ],
        child: const MaterialApp(home: CoffeeFortuneChamber()),
      ),
    );
    await tester.pump();

    expect(
      find.text(oraclyEngravedUpper(FortunePackOfferCopy.sampleTitle)),
      findsOneWidget,
    );
    expect(find.text('LUNA\'DAN SANA BİR NOT'), findsOneWidget);
    expect(find.text(FortunePackLunaWords.first), findsOneWidget);

    await tester.tap(find.text('Fal haklarına geç'));
    await tester.pumpAndSettle();

    expect(find.text('FAL HAKLARI'), findsOneWidget);
    expect(find.text(FortunePackOfferCopy.buyClosed), findsNWidgets(3));
    expect(find.textContaining('Önizleme'), findsNothing);
    expect(find.text('Fotoğrafa geç'), findsOneWidget);

    await tester.tap(find.text(FortunePackOfferCopy.sampleLink));
    await tester.pumpAndSettle();

    expect(find.text('Gözlem'), findsOneWidget);
    expect(find.text(FortunePackSampleCopy.sections[3].title), findsOneWidget);
    expect(find.text(FortunePackLunaWords.first), findsNothing);
  });

  test('the existing photo chamber stays reachable', () {
    expect(coffeePhotoChamberReachable(), isTrue);
  });
}

abstract final class FortunePackLunaWords {
  static const first =
      'Merhaba, ben Luna. Sana ORACLY\'de bir kahve falının nasıl hazırlandığını anlatmak istiyorum.';
}
