/// The free-reading allowance belongs to one SERVER day. The live v13
/// backend counts UTC days (`serverDayKey`, `renews: 'UTC'`), so in Türkiye
/// the day turns at 03.00, not at 00.00. The client follows the server's
/// `renews` field, re-reads at that boundary, on return from the background,
/// on an account change and after a network failure, and never resets a
/// count on its own clock: between the boundary and the server's answer no
/// number is shown.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:oracly_new/core/auth/firebase/firebase_auth_user.dart';
import 'package:oracly_new/core/auth/token_manager.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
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

/// Serves whatever the current server day holds for the current owner;
/// [offline] drops the link. Default shape = live v13 (`renews: 'UTC'`).
class _Server {
  String renews = 'UTC';
  String day = '2026-11-22';
  int coffeeRemaining = 0; // today's free coffee already used
  int completed = 6;
  String owner = 'a';
  final Map<String, int> ownerCoffee = {'a': 0, 'b': 1};
  bool offline = false;
  int gets = 0;

  late final client = MockClient((request) async {
    gets++;
    if (offline) throw const SocketException('offline');
    return http.Response(
      jsonEncode({
        'confirmed': true,
        'day': day,
        'renews': renews,
        'rewardAds': 6,
        'rewardCompleted': 0,
        'coffee': {'remaining': ownerCoffee[owner] ?? coffeeRemaining},
        'palm': {'remaining': 2},
        'rewards': {
          'coffee': {'confirmed': true, 'completed': completed},
          'palm': {'confirmed': true, 'completed': 0},
        },
      }),
      200,
    );
  });
}

DateTime _now = DateTime.utc(2026, 11, 22, 23, 59, 30); // 02:59:30 TR, 23.11

ProviderContainer _container(
  _Server server, {
  Stream<FirebaseAuthUserSnapshot?>? users,
}) {
  final container = ProviderContainer(
    overrides: [
      backend.tokenManagerProvider.overrideWithValue(_Tokens()),
      if (users != null) backend.firebaseAuthUserProvider.overrideWith((ref) => users),
    ],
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
    _now = DateTime.utc(2026, 11, 22, 23, 59, 30);
    ritualAllowanceClock = () => _now;
    ritualLocalOffset = (_) => const Duration(hours: 3); // Türkiye
  });
  tearDown(() {
    ritualAllowanceClock = DateTime.now;
    ritualLocalOffset = (utc) => utc.toLocal().timeZoneOffset;
    AppConfig.reset();
  });

  group('server day boundary (pure)', () {
    test('renews: UTC (live v13) and Europe/Istanbul; unknown keeps UTC', () {
      expect(ritualBoundaryOffset('UTC'), Duration.zero);
      expect(ritualBoundaryOffset('Europe/Istanbul'), const Duration(hours: 3));
      expect(ritualBoundaryOffset(null), Duration.zero);
      expect(ritualBoundaryOffset('Mars/Olympus'), Duration.zero);
    });

    test('UTC day: 00.00–03.00 in Türkiye is still the previous server day', () {
      // 00:30 TR on 23.11 = 21:30 UTC on 22.11.
      expect(ritualServerDay(DateTime.utc(2026, 11, 22, 21, 30)), '2026-11-22');
      // 02:59:59 TR = 23:59:59 UTC.
      expect(ritualServerDay(DateTime.utc(2026, 11, 22, 23, 59, 59)), '2026-11-22');
      // 03:00 TR = 00:00 UTC: the new server day.
      expect(ritualServerDay(DateTime.utc(2026, 11, 23)), '2026-11-23');
      expect(ritualServerDay(DateTime.utc(2026, 12, 31, 23, 59)), '2026-12-31');
      expect(ritualServerDay(DateTime.utc(2027)), '2027-01-01');
    });

    test('Istanbul day (when a server says so) turns at 21:00 UTC', () {
      const tr = Duration(hours: 3);
      expect(ritualServerDay(DateTime.utc(2026, 11, 22, 20, 59, 59), tr), '2026-11-22');
      expect(ritualServerDay(DateTime.utc(2026, 11, 22, 21), tr), '2026-11-23');
    });

    test('time to the next server day', () {
      expect(untilNextRitualDay(DateTime.utc(2026, 11, 22, 23, 59, 30)),
          const Duration(seconds: 30));
      expect(untilNextRitualDay(DateTime.utc(2026, 11, 23)), const Duration(hours: 24));
      // At 00:30 TR nothing happens at "Turkey midnight": 2.5 h remain.
      expect(untilNextRitualDay(DateTime.utc(2026, 11, 22, 21, 30)),
          const Duration(hours: 2, minutes: 30));
      expect(
        untilNextRitualDay(DateTime.utc(2026, 11, 22, 20, 59, 30), const Duration(hours: 3)),
        const Duration(seconds: 30),
      );
    });

    test('renewal time on the device clock, in several time zones', () {
      final now = DateTime.utc(2026, 11, 22, 12);
      String at(Duration local, {Duration server = Duration.zero, String sep = '.'}) {
        ritualLocalOffset = (_) => local;
        return ritualRenewalLocalTime(now, offset: server, separator: sep);
      }

      expect(at(const Duration(hours: 3)), '03.00'); // Türkiye
      expect(at(Duration.zero), '00.00'); // London (winter) / UTC
      expect(at(const Duration(hours: 1), sep: ':'), '01:00'); // Berlin (winter)
      expect(at(const Duration(hours: -5), sep: ':'), '19:00'); // New York (winter)
      expect(at(const Duration(hours: 5, minutes: 30)), '05.30'); // India
      // A Türkiye-day server, seen from Türkiye.
      expect(at(const Duration(hours: 3), server: const Duration(hours: 3)), '00.00');
    });

    test('an answer read on an earlier server day is not today', () {
      const read = DailyRitualAllowance(
        confirmed: true,
        coffeeRemaining: 1,
        palmRemaining: 2,
        rewardAds: 6,
        rewardCompleted: 0,
        coffeeReward: RitualRewardProgress(confirmed: true, completed: 6),
      );
      final yesterday = read.observedOn('2026-11-22');
      // 00:30 and 02:59 in Türkiye: the same UTC day — still current.
      expect(yesterday.isCurrentAt(DateTime.utc(2026, 11, 22, 21, 30)), isTrue);
      expect(yesterday.isCurrentAt(DateTime.utc(2026, 11, 22, 23, 59)), isTrue);
      // 03:00:01 in Türkiye: the server has opened 23.11.
      expect(yesterday.isCurrentAt(DateTime.utc(2026, 11, 23, 0, 0, 1)), isFalse);
      // A value built in code (tests, overrides) carries no day.
      expect(read.isCurrentAt(DateTime.utc(2030)), isTrue);
    });
  });

  testWidgets('00.00–03.00 in Türkiye: no re-read, no reset at Turkey midnight', (tester) async {
    _now = DateTime.utc(2026, 11, 22, 20, 59, 30); // 23:59:30 TR
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      final before = await _settle(tester, container);
      expect(before!.coffeeRemaining, 0);
      // Turkey midnight passes; the server's UTC day has not turned.
      _now = DateTime.utc(2026, 11, 22, 21, 0, 2);
      await tester.pump(const Duration(seconds: 32));
      final after = await _settle(tester, container);
      expect(server.gets, 1, reason: 'nothing happens at 00.00 Türkiye');
      expect(after, isNotNull, reason: 'still the server\'s current day');
      expect(after!.coffeeRemaining, 0, reason: 'the client never refills on its own clock');
      container.dispose();
    }, () => server.client);
  });

  testWidgets('03.00 Türkiye (UTC midnight) re-reads; only the server refills', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      final before = await _settle(tester, container);
      expect(before!.coffeeRemaining, 0);
      expect(before.serverDay, '2026-11-22');

      // The UTC day turns; before the server answers, no number is shown.
      _now = DateTime.utc(2026, 11, 23, 0, 0, 2);
      expect(container.read(dailyRitualAllowanceProvider).today, isNull);

      server
        ..day = '2026-11-23'
        ..ownerCoffee['a'] = 1
        ..completed = 0;
      await tester.pump(const Duration(seconds: 32));
      final after = await _settle(tester, container);
      expect(server.gets, 2);
      expect(after!.serverDay, '2026-11-23');
      expect(after.coffeeRemaining, 1);
      expect(after.coffeeReward.completed, 0);
      expect(after.rewardsReadyFor('coffee'), isFalse);
      container.dispose();
    }, () => server.client);
  });

  testWidgets('a server that reports Europe/Istanbul is re-read at 00.00 Türkiye', (tester) async {
    _now = DateTime.utc(2026, 11, 22, 20, 59, 30);
    final server = _Server()..renews = 'Europe/Istanbul';
    await http.runWithClient(() async {
      final container = _container(server);
      final before = await _settle(tester, container);
      expect(before!.boundaryOffset, const Duration(hours: 3));
      _now = DateTime.utc(2026, 11, 22, 21, 0, 2);
      server
        ..day = '2026-11-23'
        ..completed = 0;
      await tester.pump(const Duration(seconds: 32));
      final after = await _settle(tester, container);
      expect(server.gets, 2);
      expect(after!.observedDay, '2026-11-23');
      container.dispose();
    }, () => server.client);
  });

  testWidgets('a long-open app never serves the old day before a re-read', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      expect(await _settle(tester, container), isNotNull);
      // Device slept through the boundary; the timer has not fired yet.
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
      expect(down.coffeeRemaining, isNull, reason: 'no invented number');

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
        ..ownerCoffee['a'] = 1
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
      expect(fresh.coffeeRemaining, 1);
      container.dispose();
    }, () => server.client);
  });

  testWidgets('a reopened app reads the server, not the previous run', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final first = _container(server);
      expect((await _settle(tester, first))!.coffeeRemaining, 0);
      first.dispose(); // app closed

      _now = DateTime.utc(2026, 11, 23, 8);
      server
        ..day = '2026-11-23'
        ..ownerCoffee['a'] = 1;
      final second = _container(server); // cold start
      final reopened = await _settle(tester, second);
      expect(server.gets, 2);
      expect(reopened!.serverDay, '2026-11-23');
      expect(reopened.coffeeRemaining, 1);
      second.dispose();
    }, () => server.client);
  });

  testWidgets('an account change (Firebase uid) re-reads for the new owner', (tester) async {
    final server = _Server();
    final users = StreamController<FirebaseAuthUserSnapshot?>.broadcast();
    addTearDown(users.close);
    await http.runWithClient(() async {
      final container = _container(server, users: users.stream);
      users.add(const FirebaseAuthUserSnapshot(uid: 'a', isAnonymous: true));
      await tester.pump();
      final a = await _settle(tester, container);
      expect(a!.coffeeRemaining, 0);
      final readsForA = server.gets;

      server.owner = 'b';
      users.add(const FirebaseAuthUserSnapshot(uid: 'b', isAnonymous: true));
      await tester.pump();
      final b = await _settle(tester, container);
      expect(server.gets, greaterThan(readsForA));
      expect(b!.coffeeRemaining, 1, reason: 'never the previous account\'s allowance');
      container.dispose();
    }, () => server.client);
  });

  testWidgets('a local-data owner switch (account switch epoch) re-reads', (tester) async {
    final server = _Server();
    await http.runWithClient(() async {
      final container = _container(server);
      expect((await _settle(tester, container))!.coffeeRemaining, 0);
      expect(server.gets, 1);
      server.owner = 'b';
      UserLocalDataIsolation.accountSwitchEpoch.value++;
      await tester.pump();
      final b = await _settle(tester, container);
      expect(server.gets, 2);
      expect(b!.coffeeRemaining, 1);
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

    testWidgets('01.10 Türkiye is still the same UTC day: it stays open', (tester) async {
      _now = DateTime.utc(2026, 11, 22, 22, 10); // 01:10 TR, 23.11
      await openRights(tester, verified.observedOn('2026-11-22'));
      expect(find.text('Fotoğrafa geç'), findsOneWidget);
    });

    testWidgets('after 03.00 Türkiye yesterday\'s 6/6 does not', (tester) async {
      _now = DateTime.utc(2026, 11, 23, 0, 10); // 03:10 TR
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
