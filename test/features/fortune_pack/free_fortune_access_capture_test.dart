import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/constants/app_assets.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_copy.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_view.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_progress.dart';

const _font = 'LobbyReviewRoboto';

void main() {
  final review = Platform.environment['ORACLY_LOBBY_REVIEW'] == '1';
  setUpAll(() async {
    if (!review) return;
    final loader = FontLoader(_font)
      ..addFont(Future.value(ByteData.view(
        File('test/fonts/Roboto-Regular.ttf').readAsBytesSync().buffer,
      )))
      ..addFont(Future.value(ByteData.view(
        File('test/fonts/Roboto-Medium.ttf').readAsBytesSync().buffer,
      )));
    await loader.load();
    final icons = FontLoader('MaterialIcons')
      ..addFont(Future.value(ByteData.view(
        File(r'C:\src\flutter_3.44.8\bin\cache\artifacts\material_fonts\MaterialIcons-Regular.otf')
            .readAsBytesSync()
            .buffer,
      )));
    await icons.load();
  });

  for (final completed in [0, 2, 6]) {
    testWidgets('lobby $completed of 6', (tester) async {
      await tester.binding.setSurfaceSize(const Size(411, 901));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final progress = FreeFortuneProgress.resolve(
        releaseMode: false,
        previewCompleted: completed,
        premium: false,
        paidReading: false,
      );
      await tester.pumpWidget(
        MaterialApp(
          theme: ThemeData(fontFamily: _font, brightness: Brightness.dark),
          home: RepaintBoundary(
            key: const ValueKey('lobby-frame'),
            child: FreeFortuneAccessView(
              progress: progress,
              lines: const [
                FreeFortuneAccessCopy.allowance,
                FreeFortuneAccessCopy.adSupport,
              ],
              note: FreeFortuneAccessCopy.statusFor(progress),
              onWatch: completed < FreeFortuneProgress.total ? () {} : null,
            ),
          ),
        ),
      );
      await tester.pump();
      final context = tester.element(find.byType(FreeFortuneAccessView));
      await tester.runAsync(() async {
        for (final asset in [
          AppAssets.freeFortuneSky,
          AppAssets.freeFortuneCup,
          AppAssets.freeFortuneHand,
          AppAssets.freeFortuneRidge,
          AppAssets.freeFortuneGlass,
          AppAssets.freeFortuneCtaFrame,
          AppAssets.brandLogo,
        ]) {
          await precacheImage(AssetImage(asset), context);
        }
      });
      await tester.pump();
      await expectLater(
        find.byKey(const ValueKey('lobby-frame')),
        matchesGoldenFile('review/lobby_$completed.png'),
      );
    }, skip: !review);
  }
}
