import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/design_system/oracly_app_bar_title.dart';
import 'package:oracly_new/features/coffee/coffee_v3/models/coffee_v3_submission_record.dart';
import 'package:oracly_new/features/fortune_pack/entry/coffee_fortune_chamber.dart';
import 'package:oracly_new/features/fortune_pack/entry/daily_ritual_allowance.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_provider.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer_copy.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_sample_copy.dart';

void main() {
  testWidgets('coffee opens Luna, then packs with purchase closed', (
    tester,
  ) async {
    await tester.binding.setSurfaceSize(const Size(400, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      ProviderScope(
        overrides: [
          fortunePackEntryBindingProvider.overrideWithValue(
            const ClosedFortunePackEntryBinding(),
          ),
          dailyRitualAllowanceProvider.overrideWith(
            (ref) async => const DailyRitualAllowance.unconfirmed(),
          ),
        ],
        child: const MaterialApp(home: CoffeeFortuneChamber()),
      ),
    );
    await tester.pump();

    expect(
      find.text(oraclyEngravedUpper(FortunePackOfferCopy.sampleTitle)),
      findsOneWidget,
    );
    expect(find.text('LUNA\'DAN SANA BİR NOT'), findsOneWidget);
    expect(find.text(FortunePackLunaWords.first), findsOneWidget);

    await tester.tap(find.text('Fal haklarına geç'));
    await tester.pumpAndSettle();

    expect(find.text('FAL HAKLARI'), findsOneWidget);
    expect(find.text(FortunePackOfferCopy.buyClosed), findsNWidgets(3));
    expect(find.textContaining('Önizleme'), findsNothing);
    // No server confirmation yet: the free photo step stays closed.
    expect(find.text('Fotoğrafa geç'), findsNothing);

    await tester.tap(find.text(FortunePackOfferCopy.sampleLink));
    await tester.pumpAndSettle();

    expect(find.text('Gözlem'), findsOneWidget);
    expect(find.text(FortunePackSampleCopy.sections[3].title), findsOneWidget);
    expect(find.text(FortunePackLunaWords.first), findsNothing);
  });

  test('the existing photo chamber stays reachable', () {
    expect(coffeePhotoChamberReachable(), isTrue);
  });

  group('a bound Coffee V3 operation is recovered on entry', () {
    Map<String, Object?> slot(String name, {bool withAsset = true}) => {
      if (withAsset)
        'asset': {
          'slot': name,
          'path': '/data/user/10/app.oracly/files/coffee_v3_work/$name.jpg',
          'mimeType': 'image/jpeg',
          'sha256': 'a' * 64,
          'sizeBytes': 40000,
        },
      'confirmed': true,
      'stageState': withAsset ? 'staged' : 'notStaged',
    };

    CoffeeV3SubmissionRecord record({
      String? operationId = 'e3aa67b3b3bbf449a5fa4d18638bbc23',
      bool withAssets = true,
      bool resultPending = false,
    }) {
      return CoffeeV3SubmissionRecord.fromJson({
        'schemaVersion': 1,
        'captureContract': 'three_view_v3',
        'ownerId': 'owner-1',
        'operationId': ?operationId,
        if (operationId != null) 'sourceRequestId': 'coffee-v3-1',
        'intention': 'Önümüzdeki dönem genel olarak',
        if (resultPending) 'resultId': 'coffee_$operationId',
        'resultPendingAcknowledgement': resultPending,
        'slots': {
          for (final name in const [
            'v3_cup_view_a',
            'v3_cup_view_b',
            'v3_saucer_view',
          ])
            name: slot(name, withAsset: withAssets),
        },
      });
    }

    test('staged operation waiting for its server result opens recovery', () {
      // Device shape on 2026-11-23: READY on the server, never fetched.
      expect(coffeeV3RecoveryOwed(record()), isTrue);
    });

    test('a restored result still to acknowledge opens recovery', () {
      expect(
        coffeeV3RecoveryOwed(record(withAssets: false, resultPending: true)),
        isTrue,
      );
    });

    test('a settled failure keeps the lobby for a new reading', () {
      expect(coffeeV3RecoveryOwed(record(withAssets: false)), isFalse);
    });

    test(
      '"Yeni fincan" after a recovery returns to the rights, never a capture',
      () {
        // Handed off: booted, nothing bound, no result on screen.
        expect(
          coffeeV3RecoveryHandedOff(
            available: true,
            booted: true,
            recordActive: false,
            hasReading: false,
          ),
          isTrue,
        );
        // Still recovering: bound, or a result is showing, or not booted yet.
        expect(
          coffeeV3RecoveryHandedOff(
            available: true,
            booted: true,
            recordActive: true,
            hasReading: false,
          ),
          isFalse,
        );
        expect(
          coffeeV3RecoveryHandedOff(
            available: true,
            booted: true,
            recordActive: false,
            hasReading: true,
          ),
          isFalse,
        );
        expect(
          coffeeV3RecoveryHandedOff(
            available: true,
            booted: false,
            recordActive: false,
            hasReading: false,
          ),
          isFalse,
        );
        expect(
          coffeeV3RecoveryHandedOff(
            available: false,
            booted: true,
            recordActive: false,
            hasReading: false,
          ),
          isFalse,
        );
      },
    );

    test('a draft or nothing stored keeps the normal entry', () {
      expect(coffeeV3RecoveryOwed(record(operationId: null)), isFalse);
      expect(coffeeV3RecoveryOwed(null), isFalse);
    });
  });
}

abstract final class FortunePackLunaWords {
  static const first =
      'Merhaba, ben Luna. Sana ORACLY\'de bir kahve falının nasıl hazırlandığını anlatmak istiyorum.';
}
