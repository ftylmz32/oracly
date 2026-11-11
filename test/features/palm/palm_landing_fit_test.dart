/// El Falı landing — fits every phone width/height and large text without
/// overflow; tall screens keep the hero filling the free space.
///
/// Evidence capture (optional, writes PNGs outside the repo):
///   PALM_FIT_CAPTURE_DIR=D:\some\dir flutter test test/features/palm/palm_landing_fit_test.dart
library;

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/app/providers/app_providers.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/theme/app_theme.dart';
import 'package:oracly_new/features/palm/copy/palm_copy.dart';
import 'package:oracly_new/features/palm/presentation/palm_hero.dart';
import 'package:oracly_new/features/palm/presentation/palm_reference_screen.dart';
import 'package:oracly_new/features/palm/presentation/palm_tokens.dart';
import 'package:oracly_new/features/palm/providers/palm_providers.dart';
import 'package:oracly_new/features/palm/services/unavailable_palm_analysis.dart';
import 'package:oracly_new/shared/widgets/oracly_gold_button.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _font = 'PalmFitRoboto';
final _captureDir = Platform.environment['PALM_FIT_CAPTURE_DIR'];
final _boundary = GlobalKey();

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUpAll(() async {
    final loader = FontLoader(_font)
      ..addFont(Future.value(ByteData.view(
          File('test/fonts/Roboto-Regular.ttf').readAsBytesSync().buffer)))
      ..addFont(Future.value(ByteData.view(
          File('test/fonts/Roboto-Medium.ttf').readAsBytesSync().buffer)));
    await loader.load();
  });

  const sizes = <Size>[
    Size(320, 568),
    Size(360, 640),
    Size(360, 800),
    Size(375, 667),
    Size(390, 844),
    Size(430, 932),
  ];
  const scales = <double>[1.0, 1.3, 2.0];

  for (final size in sizes) {
    for (final scale in scales) {
      final name = '${size.width.toInt()}x${size.height.toInt()}@$scale';
      testWidgets('palm landing fits $name', (tester) async {
        await tester.binding.setSurfaceSize(size);
        addTearDown(() => tester.binding.setSurfaceSize(null));
        SharedPreferences.setMockInitialValues({});
        await tester.pumpWidget(_app(await LocalStorage.open(), scale));
        await tester.pump();

        expect(tester.takeException(), isNull);
        final hero = tester.getSize(find.byType(PalmHero));
        expect(hero.height, greaterThanOrEqualTo(PalmTokens.heroMinHeight));

        final cta =
            find.widgetWithText(OraclyGoldButton, PalmCopy.landingCameraLabel);
        await tester.ensureVisible(cta);
        await tester.pump();
        expect(tester.getRect(cta).bottom, lessThanOrEqualTo(size.height));
        expect(tester.getSize(cta).height, greaterThanOrEqualTo(44));
        expect(find.text(PalmCopy.galleryLabel), findsOneWidget);
        expect(tester.takeException(), isNull);
        await _capture(tester, 'landing_$name');
      });
    }
  }

  testWidgets('tall screens keep the full landing on one page, hero fills', (
    tester,
  ) async {
    const size = Size(390, 844);
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    SharedPreferences.setMockInitialValues({});
    await tester.pumpWidget(_app(await LocalStorage.open(), 1.0));
    await tester.pump();

    final cta =
        find.widgetWithText(OraclyGoldButton, PalmCopy.landingCameraLabel);
    // Fully visible without any scroll, and the hero is taller than its floor.
    expect(tester.getRect(cta).bottom, lessThanOrEqualTo(size.height));
    expect(
      tester.getSize(find.byType(PalmHero)).height,
      greaterThan(PalmTokens.heroMinHeight),
    );
    final scrollable = tester.state<ScrollableState>(
      find.byType(Scrollable).first,
    );
    expect(scrollable.position.maxScrollExtent, 0);
  });
}

Future<void> _capture(WidgetTester tester, String name) async {
  final dir = _captureDir;
  if (dir == null || dir.isEmpty) return;
  await tester.runAsync(() async {
    final ro = _boundary.currentContext!.findRenderObject()!
        as RenderRepaintBoundary;
    final image = await ro.toImage(pixelRatio: 1);
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    Directory(dir).createSync(recursive: true);
    File('$dir${Platform.pathSeparator}$name.png')
        .writeAsBytesSync(bytes!.buffer.asUint8List());
  });
}

Widget _app(LocalStorage storage, double scale) {
  final base = AppTheme.darkTheme;
  return RepaintBoundary(
    key: _boundary,
    child: ProviderScope(
      overrides: [
        localStorageProvider.overrideWithValue(storage),
        palmAnalysisProvider.overrideWithValue(const UnavailablePalmAnalysis()),
      ],
      child: MaterialApp(
        debugShowCheckedModeBanner: false,
        theme: base.copyWith(
          textTheme: base.textTheme.apply(fontFamily: _font),
        ),
        builder: (context, child) => MediaQuery(
          data: MediaQuery.of(context).copyWith(
            textScaler: TextScaler.linear(scale),
          ),
          child: child!,
        ),
        home: const PalmReferenceScreen(),
      ),
    ),
  );
}
