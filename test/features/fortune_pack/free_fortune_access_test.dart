import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ads/ads_request_policy.dart';
import 'package:oracly_new/features/fortune_pack/entry/coffee_fortune_chamber.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_provider.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_copy.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_screen.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_view.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_cta.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_progress.dart';

void main() {
  test('client progress never grants a reading', () {
    expect(FreeFortuneProgress.serverSixStepReady, isFalse);
    for (final completed in [0, 2, 6]) {
      final progress = FreeFortuneProgress.resolve(
        releaseMode: false,
        previewCompleted: completed,
        premium: false,
        paidReading: false,
      );
      expect(progress.completed, completed);
      expect(progress.readingOpen || progress.grantsCredit, isFalse);
      expect(progress.preview, isTrue);
    }
    final release = FreeFortuneProgress.resolve(
      releaseMode: true,
      previewCompleted: 6,
      premium: false,
      paidReading: false,
    );
    expect(release.completed, 0);
    expect(release.preview, isFalse);
    final paid = FreeFortuneProgress.resolve(
      releaseMode: false,
      premium: false,
      paidReading: true,
      serverReady: true,
      serverCompleted: 6,
    );
    expect(paid.readingOpen, isFalse);
    expect(paid.adsBlocked, FreeFortuneAdsBlock.paid);
    expect(adsObservationGrantsCredit(DebugAdObservation.rewardSeen), isFalse);
  });

  testWidgets('0/6, 2/6 and 6/6 stay rewarded steps', (tester) async {
    await _size(tester, const Size(411, 901));
    await tester.pumpWidget(_screen());
    await tester.pumpAndSettle();
    expect(find.textContaining('QA'), findsNothing);
    expect(find.text('Geçiş test reklamı'), findsNothing);
    expect(find.text(FreeFortuneAccessCopy.progressLabel(0)), findsOneWidget);
    expect(find.text('1. Ödüllü reklam'), findsOneWidget);
    expect(find.text('6. Ödüllü reklam'), findsOneWidget);
    expect(find.text(FreeFortuneAccessCopy.allowance), findsOneWidget);
    expect(find.text(FreeFortuneAccessCopy.awaitingServer), findsOneWidget);
    await _choose(tester, '2 / 6');
    await tester.scrollUntilVisible(
      find.text(FreeFortuneAccessCopy.progressLabel(2)),
      -300,
    );
    expect(find.text(FreeFortuneAccessCopy.progressLabel(2)), findsOneWidget);
    expect(find.text('Tamamlandı'), findsNWidgets(2));
    expect(find.text('Sıradaki'), findsOneWidget);
    await _choose(tester, '6 / 6');
    await tester.scrollUntilVisible(
      find.text(FreeFortuneAccessCopy.progressLabel(6)),
      -400,
    );
    expect(find.text(FreeFortuneAccessCopy.progressLabel(6)), findsOneWidget);
    expect(find.text('Tamamlandı'), findsNWidgets(6));
    expect(find.text(FreeFortuneAccessCopy.openReading), findsOneWidget);
    expect(find.text(FreeFortuneAccessCopy.lockedUntilServer), findsOneWidget);
  });

  testWidgets('load failure, paid reading, small type, and 48dp', (tester) async {
    await _size(tester, const Size(320, 640));
    final progress = FreeFortuneProgress.resolve(
      releaseMode: false,
      previewCompleted: 0,
      premium: false,
      paidReading: true,
    );
    await tester.pumpWidget(
      _view(progress, 'Reklam bulunamadı. Hak yazılmadı.', 2),
    );
    await tester.pumpAndSettle();
    expect(tester.takeException(), isNull);
    await tester.scrollUntilVisible(
      find.text('Reklam bulunamadı. Hak yazılmadı.'),
      300,
    );
    expect(find.text(FreeFortuneAccessCopy.paidQuiet), findsOneWidget);
    expect(find.textContaining('QA'), findsNothing);
    expect(tester.getSize(find.byType(FreeFortuneCta)).height, greaterThanOrEqualTo(48));
  });
  testWidgets('fortune rights opens the lobby instead of QA ads', (tester) async {
    await _size(tester, const Size(400, 1600));
    await tester.pumpWidget(_screen(const CoffeeFortuneChamber()));
    await tester.pump();
    await tester.tap(find.text('Fal haklarına geç'));
    await tester.pumpAndSettle();
    expect(find.textContaining('QA'), findsNothing);
    await tester.tap(find.text(FreeFortuneAccessCopy.entry));
    await tester.pumpAndSettle();
    expect(find.textContaining('FAL HAKKIN'), findsOneWidget);
    expect(find.text('1. Ödüllü reklam'), findsOneWidget);
  });
}

Future<void> _choose(WidgetTester tester, String label) async {
  await tester.scrollUntilVisible(find.text(label), 200);
  await tester.drag(find.byType(ListView), const Offset(0, -220));
  await tester.pump();
  await tester.tap(find.text(label));
  await tester.pump();
}
Future<void> _size(WidgetTester tester, Size size) async {
  await tester.binding.setSurfaceSize(size);
  addTearDown(() => tester.binding.setSurfaceSize(null));
}
Widget _screen([Widget? home]) {
  return ProviderScope(
    overrides: [
      fortunePackEntryBindingProvider.overrideWithValue(
        const ClosedFortunePackEntryBinding(),
      ),
      dailyRitualAllowanceProvider.overrideWith(
        (ref) async => const DailyRitualAllowance.unconfirmed(),
      ),
    ],
    child: MaterialApp(home: home ?? const FreeFortuneAccessScreen()),
  );
}
Widget _view(FreeFortuneProgress progress, String note, double textScale) {
  return MaterialApp(
    builder: (context, child) => MediaQuery(
      data: MediaQuery.of(context).copyWith(textScaler: TextScaler.linear(textScale)),
      child: child!,
    ),
    home: FreeFortuneAccessView(
      progress: progress,
      lines: const [FreeFortuneAccessCopy.allowance],
      note: note,
    ),
  );
}
