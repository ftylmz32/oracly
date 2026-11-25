/// The free-reading line must state the real renewal time. The live v13
/// ritual quota counts UTC days (`renews: 'UTC'`), so on a device in
/// Türkiye it renews at 03.00 — never "00.00 Türkiye". The time is shown on
/// the device's own clock and follows the server's `renews` boundary.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';

Widget _line(String kind, {Duration boundary = Duration.zero}) => ProviderScope(
  overrides: [
    dailyRitualAllowanceProvider.overrideWith(
      (ref) async => DailyRitualAllowance(
        confirmed: true,
        coffeeRemaining: 1,
        palmRemaining: 2,
        rewardAds: 0,
        rewardCompleted: 0,
        boundaryOffset: boundary,
      ),
    ),
  ],
  child: MaterialApp(
    home: Scaffold(body: DailyRitualAllowanceLine(kind: kind)),
  ),
);

Future<String> _text(WidgetTester tester, Widget w) async {
  await tester.pumpWidget(w);
  await tester.pump();
  return tester.widget<Text>(find.byType(Text)).data!;
}

void main() {
  setUp(() {
    ritualAllowanceClock = () => DateTime.utc(2026, 11, 22, 12);
    ritualLocalOffset = (_) => const Duration(hours: 3); // Türkiye
  });
  tearDown(() {
    OraclyL10n.bind('tr');
    ritualAllowanceClock = DateTime.now;
    ritualLocalOffset = (utc) => utc.toLocal().timeZoneOffset;
  });

  testWidgets('Turkish line: UTC contract renews at 03.00 on a Türkiye device', (tester) async {
    OraclyL10n.bind('tr');
    final text = await _text(tester, _line('palm'));
    expect(text, contains('Bugünkü ücretsiz el: 2'));
    expect(text, contains('Yenilenme: her gün 03.00 (senin saatinle).'));
    expect(text, isNot(contains('00.00')));
    expect(text, isNot(contains('Türkiye saatiyle')));
  });

  testWidgets('the same line on a device in another time zone', (tester) async {
    OraclyL10n.bind('tr');
    ritualLocalOffset = (_) => const Duration(hours: 1); // Berlin (winter)
    expect(await _text(tester, _line('coffee')), contains('her gün 01.00'));
    ritualLocalOffset = (_) => const Duration(hours: -5); // New York (winter)
    expect(await _text(tester, _line('coffee')), contains('her gün 19.00'));
  });

  testWidgets('a server that reports Europe/Istanbul shows 00.00 in Türkiye', (tester) async {
    OraclyL10n.bind('tr');
    final text = await _text(tester, _line('coffee', boundary: const Duration(hours: 3)));
    expect(text, contains('her gün 00.00'));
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

  testWidgets('English line: renews daily at 03:00 your time (Türkiye device)', (
    tester,
  ) async {
    OraclyL10n.bind('en');
    final text = await _text(tester, _line('coffee'));
    expect(text, contains('Free coffee reading today: 1'));
    expect(text, contains('Renews daily at 03:00 your time.'));
    expect(text, isNot(contains('Turkey time')));
  });
}
