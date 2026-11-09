import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/fortune_pack/entry/coffee_fortune_chamber.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer_copy.dart';

void main() {
  testWidgets('coffee opens Luna, then packs with purchase closed', (tester) async {
    await tester.binding.setSurfaceSize(const Size(400, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(const MaterialApp(home: CoffeeFortuneChamber()));
    await tester.pump();

    expect(find.text(FortunePackOfferCopy.sampleTitle.toUpperCase()), findsOneWidget);
    expect(find.text(FortunePackLunaWords.first), findsOneWidget);

    await tester.tap(find.text('Fal haklarına geç'));
    await tester.pumpAndSettle();

    expect(find.text('FAL HAKLARI'), findsOneWidget);
    expect(find.text(FortunePackOfferCopy.buyClosed), findsNWidgets(3));
    expect(find.textContaining('Önizleme'), findsNWidgets(3));
    expect(find.text('Fotoğrafa geç'), findsOneWidget);
  });

  test('a release build does not open the free photo door', () {
    expect(coffeePhotoPreviewContinue(debugPreview: false), isFalse);
    expect(coffeePhotoPreviewContinue(debugPreview: true), isTrue);
  });
}

abstract final class FortunePackLunaWords {
  static const first =
      'Merhaba, ben Luna. Sana ORACLY\'de bir kahve falının nasıl hazırlandığını anlatmak istiyorum.';
}
