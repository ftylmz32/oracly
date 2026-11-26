/// Screenshot runtime: Roboto + Material Icons, never the Ahem test font.
library;

import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/core/theme/app_theme.dart';
import 'package:oracly_new/shared/navigation/oracly_navigation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../test_helpers/provider_scope_harness.dart';

const proofFontRoot = r'C:\src\flutter\bin\cache\artifacts\material_fonts';

Future<void> loadProofFonts() async {
  Future<ByteData> file(String name) async {
    final bytes = await File('$proofFontRoot\\$name').readAsBytes();
    return ByteData.sublistView(Uint8List.fromList(bytes));
  }

  final text = FontLoader('Roboto')
    ..addFont(file('roboto-regular.ttf'))
    ..addFont(file('roboto-medium.ttf'))
    ..addFont(file('roboto-bold.ttf'));
  await text.load();
  final icons = FontLoader('MaterialIcons')
    ..addFont(file('materialicons-regular.otf'));
  await icons.load();
}

ThemeData proofTheme() {
  final base = AppTheme.dark;
  return base.copyWith(
    textTheme: base.textTheme.apply(
      fontFamily: 'Roboto',
      bodyColor: base.colorScheme.onSurface,
      displayColor: base.colorScheme.onSurface,
    ),
  );
}

Future<void> pumpProofHome(
  WidgetTester tester,
  Size size, {
  String language = 'tr',
}) async {
  OraclyL10n.bind(language);
  await tester.binding.setSurfaceSize(size);
  SharedPreferences.setMockInitialValues({'settings_language': language});
  final storage = await LocalStorage.open();
  final top = size.height >= 800 ? 47.0 : 20.0;
  final bottom = size.height >= 800 ? 34.0 : 0.0;
  await tester.pumpWidget(
    buildProviderScopeHarness(
      storage: storage,
      child: MediaQuery(
        data: MediaQueryData(
          size: size,
          padding: EdgeInsets.only(top: top, bottom: bottom),
          disableAnimations: true,
        ),
        child: MaterialApp(
          theme: proofTheme(),
          darkTheme: proofTheme(),
          themeMode: ThemeMode.dark,
          home: const OraclyAppShell(),
        ),
      ),
    ),
  );
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  await tester.runAsync(() async {
    for (final element in find.byType(Image).evaluate()) {
      await precacheImage((element.widget as Image).image, element);
    }
  });
  await tester.pump();
}

Future<void> captureProof(WidgetTester tester, Size size, String name) async {
  await tester.runAsync(() async {
    RenderRepaintBoundary? match;
    for (final object in tester.allRenderObjects) {
      if (object is! RenderRepaintBoundary) continue;
      if ((object.size.width - size.width).abs() > 1) continue;
      if ((object.size.height - size.height).abs() > 1) continue;
      match = object;
      break;
    }
    expect(match, isNotNull);
    final image = await match!.toImage(pixelRatio: 2);
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    final file = File('artifacts/home-master-v2/$name.png');
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes!.buffer.asUint8List());
  });
}
