import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_balance.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_pack_offer.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_gold_button.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer_screen.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer_variant.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_sample_link.dart';

const _ids = ['app.oracly.fortune.single', 'app.oracly.fortune.three', 'app.oracly.fortune.ten'];
const _energyIds = ['app.oracly.energy.small', 'app.oracly.energy.medium', 'app.oracly.energy.large'];

Future<void> _pump(WidgetTester tester, Widget screen) async {
  await tester.binding.setSurfaceSize(const Size(411, 1500));
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(MaterialApp(home: screen));
  await tester.pump();
}

void main() {
  tearDown(() => OraclyL10n.bind('tr'));

  test('live catalog is unchanged: same ids, units and fortune-right names', () {
    final live = FortunePackOfferCatalog.unavailable();
    expect(live.map((o) => o.productId), _ids);
    expect(live.map((o) => o.units), [1, 3, 10]);
    expect(live.map((o) => o.title), ['Tek fal', '3 fal', '10 fal']);
    expect(live.every((o) => o.text == null), isTrue);
  });

  test('energy packs use their own products with the approved amounts', () {
    expect(EnergyRules.packs, {_energyIds[0]: 20, _energyIds[1]: 60, _energyIds[2]: 200});
    expect(EnergyRules.packs.keys.toSet().intersection(_ids.toSet()), isEmpty);
    final offers = EnergyPackOffer.variant().offers;
    expect(offers.map((o) => o.productId), _energyIds);
    expect(offers.map((o) => o.title), ['Küçük Enerji Paketi', 'Orta Enerji Paketi', 'Büyük Enerji Paketi']);
    expect(offers.map((o) => o.text!.badge), ['20 enerji', '60 enerji', '200 enerji']);
    expect(offers.map((o) => o.detail), ['1 kahve falına yeter.', '3 kahve falına yeter.', '10 kahve falına yeter.']);
    expect(offers.every((o) => !o.canPurchase && o.priceLine.isEmpty), isTrue);
  });

  testWidgets('energy view shows the store price but keeps every buy button closed', (tester) async {
    final bought = <String>[];
    final queried = <Set<String>>[];
    final listing = await EnergyPackOffer.loadStore((ids) async {
      queried.add(ids);
      return ProductDetailsResponse(productDetails: [
        for (final (i, id) in [..._energyIds, ..._ids].indexed)
          ProductDetails(id: id, title: id, description: '', price: '₺${i + 1}9,99', rawPrice: 19.99, currencyCode: 'TRY'),
      ], notFoundIDs: []);
    });
    expect(queried, [_energyIds.toSet()]);
    await _pump(tester, FortunePackOfferScreen(
      flagEnabled: true,
      variant: EnergyPackOffer.variant(listing: listing),
      onPurchase: (o) => bought.add(o.productId),
    ));
    for (final price in ['₺19,99', '₺29,99', '₺39,99']) {
      expect(find.text(price), findsOneWidget);
    }
    expect(find.text('Fiyat mağazadan bekleniyor'), findsNothing);
    expect(find.text('Satın al'), findsNothing);
    expect(find.text('Satın alma kapalı'), findsNWidgets(3));
    for (final button in tester.widgetList<FortunePackGoldButton>(find.byType(FortunePackGoldButton))) {
      expect(button.onTap, isNull);
    }
    await tester.tap(find.byType(FortunePackGoldButton).first);
    expect(bought, isEmpty);
  });

  testWidgets('live screen keeps its names and still purchases with a store price', (tester) async {
    final bought = <String>[];
    await _pump(tester, FortunePackOfferScreen(
      flagEnabled: true,
      offers: [for (final o in FortunePackOfferCatalog.unavailable())
        FortunePackOffer(productId: o.productId, units: o.units, title: o.title, detail: o.detail,
            emphasis: o.emphasis, storePrice: '₺1')],
      onPurchase: (o) => bought.add(o.productId),
    ));
    expect(find.text('Tek fal'), findsOneWidget);
    expect(find.text('3 hak'), findsOneWidget);
    expect(find.textContaining('Enerji'), findsNothing);
    expect(find.byType(FortunePackSampleLink), findsOneWidget);
    await tester.tap(find.widgetWithText(FortunePackGoldButton, 'Satın al').first);
    expect(bought, [_ids.first]);
  });

  testWidgets('energy view: three energy packs, no price, purchase closed, no sample', (tester) async {
    final bought = <String>[];
    await _pump(tester, FortunePackOfferScreen(
      flagEnabled: true,
      variant: EnergyPackOffer.variant(),
      onPurchase: (o) => bought.add(o.productId),
    ));
    for (final name in ['Küçük Enerji Paketi', 'Orta Enerji Paketi', 'Büyük Enerji Paketi']) {
      expect(find.text(name), findsOneWidget);
    }
    expect(find.text('ENERJİ PAKETLERİ'), findsOneWidget);
    expect(find.text('Fiyat mağazadan bekleniyor'), findsNWidgets(3));
    expect(find.text('Satın alma kapalı'), findsNWidgets(3));
    expect(find.text('Satın al'), findsNothing);
    expect(find.textContaining(RegExp(r'₺|\bTL\b|\$|€')), findsNothing);
    expect(find.textContaining(RegExp(r'\d+ hak')), findsNothing);
    expect(find.byType(FortunePackSampleLink), findsNothing);
    expect(find.textContaining('fal hakları silinmez'), findsOneWidget);
    for (final button in tester.widgetList<FortunePackGoldButton>(find.byType(FortunePackGoldButton))) {
      expect(button.onTap, isNull);
    }
    expect(bought, isEmpty);
  });

  test('a store error leaves the energy prices waiting', () async {
    final listing = await EnergyPackOffer.loadStore((ids) async => ProductDetailsResponse(
          productDetails: [ProductDetails(id: _energyIds.first, title: '', description: '', price: '₺1', rawPrice: 1, currencyCode: 'TRY')],
          notFoundIDs: [],
          error: IAPError(source: 'test', code: 'x', message: 'x'),
        ));
    expect(EnergyPackOffer.variant(listing: listing).offers.every((o) => o.priceLine.isEmpty), isTrue);
  });

  testWidgets('a variant never purchases, even if a store price is attached', (tester) async {
    final bought = <String>[];
    final base = EnergyPackOffer.variant();
    final priced = FortunePackOffer(productId: _ids.first, units: 1, title: 'x', detail: 'y',
        emphasis: FortunePackEmphasis.quiet, storePrice: '₺1');
    await _pump(tester, FortunePackOfferScreen(
      flagEnabled: true,
      variant: FortunePackOfferVariant(
          title: base.title, intro: base.intro, closed: base.closed, trust: base.trust, offers: [priced]),
      onPurchase: (o) => bought.add(o.productId),
    ));
    await tester.tap(find.byType(FortunePackGoldButton));
    expect(bought, isEmpty);
  });

  for (final (code, small, title) in [
    ('en', 'Small Energy Pack', 'ENERGY PACKS'),
    ('ru', 'Малый пакет энергии', 'ПАКЕТЫ ЭНЕРГИИ'),
  ]) {
    testWidgets('$code energy view has no Turkish leak', (tester) async {
      OraclyL10n.bind(code);
      await _pump(tester, FortunePackOfferScreen(flagEnabled: true, variant: EnergyPackOffer.variant()));
      expect(find.text(small), findsOneWidget);
      expect(find.text(title), findsOneWidget);
      expect(find.textContaining(RegExp(r'Paketi|hak\b|Satın|Fiyat|[Ee]nerji|kahve')), findsNothing);
    });
  }

  testWidgets('prepared entry opens the energy view of the pack screen', (tester) async {
    await _pump(tester, Builder(
      builder: (context) => TextButton(onPressed: () => EnergyPackOffer.open(context), child: const Text('go')),
    ));
    await tester.tap(find.text('go'));
    await tester.pumpAndSettle();
    final screen = tester.widget<FortunePackOfferScreen>(find.byType(FortunePackOfferScreen));
    expect(screen.variant, isNotNull);
    expect(find.text('Küçük Enerji Paketi'), findsOneWidget);
  });
}
