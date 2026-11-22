/// The free-reading line must state the real renewal time: the ritual quota
/// counts Turkey days (backend `turkeyDayKey`, UTC+3 all year), so it renews
/// at 00:00 in Türkiye — 21:00 UTC. A reading at 23:45 UTC on 21.11 was
/// stored on 22.11.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';

Widget _line(String kind) => ProviderScope(
  overrides: [
    dailyRitualAllowanceProvider.overrideWith(
      (ref) async => const DailyRitualAllowance(
        confirmed: true,
        coffeeRemaining: 1,
        palmRemaining: 2,
        rewardAds: 0,
        rewardCompleted: 0,
      ),
    ),
  ],
  child: MaterialApp(
    home: Scaffold(body: DailyRitualAllowanceLine(kind: kind)),
  ),
);

void main() {
  tearDown(() => OraclyL10n.bind('tr'));

  testWidgets('Turkish line says 00.00 Türkiye time, never 03.00', (
    tester,
  ) async {
    OraclyL10n.bind('tr');
    await tester.pumpWidget(_line('palm'));
    await tester.pump();
    final text = tester.widget<Text>(find.byType(Text)).data!;
    expect(text, contains('Bugünkü ücretsiz el: 2'));
    expect(text, contains('Türkiye saatiyle 00.00'));
    expect(text, isNot(contains('03.00')));
  });

  testWidgets('palm ads follow that session, not the other fortune', (
    tester,
  ) async {
    OraclyL10n.bind('tr');
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          dailyRitualAllowanceProvider.overrideWith(
            (ref) async => const DailyRitualAllowance(
              confirmed: true,
              coffeeRemaining: 1,
              palmRemaining: 2,
              rewardAds: 6,
              rewardCompleted: 0,
              coffeeReward: RitualRewardProgress(confirmed: true, completed: 0),
              palmReward: RitualRewardProgress(confirmed: true, completed: 3),
            ),
          ),
        ],
        child: const MaterialApp(
          home: Scaffold(body: DailyRitualAllowanceLine(kind: 'palm')),
        ),
      ),
    );
    await tester.pump();
    final text = tester.widget<Text>(find.byType(Text)).data!;
    expect(text, contains('3 / 6'));
    expect(text, isNot(contains('6 / 6')));
  });

  testWidgets('English line says 00:00 Turkey time / 21:00 UTC', (
    tester,
  ) async {
    OraclyL10n.bind('en');
    await tester.pumpWidget(_line('coffee'));
    await tester.pump();
    final text = tester.widget<Text>(find.byType(Text)).data!;
    expect(text, contains('Free coffee reading today: 1'));
    expect(text, contains('00:00 Turkey time (21:00 UTC)'));
    expect(text, isNot(contains('03:00')));
  });
}
