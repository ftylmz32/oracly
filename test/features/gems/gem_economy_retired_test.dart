/// Product decision 2026-11-10 — Gem economy retired. Proves the NEW
/// contract: no acceleration quote or request ever leaves the client, the
/// wait screen draws no Gem CTA, the Gem capsule is hidden everywhere,
/// Settings offers no Gems / Daily Rewards shortcuts, new installs get no
/// starter Gems, nothing is priced in Gems, and Deep Tarot (more than one
/// card) is an active-Premium privilege whose gate opens the Premium sheet.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/design_system/oracly_crystal_capsule.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/coffee/economy/coffee_economy.dart';
import 'package:oracly_new/features/dream/economy/dream_economy.dart';
import 'package:oracly_new/features/gems/data/gem_wallet_store.dart';
import 'package:oracly_new/features/gems/economy/gem_economy.dart';
import 'package:oracly_new/features/gems/services/gem_starter_grant.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_service.dart';
import 'package:oracly_new/features/gems/widgets/oracly_live_gem_capsule.dart';
import 'package:oracly_new/features/palm/economy/palm_economy.dart';
import 'package:oracly_new/features/premium/economy/soul_mate_economy.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_entry_sheet.dart';
import 'package:oracly_new/features/tarot/domain/models/tarot_spread.dart';
import 'package:oracly_new/features/tarot/economy/tarot_economy.dart';
import 'package:oracly_new/features/tarot/economy/tarot_premium_gate.dart';

import '../../support/fake_deep_tarot_pass_service.dart';
import '../../test_helpers/provider_scope_harness.dart';
import 'package:oracly_new/features/tarot/economy/deep_tarot_pass_provider.dart';
import 'package:oracly_new/features/reading_operation/copy/reading_live_copy.dart';
import 'package:oracly_new/features/reading_operation/models/reading_acceleration.dart';
import 'package:oracly_new/features/reading_operation/models/reading_operation_snapshot.dart';
import 'package:oracly_new/features/reading_operation/models/reading_operation_status.dart';
import 'package:oracly_new/features/reading_operation/presentation/reading_wait_screen.dart';
import 'package:oracly_new/features/reading_operation/services/reading_acceleration_client.dart';
import 'package:oracly_new/features/reading_operation/services/reading_live_flow.dart';
import 'package:oracly_new/features/reading_operation/services/reading_operation_gateway.dart';
import 'package:oracly_new/screens/settings/reference/settings_reference_account.dart';

void main() {
  test('policy switches are off', () {
    expect(ReadingAccelerationPolicy.offered, isFalse);
    expect(GemEconomy.surfaced, isFalse);
  });

  test('nothing in the app is priced in Gems any more', () {
    for (final spread in TarotSpreadType.values) {
      expect(TarotEconomy.costFor(spread), isNull, reason: spread.name);
    }
    expect(TarotEconomy.readingCost, 0);
    expect(TarotEconomy.hasCost, isFalse);
    expect(CoffeeEconomy.analysisCost, isNull);
    expect(PalmEconomy.analysisCost, isNull);
    expect(DreamEconomy.analysisCost, isNull);
    expect(SoulMateEconomy.drawCost, isNull);
  });

  test('Deep Tarot (more than one card) is Premium; the one-card reading stays free', () {
    for (final spread in TarotSpreadType.values) {
      final deep = spread.cardCount > 1;
      expect(TarotEconomy.requiresPremium(spread), deep, reason: spread.name);
      expect(TarotEconomy.isFree(spread), !deep, reason: spread.name);
    }
    expect(TarotEconomy.requiresPremium(TarotSpreadType.single), isFalse);
    expect(TarotEconomy.requiresPremium(TarotSpreadType.threeCard), isTrue);
  });

  testWidgets('a non-member WITHOUT a Deep Tarot pass gets the Premium sheet, not a Gem screen', (tester) async {
    late bool deepAllowed;
    late bool singleAllowed;
    final passes = FakeDeepTarotPassService(0);
    await tester.pumpWidget(buildProviderScopeHarness(
      storage: LocalStorage.ephemeral(),
      overrides: [deepTarotPassServiceProvider.overrideWithValue(passes)],
      child: MaterialApp(
        home: Scaffold(
          body: Builder(builder: (context) {
            return TextButton(
              onPressed: () async {
                singleAllowed = await TarotPremiumGate.allow(context, TarotSpreadType.single);
                if (!context.mounted) return;
                deepAllowed = await TarotPremiumGate.allow(context, TarotSpreadType.threeCard);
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
    expect(singleAllowed, isTrue);
    expect(deepAllowed, isFalse);
    expect(find.byType(PremiumEntryBody), findsOneWidget);
    expect(passes.calls, 1, reason: 'the server was asked; single card never asks');
    expect(find.byType(OraclyCrystalCapsule), findsNothing);
  });

  test('new installs receive no starter Gems and send no starter request', () async {
    final storage = LocalStorage.ephemeral();
    final grant = GemStarterGrant(GemWalletService(GemWalletStore(storage)), storage);
    expect(await grant.ensureOnce(), isFalse);
    expect(grant.alreadyGranted, isFalse);
    expect(storage.getBool(GemStarterGrant.flagKey), isNull);
  });

  test('no acceleration quote or request ever reaches the server', () async {
    final sent = <String>[];
    Future<ReadingOperationWire?> send(String method, String path, Map<String, Object>? body) async {
      sent.add('$method $path');
      return const ReadingOperationWire(statusCode: 200, json: {'success': true, 'data': {}});
    }

    final flow = ReadingLiveFlow(
      operations: ReadingOperationGateway(send: send),
      acceleration: ReadingAccelerationClient(send: send),
      send: send,
    );
    expect(await flow.quoteAcceleration('a' * 32), isNull);
    final result = await flow.accelerate(operationId: 'a' * 32, idempotencyKey: 'coffee:${'a' * 32}:accelerate');
    expect(result.outcome, ReadingAccelerationOutcome.alreadyEligible);
    expect(result.canonicalCost, 0);
    expect(result.balance, isNull);
    expect(sent, isEmpty);
  });

  testWidgets('wait screen draws no Gem CTA when nothing offers acceleration', (tester) async {
    final now = DateTime.utc(2026, 11, 10, 12);
    final state = ReadingLiveState(
      kind: ReadingLiveKind.waiting,
      snapshot: ReadingOperationSnapshot(
        operationId: '0' * 32,
        readingType: ReadingType.coffee,
        status: ReadingOperationStatus.waiting,
        createdAt: now,
        readyAt: now.add(const Duration(hours: 2)), // an operation created by an older backend
        serverNow: now,
        waitFinished: false,
        remainingMs: const Duration(hours: 2).inMilliseconds,
        resultReady: false,
        resultId: null,
      ),
    );
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(home: Scaffold(body: ReadingWaitScreen(liveState: state))));
    await tester.pump();
    expect(find.text(ReadingLiveCopy.accelerateCtaWithCost(null)), findsNothing);
    expect(find.text(ReadingLiveCopy.accelerateCtaWithCost(10)), findsNothing);
    expect(find.text(ReadingLiveCopy.headline), findsOneWidget);
  });

  testWidgets('Gem capsule is hidden on ordinary screens', (tester) async {
    await tester.pumpWidget(const ProviderScope(
      child: MaterialApp(home: Scaffold(body: Center(child: OraclyLiveGemCapsule()))),
    ));
    await tester.pump();
    expect(find.byType(OraclyCrystalCapsule), findsNothing);
  });

  testWidgets('Settings offers Premium but no Gems / Daily Rewards shortcuts', (tester) async {
    await tester.pumpWidget(const MaterialApp(
      home: Scaffold(body: SingleChildScrollView(child: SettingsReferenceAccount(languageCode: 'tr'))),
    ));
    await tester.pump();
    String t(String key) => OraclyL10n.t(key, languageCode: 'tr');
    expect(find.text(t(L10nKeys.premiumTitle)), findsOneWidget);
    expect(find.text(t(L10nKeys.gemsTitle)), findsNothing);
    expect(find.text(t(L10nKeys.dailyRewardsTitle)), findsNothing);
  });
}
