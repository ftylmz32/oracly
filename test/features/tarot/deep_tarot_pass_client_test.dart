/// 2026-11-11 — a non-member who holds a server-side Deep Tarot pass (from
/// retired Gems) may open Deep Tarot; without one they see the Premium sheet.
/// The count is read from the server only; it is never sent or assumed.
library;

import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_service.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_entry_sheet.dart';
import 'package:oracly_new/features/premium/services/premium_denial_signal.dart';
import 'package:oracly_new/features/tarot/domain/models/tarot_spread.dart';
import 'package:oracly_new/features/tarot/economy/deep_tarot_pass_provider.dart';
import 'package:oracly_new/features/tarot/economy/deep_tarot_pass_service.dart';
import 'package:oracly_new/features/tarot/economy/tarot_premium_gate.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_charge.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../support/fake_deep_tarot_pass_service.dart';
import '../../support/fake_gem_authority.dart';
import '../../test_helpers/provider_scope_harness.dart';

Future<(bool single, bool deep)> _tapGate(WidgetTester tester, FakeDeepTarotPassService passes) async {
  late bool single;
  late bool deep;
  await tester.pumpWidget(buildProviderScopeHarness(
    storage: LocalStorage.ephemeral(),
    overrides: [deepTarotPassServiceProvider.overrideWithValue(passes)],
    child: MaterialApp(
      home: Scaffold(
        body: Builder(builder: (context) {
          return TextButton(
            onPressed: () async {
              single = await TarotPremiumGate.allow(context, TarotSpreadType.single);
              if (!context.mounted) return;
              deep = await TarotPremiumGate.allow(context, TarotSpreadType.threeCard);
            },
            child: const Text('start'),
          );
        }),
      ),
    ),
  ));
  await tester.tap(find.text('start'));
  await tester.pump();
  await tester.pump(const Duration(milliseconds: 400));
  return (single, deep);
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  group('entry gate', () {
    testWidgets('a non-member WITH a server pass enters Deep Tarot (no Premium sheet)', (tester) async {
      final (single, deep) = await _tapGate(tester, FakeDeepTarotPassService(2));
      expect(single, isTrue);
      expect(deep, isTrue);
      expect(find.byType(PremiumEntryBody), findsNothing);
    });

    testWidgets('no pass, or an unknown count (offline / 503), never opens Deep Tarot', (tester) async {
      for (final count in [0, null]) {
        final (_, deep) = await _tapGate(tester, FakeDeepTarotPassService(count));
        expect(deep, isFalse, reason: 'count=$count');
        expect(find.byType(PremiumEntryBody), findsOneWidget);
        await tester.pumpWidget(const SizedBox());
      }
    });
  });

  group('reading charge (client hint; the server still reserves the pass)', () {
    late GemWalletService wallet;
    late LocalStorage storage;
    setUp(() async {
      SharedPreferences.setMockInitialValues({});
      storage = LocalStorage(await SharedPreferences.getInstance());
      wallet = FakeGemAuthority(balance: 500).wallet(storage);
    });

    test('non-member: a pass lets the reading run; Gems never do', () {
      final withPass = TarotReadingCharge(wallet, storage, premiumActive: () => false, passAvailable: () => true);
      final noPass = TarotReadingCharge(wallet, storage, premiumActive: () => false, passAvailable: () => false);
      expect(withPass.canAfford(TarotSpreadType.threeCard, sessionId: 's1'), isTrue);
      expect(noPass.canAfford(TarotSpreadType.threeCard, sessionId: 's2'), isFalse);
      expect(noPass.canAfford(TarotSpreadType.single, sessionId: 's3'), isTrue);
    });

    test('Premium needs no pass', () {
      final premium = TarotReadingCharge(wallet, storage, premiumActive: () => true, passAvailable: () => false);
      expect(premium.canAfford(TarotSpreadType.fiveCard, sessionId: 's4'), isTrue);
    });
  });

  group('pass status', () {
    test('refreshes after a server Premium denial; unknown is never a pass', () async {
      final service = FakeDeepTarotPassService(1);
      final status = DeepTarotPassStatus(service);
      expect(await status.refresh(), 1);
      expect(status.hasPass, isTrue);
      service.available = 0;
      PremiumDenialSignal.notify();
      await Future<void>.delayed(Duration.zero);
      await pumpEventQueue();
      expect(service.calls, 2);
      expect(status.hasPass, isFalse);
      service.available = null;
      await status.refresh();
      expect(status.hasPass, isFalse);
      status.dispose();
    });
  });

  group('HTTP service', () {
    const url = 'https://api.example/v1/deep-tarot/passes';

    test('GET with auth + App Check, no query, reads only `available`', () async {
      late http.Request seen;
      final s = HttpDeepTarotPassService(
        url: url,
        accessTokenProvider: () async => 'id-token',
        appCheckTokenProvider: () async => 'app-check',
        client: MockClient((r) async {
          seen = r;
          return http.Response(jsonEncode({'available': 3, 'reserved': 1, 'mode': 'premium_or_pass'}), 200);
        }),
      );
      expect(await s.fetchAvailable(), 3);
      expect(seen.method, 'GET');
      expect(seen.url.query, isEmpty);
      expect(seen.headers['Authorization'], 'Bearer id-token');
      expect(seen.headers[HttpDeepTarotPassService.appCheckHeader], 'app-check');
    });

    test('401 / 404 (older backend) / 503 / malformed / offline → unknown (null)', () async {
      for (final response in [
        http.Response('', 401),
        http.Response('', 404),
        http.Response(jsonEncode({'success': false}), 503),
        http.Response('nope', 200),
        http.Response(jsonEncode({'available': -1}), 200),
      ]) {
        final s = HttpDeepTarotPassService(url: url, client: MockClient((_) async => response));
        expect(await s.fetchAvailable(), isNull, reason: '${response.statusCode} ${response.body}');
      }
      final offline = HttpDeepTarotPassService(url: url, client: MockClient((_) async => throw Exception('offline')));
      expect(await offline.fetchAvailable(), isNull);
    });
  });
}
