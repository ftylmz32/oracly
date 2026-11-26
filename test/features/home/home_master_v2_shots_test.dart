/// Full Home captures. Fonts are the Flutter SDK Roboto and Material Icons.
library;

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/intent_engine/copy/intent_copy.dart';
import 'package:oracly_new/features/intent_engine/models/user_intent.dart';
import 'package:oracly_new/shared/navigation/oracly_navigation.dart';

import 'home_master_shot_support.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const phones = <Size>[
    Size(320, 568),
    Size(375, 667),
    Size(390, 844),
    Size(414, 896),
    Size(430, 932),
  ];

  setUpAll(() async {
    TestWidgetsFlutterBinding.ensureInitialized();
    await loadProofFonts();
  });

  setUp(() => OraclyL10n.bind('tr'));

  testWidgets('proof font distinguishes Turkish letters', (tester) async {
    const style = TextStyle(fontFamily: 'Roboto', fontSize: 16);
    await tester.pumpWidget(
      const MaterialApp(
        home: Column(children: [Text('WWW', style: style), Text('iii', style: style)]),
      ),
    );
    final wide = tester.renderObject<RenderBox>(find.text('WWW')).size.width;
    final narrow = tester.renderObject<RenderBox>(find.text('iii')).size.width;
    expect(wide, greaterThan(narrow + 4));
  });

  for (final size in phones) {
    final label = '${size.width.toInt()}x${size.height.toInt()}';
    testWidgets('captures the live home at $label', (tester) async {
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await pumpProofHome(tester, size);
      expect(tester.takeException(), isNull);
      expect(find.byType(OraclyAppShell), findsOneWidget);
      await captureProof(tester, size, label);
      if (size.height < 800) {
        final scroll = find.byKey(const ValueKey('home-master-scroll'));
        final vertical = find.descendant(
          of: scroll,
          matching: find.byWidgetPredicate(
            (widget) =>
                widget is Scrollable &&
                widget.axisDirection == AxisDirection.down,
          ),
        );
        final position = tester.state<ScrollableState>(vertical).position;
        position.jumpTo(position.maxScrollExtent);
        await tester.pump();
        await captureProof(tester, size, '$label-scrolled');
      }
    });
  }

  testWidgets('captures a selected intention', (tester) async {
    const size = Size(414, 896);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await pumpProofHome(tester, size);
    await tester.tap(find.text(IntentCopy.choose));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.tap(find.text(IntentCopy.label(UserIntent.peace)));
    await tester.pump();
    expect(find.textContaining('Kahve'), findsWidgets);
    await tester.pump(const Duration(milliseconds: 200));
    expect(tester.takeException(), isNull);
    await captureProof(tester, size, 'intent-selected');
  });

  testWidgets('captures the english home', (tester) async {
    const size = Size(390, 844);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await pumpProofHome(tester, size, language: 'en');
    expect(find.text(IntentCopy.title), findsOneWidget);
    await captureProof(tester, size, 'home-en');
  });
}
