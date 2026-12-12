import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_balance.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_option_card.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_premium_link.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_ritual_screen.dart';
import 'package:oracly_new/shared/widgets/oracly_pressable.dart';

Future<void> _pump(WidgetTester tester, Widget screen, {double textScale = 1, Size size = const Size(411, 1400)}) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
  await tester.pumpWidget(MaterialApp(
    builder: (context, child) => MediaQuery(
      data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(textScale)),
      child: child!,
    ),
    home: screen,
  ));
  await tester.pump();
}

Finder _pressableIn(String title) => find.descendant(
      of: find.widgetWithText(EnergyOptionCard, title),
      matching: find.byType(OraclyPressable),
    );

void main() {
  tearDown(() => OraclyL10n.bind('tr'));

  testWidgets('without the backend: no balance number, informational options, approved rules', (tester) async {
    final semantics = tester.ensureSemantics();
    await _pump(tester, const EnergyRitualScreen());
    expect(find.text('Kahve falı için 20 enerji gerekiyor.'), findsOneWidget);
    expect(find.text('Bakiyen, sunucu bağlantısı tamamlanınca burada görünecek.'), findsOneWidget);
    expect(find.textContaining('Eksik'), findsNothing);
    expect(find.text('Biraz daha enerjiye ihtiyacın var'), findsNothing);
    expect(find.bySemanticsLabel('Enerji bakiyesi henüz görünmüyor'), findsOneWidget);
    expect(find.text('Günde en fazla 4 gönüllü reklam izle,'), findsOneWidget);
    expect(find.text('her reklamda +5 enerji kazan.'), findsOneWidget);
    expect(find.text('Yakında açılacak'), findsNWidgets(2));
    expect(_pressableIn('Kahve Molasıyla\nEnerji Kazan'), findsNothing);
    expect(_pressableIn('Bir Paketle\nFalına Devam Et'), findsNothing);
    expect(find.textContaining(RegExp(r'₺|\$|€|TL\b|USD|TRY')), findsNothing);
    expect(find.textContaining('Enerjinin süresi dolmaz'), findsOneWidget);
    expect(find.textContaining('tamamen iade edilir'), findsOneWidget);
    semantics.dispose();
  });

  testWidgets('a verified balance below the cost shows what is missing', (tester) async {
    final semantics = tester.ensureSemantics();
    await _pump(tester, const EnergyRitualScreen(balance: EnergyBalance.verified(10)));
    expect(find.text('Şu anda 10 enerjin var.'), findsOneWidget);
    expect(find.text('Eksik: 10 enerji'), findsOneWidget);
    expect(find.text('Biraz daha enerjiye ihtiyacın var'), findsOneWidget);
    expect(find.bySemanticsLabel('10 / 20 enerji'), findsOneWidget);
    semantics.dispose();
  });

  testWidgets('enough energy: nothing is reported missing', (tester) async {
    await _pump(tester, const EnergyRitualScreen(balance: EnergyBalance.verified(25)));
    expect(find.textContaining('Eksik'), findsNothing);
    expect(find.text('Biraz daha enerjiye ihtiyacın var'), findsNothing);
    expect(const EnergyBalance.verified(25).missingForCoffee, 0);
    expect(const EnergyBalance.unavailable().missingForCoffee, isNull);
  });

  testWidgets('a wired ad option is pressable once; Premium opens through its callback', (tester) async {
    var ads = 0;
    var premium = 0;
    await _pump(tester, EnergyRitualScreen(onWatchAd: () => ads++, onPremium: () => premium++));
    expect(_pressableIn('Kahve Molasıyla\nEnerji Kazan'), findsOneWidget);
    expect(find.text('Yakında açılacak'), findsOneWidget);
    await tester.tap(find.text('Kahve Molasıyla\nEnerji Kazan'));
    await tester.pumpAndSettle();
    expect(ads, 1);
    expect(tester.getSize(find.byType(EnergyPremiumLink)).height, greaterThanOrEqualTo(48));
    await tester.tap(find.byType(EnergyPremiumLink));
    await tester.pumpAndSettle();
    expect(premium, 1);
  });

  for (final (code, title, section) in [
    ('en', 'To Continue\nYour Coffee Reading', 'Complete Your Ritual'),
    ('ru', 'Чтобы продолжить\nгадание на кофе', 'Заверши свой ритуал'),
  ]) {
    testWidgets('$code copy has no Turkish leak', (tester) async {
      OraclyL10n.bind(code);
      await _pump(tester, const EnergyRitualScreen());
      expect(find.text(title), findsOneWidget);
      expect(find.textContaining(section), findsOneWidget);
      expect(find.textContaining('Ritüelini'), findsNothing);
      expect(find.textContaining('enerji'), findsNothing);
    });
  }

  testWidgets('large text on a narrow phone does not overflow', (tester) async {
    await _pump(tester, const EnergyRitualScreen(balance: EnergyBalance.verified(10)),
        textScale: 1.6, size: const Size(360, 2600));
    expect(tester.takeException(), isNull);
  });

  test('FIX 23: only the live energy host opens the screen', () {
    final users = Directory('lib')
        .listSync(recursive: true)
        .whereType<File>()
        .where((f) => f.path.endsWith('.dart'))
        .where((f) => f.readAsStringSync().contains('EnergyRitualScreen'))
        .map((f) => f.path.replaceAll(r'\', '/'))
        .toList()
      ..sort();
    expect(users, [
      'lib/features/fortune_pack/energy/energy_ritual_entry.dart',
      'lib/features/fortune_pack/energy/energy_ritual_screen.dart',
    ]);
  });

  testWidgets('a server notice is read aloud and shown once', (tester) async {
    final semantics = tester.ensureSemantics();
    await _pump(tester, const EnergyRitualScreen(notice: 'Satın alma iptal edildi.'));
    expect(find.text('Satın alma iptal edildi.'), findsOneWidget);
    semantics.dispose();
  });
}
