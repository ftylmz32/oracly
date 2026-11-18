import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_copy.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_entry.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_screen.dart';
import 'package:oracly_new/features/palm/models/palm_hand.dart';
import 'package:oracly_new/features/palm/presentation/palm_landing_view.dart';

void main() {
  testWidgets('palm uses the same lobby and names its own session', (tester) async {
    await tester.binding.setSurfaceSize(const Size(411, 901));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_host(const FreeFortuneAccessScreen(kind: 'palm')));
    await tester.pumpAndSettle();
    expect(find.text(FreeFortuneAccessCopy.palmSession), findsOneWidget);
    expect(find.textContaining('FAL HAKKIN'), findsOneWidget);
    expect(find.text('1. Ödüllü reklam'), findsOneWidget);
    expect(find.text(FreeFortuneAccessCopy.allowance), findsOneWidget);
    expect(find.text(FreeFortuneAccessCopy.watch), findsOneWidget);
  });

  testWidgets('coffee lobby keeps the approved copy', (tester) async {
    await tester.binding.setSurfaceSize(const Size(411, 901));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_host(const FreeFortuneAccessScreen()));
    await tester.pumpAndSettle();
    expect(find.text(FreeFortuneAccessCopy.palmSession), findsNothing);
    expect(find.text(FreeFortuneAccessCopy.allowance), findsOneWidget);
    expect(find.textContaining('FAL HAKKIN'), findsOneWidget);
  });

  testWidgets('palm landing opens the same entry and hides it when paid', (tester) async {
    await tester.binding.setSurfaceSize(const Size(411, 901));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(_host(_landing(paid: false)));
    await tester.pump();
    expect(find.text(FreeFortuneAccessCopy.entry), findsOneWidget);
    await tester.pumpWidget(_host(_landing(paid: true)));
    await tester.pump();
    expect(find.text(FreeFortuneAccessCopy.entry), findsNothing);
  });
}

Widget _host(Widget home) {
  return ProviderScope(
    overrides: [
      dailyRitualAllowanceProvider.overrideWith(
        (ref) async => const DailyRitualAllowance.unconfirmed(),
      ),
    ],
    child: MaterialApp(home: home),
  );
}

Widget _landing({required bool paid}) {
  return PalmLandingView(
    hand: PalmHand.right,
    onHand: (_) {},
    onCamera: () {},
    onGallery: () {},
    freeAccess: FreeFortuneAccessEntry(kind: 'palm', paidReading: paid),
  );
}
