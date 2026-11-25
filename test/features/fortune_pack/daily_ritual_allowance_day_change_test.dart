/// The free-reading allowance belongs to one Turkey day (server
/// `turkeyDayKey`, UTC+3). A long-running app must re-read it at Turkey
/// midnight, on return from the background and after a network failure, and
/// an old day's 6/6 must never open a new free reading.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:oracly_new/core/auth/token_manager.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/providers/backend_providers.dart' as backend;
import 'package:oracly_new/features/fortune_pack/entry/coffee_fortune_chamber.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_provider.dart';

class _Tokens implements TokenManager {
  @override
  Future<String?> getAccessToken({bool forceRefresh = false}) async => 'id-token';

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

/// Live server shape for one day.
String _body(String day, int completed) => jsonEncode({
  'confirmed': true,
  'day': day,
  'renews': 'Europe/Istanbul',
  'rewardAds': 6,
  'rewardCompleted': 0,
  'coffee': {'remaining': 1},
  'palm': {'remaining': 2},
  'rewards': {
    'coffee': {'confirmed': true, 'completed': completed},
    'palm': {'confirmed': true, 'completed': 0},
  },
});

/// Serves whatever the current server day holds; [offline] drops the link.
class _Server {
  String day = '2026-11-22';
  int completed = 6;
  bool offline = false;
  int gets = 0;

  late final client = MockClient((request) async {
    gets++;
    if (offline) throw const SocketException('offline');
    return http.Response(_body(day, completed), 200);
  });
}

DateTime _now = DateTime.utc(2026, 11, 22, 20, 59, 30); // 23:59:30 TR

ProviderContainer _container(_Server server) {
  final container = ProviderContainer(
    overrides: [backend.tokenManagerProvider.overrideWithValue(_Tokens())],
  );
  addTearDown(container.dispose);
  // Keep the provider alive like an open screen does.
  container.listen(dailyRitualAllowanceProvider, (_, _) {});
  return container;
}

Future<DailyRitualAllowance?> _settle(
  WidgetTester tester,
  ProviderContainer container,
) async {
  for (var i = 0; i < 20; i++) {
    await tester.pump(const Duration(milliseconds: 10));
    final value = container.read(dailyRitualAllowanceProvider);
    if (!value.isLoading && value.hasValue) return value.today;
  }
  return container.read(dailyRitualAllowanceProvider).today;
}

void main() {
  setUp(() async {
    // Any configured origin; the mock client answers every request.
    await AppConfig.initialize(
      EnvironmentConfig.fromEnv({'APP_ENV': 'production'}),
    );
    _now = DateTime.utc(2026, 11, 22, 20, 59, 30);
    ritualAllowanceClock = () => _now;
  });
  tearDown(() {
    ritualAllowanceClock = DateTime.now;
    AppConfig.reset();
  });

  group('Turkey day boundary', () {
    test('the day turns at 00:00 Türkiye (21:00 UTC), like the server', () {
      expect(ritualTurkeyDay(DateTime.utc(2026, 11, 22, 20, 59, 59)), '2026-11-22');
      expect(ritualTurkeyDay(DateTime.utc(2026, 11, 22, 21)), '2026-11-23');
      // The failed operation created 2026-11-21T23:45Z was stored on 22.11.
      expect(ritualTurkeyDay(DateTime.utc(2026, 11, 21, 23, 45)), '2026-11-22');
      expect(ritualTurkeyDay(DateTime.utc(2026, 12, 31, 21)), '2027-01-01');
    });

    test('time to the next Turkey midnight', () {
      expect(untilNextRitualDay(DateTime.utc(2026, 11, 22, 20, 59, 30)),
          const Duration(seconds: 30));
      expect(untilNextRitualDay(DateTime.utc(2026, 11, 22, 21)),
          const Duration(hours: 24));
    });

    test('an answer read on an earlier day is not today', () {
      const read = DailyRitualAllowance(
        confirmed: true,
        coffeeRemaining: 1,
        palmRemaining: 2,
        rewardAds: 6,
        rewardCompleted: 0,
        coffeeReward: RitualRewardProgress(confirmed: true, completed: 6),
      );
      final yesterday = read.observedOn('2026-11-22');
      expect(yesterday.isCurrentAt(DateTime.utc(2026, 11, 22, 20, 59)), isTrue);
      expect(yesterday.isCurrentAt(DateTime.utc(2026, 11, 22, 21, 0, 1)), isFalse);
      // A value built in code (tests, overrides) carries no day.
      expect(read.isCurrentAt(DateTime.utc(2030)), isTrue);
    });
  });

  testWidgets('midnight re-reads the server; the old 6/6 is gone', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      final before = await _settle(tester, container);
      expect(before!.coffeeReward.completed, 6);
      expect(before.observedDay, '2026-11-22');

      // Midnight in Türkiye: the server opens 23.11 with nothing watched.
      _now = DateTime.utc(2026, 11, 22, 21, 0, 2);
      server
        ..day = '2026-11-23'
        ..completed = 0;
      await tester.pump(const Duration(seconds: 32));
      final after = await _settle(tester, container);
      expect(after!.observedDay, '2026-11-23');
      expect(after.coffeeReward.completed, 0);
      expect(after.rewardsReadyFor('coffee'), isFalse);
      expect(server.gets, 2);
      // Dispose before testWidgets' pending-timer check (it runs before
      // addTearDown); the provider cancels its timers in ref.onDispose.
      container.dispose();
    }, () => server.client);
  });

  testWidgets('a long-open app never serves the old day before a re-read', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      expect(await _settle(tester, container), isNotNull);
      // Device slept through midnight; the timer has not fired yet.
      _now = DateTime.utc(2026, 11, 23, 6);
      expect(container.read(dailyRitualAllowanceProvider).today, isNull);
      container.dispose();
    }, () => server.client);
  });

  testWidgets('a network failure stays unconfirmed, then a reconnect is read', (tester) async {
    final server = _Server()..offline = true;
    await http.runWithClient(() async {
      final container = _container(server);
      final down = await _settle(tester, container);
      expect(down!.confirmed, isFalse);
      expect(down.rewardsReadyFor('coffee'), isTrue); // rewardAds 0 ...
      // ... but the chamber also requires `confirmed` (widget test below).

      server.offline = false;
      await tester.pump(ritualAllowanceRetryDelay + const Duration(seconds: 1));
      final up = await _settle(tester, container);
      expect(up!.confirmed, isTrue);
      expect(up.coffeeReward.completed, 6);
      container.dispose();
    }, () => server.client);
  });

  testWidgets('returning from the background re-reads the server', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      await _settle(tester, container);
      expect(server.gets, 1);
      _now = DateTime.utc(2026, 11, 23, 6);
      server
        ..day = '2026-11-23'
        ..completed = 0;
      for (final state in const [
        AppLifecycleState.inactive,
        AppLifecycleState.hidden,
        AppLifecycleState.paused,
        AppLifecycleState.hidden,
        AppLifecycleState.inactive,
        AppLifecycleState.resumed,
      ]) {
        tester.binding.handleAppLifecycleStateChanged(state);
      }
      final fresh = await _settle(tester, container);
      expect(server.gets, 2);
      expect(fresh!.observedDay, '2026-11-23');
      expect(fresh.coffeeReward.completed, 0);
      container.dispose();
    }, () => server.client);
  });

  group('the free photo step follows only today\'s server answer', () {
    Future<void> openRights(WidgetTester tester, DailyRitualAllowance value) async {
      await tester.binding.setSurfaceSize(const Size(400, 1600));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      await tester.pumpWidget(ProviderScope(
        overrides: [
          fortunePackEntryBindingProvider.overrideWithValue(
            const ClosedFortunePackEntryBinding(),
          ),
          dailyRitualAllowanceProvider.overrideWith((ref) async => value),
        ],
        child: const MaterialApp(home: CoffeeFortuneChamber()),
      ));
      await tester.pump();
      await tester.tap(find.text('Fal haklarına geç'));
      await tester.pumpAndSettle();
    }

    const verified = DailyRitualAllowance(
      confirmed: true,
      coffeeRemaining: 1,
      palmRemaining: 2,
      rewardAds: 6,
      rewardCompleted: 0,
      coffeeReward: RitualRewardProgress(confirmed: true, completed: 6),
    );

    testWidgets('today\'s verified 6/6 opens it', (tester) async {
      await openRights(tester, verified.observedOn('2026-11-22'));
      expect(find.text('Fotoğrafa geç'), findsOneWidget);
    });

    testWidgets('yesterday\'s 6/6 after midnight does not', (tester) async {
      _now = DateTime.utc(2026, 11, 22, 22, 10); // 01:10 TR, 23.11
      await openRights(tester, verified.observedOn('2026-11-22'));
      expect(find.text('Fotoğrafa geç'), findsNothing);
      expect(find.textContaining('6 / 6'), findsNothing);
    });

    testWidgets('an unconfirmed allowance (offline) does not', (tester) async {
      await openRights(tester, const DailyRitualAllowance.unconfirmed());
      expect(find.text('Fotoğrafa geç'), findsNothing);
    });
  });
}
