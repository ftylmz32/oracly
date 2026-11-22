/// Coffee V3 flow controller: EXACT-operation observation (never the
/// feature-wide recovery), m2_public_v1 result restore via Slice 3, result
/// handoff/acknowledgement, terminal failure, restart, server-owned
/// acceleration economy, and rollout-flag semantics (flags gate NEW
/// creation only).
library;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/coffee/coffee_v2/models/coffee_v2_intention.dart';
import 'package:oracly_new/features/coffee/coffee_v3/controllers/coffee_v3_flow_controller.dart';
import 'package:oracly_new/features/coffee/coffee_v3/models/coffee_v3_flow_stage.dart';
import 'package:oracly_new/features/coffee/coffee_v3/models/coffee_v3_photo_slot.dart';
import 'package:oracly_new/features/coffee/coffee_v3/services/coffee_v3_submission_controller.dart';
import 'package:oracly_new/features/coffee/coffee_v3/services/coffee_v3_submission_store.dart';
import 'package:oracly_new/features/coffee/data/coffee_reading_store.dart';
import 'package:oracly_new/features/coffee/models/coffee_image_pick.dart';
import 'package:oracly_new/features/coffee/services/coffee_experience_service.dart';
import 'package:oracly_new/features/coffee/services/openai_coffee_analysis.dart';
import 'package:oracly_new/features/reading_operation/copy/reading_live_copy.dart';
import 'package:oracly_new/features/reading_operation/services/reading_acceleration_client.dart';
import 'package:oracly_new/features/reading_operation/services/reading_live_flow.dart';
import 'package:oracly_new/features/reading_operation/services/reading_operation_gateway.dart';
import 'package:oracly_new/features/reading_operation/services/reading_staged_image_gateway.dart';

import '../../../support/coffee_v2_test_support.dart';
import '../../../support/coffee_v3_test_support.dart';
import '../../../support/fake_reading_operation_backend.dart';

// SYNTHETIC (never product copy): short, padded, scrub-sensitive.
const _overall = '  Fincanda bir konu ön plana çıkabilir;  kesin olacak gibi değil.\n';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late Directory temp;
  late LocalStorage storage;
  late FakeReadingOperationBackend backend;
  late CoffeeV3TestTransport transport;
  late CoffeeReadingStore readings;
  late NoProviderAi ai;
  late List<int> balances;
  var allowed = true;
  var sizeSeed = 9000;
  var sourceCounter = 0;
  final controllers = <CoffeeV3FlowController>[];

  setUp(() async {
    OraclyL10n.bind('tr');
    temp = await Directory.systemTemp.createTemp('coffee_v3_flow_');
    installCoffeeV3SupportRoot(temp.path);
    storage = LocalStorage.ephemeral();
    backend = FakeReadingOperationBackend(immediatelyEligible: false)
      ..authoritativeBalance = 95;
    transport = CoffeeV3TestTransport(backend);
    readings = CoffeeReadingStore(storage);
    ai = NoProviderAi();
    balances = [];
    allowed = true;
    sourceCounter = 0;
  });

  tearDown(() async {
    for (final c in controllers) {
      c.dispose();
    }
    controllers.clear();
    if (await temp.exists()) await temp.delete(recursive: true);
  });

  CoffeeV3FlowController build() {
    final flow = ReadingLiveFlow(
      operations: ReadingOperationGateway(send: transport.send),
      acceleration: ReadingAccelerationClient(send: transport.send),
      send: transport.send,
    );
    final controller = CoffeeV3FlowController(
      submission: CoffeeV3SubmissionController(
        flow: flow,
        stagedImages: ReadingStagedImageGateway(transport.send),
        store: CoffeeV3SubmissionStore(
          storage,
          ownerId: 'owner-flow',
          requireOwner: true,
        ),
        normalizer: ownedCoffeeV3Normalizer(temp.path),
        messages: coffeeV3TestMessages,
        creationAllowed: () => allowed,
        newSourceRequestId: () => 'coffee-v3-src-${++sourceCounter}',
      ),
      flow: flow,
      experience: CoffeeExperienceService(
        store: readings,
        analysis: OpenAiCoffeeAnalysis(ai: ai),
      ),
      onAuthoritativeBalance: (b) async => balances.add(b),
    );
    controllers.add(controller);
    return controller;
  }

  Future<void> waitFor(bool Function() condition, {int seconds = 6}) async {
    final deadline = DateTime.now().add(Duration(seconds: seconds));
    while (!condition()) {
      if (DateTime.now().isAfter(deadline)) {
        fail('condition not reached in ${seconds}s');
      }
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
  }

  /// Temp-file release runs right after the durable record commit.
  Future<void> expectDeleted(List<String> paths) async {
    final deadline = DateTime.now().add(const Duration(seconds: 5));
    while (true) {
      var remaining = 0;
      for (final p in paths) {
        if (await File(p).exists()) remaining++;
      }
      if (remaining == 0) return;
      if (DateTime.now().isAfter(deadline)) fail('$remaining temp files left');
      await Future<void>.delayed(const Duration(milliseconds: 20));
    }
  }

  Future<void> captureThree(CoffeeV3FlowController c) async {
    c.dismissIntro();
    for (final slot in coffeeV3CanonicalSlotOrder) {
      expect(c.stage, CoffeeV3FlowStage.step);
      expect(c.currentStepSlot, slot);
      final file = File('${temp.path}/${slot.wireValue}.jpg');
      await file.writeAsBytes(plainJpegBytes(totalSize: sizeSeed += 41));
      c.setPreviewCandidate(slot, CoffeeImagePick(path: file.path));
      expect(c.stage, CoffeeV3FlowStage.preview);
      expect(await c.confirmCandidate(), CoffeeV3ConfirmOutcome.committedAdvance);
    }
    expect(c.stage, CoffeeV3FlowStage.finalReview);
    await c.selectIntention(CoffeeV2IntentionChoice.love);
  }

  Future<String> submitThree(CoffeeV3FlowController c) async {
    await c.boot();
    await captureThree(c);
    expect(c.record.slots.values.where((s) => s.asset != null), hasLength(3));
    expect(c.canSubmit, isTrue);
    await c.beginSubmission();
    expect(c.stage, CoffeeV3FlowStage.activeObserving);
    return c.operationId!;
  }

  test('AV-AX/BA-BE exact-op polling → m2_public_v1 restored → CoffeeReading exact',
      () async {
    final c = build();
    final opId = await submitThree(c);
    final hero = c.heroPath;
    expect(hero, isNotNull);
    final tempPaths = [
      for (final s in coffeeV3CanonicalSlotOrder) c.record.slots[s]!.asset!.path,
    ];
    await waitFor(() => c.liveState != null);

    // Another Coffee operation becomes the feature-wide "active" one — the V3
    // session must never attach to it.
    await backend.send('POST', '/v1/reading-operations', {
      'readingType': 'coffee',
      'sourceRequestId': 'coffee-v2-other-1',
    });
    backend.completeServerSide(
      opId,
      resultId: 'coffee-m2-r1',
      result: m2PublicV1Result(_overall),
    );
    await waitFor(() => c.reading != null);

    final reading = c.reading!;
    expect(reading.id, 'coffee-m2-r1');
    expect(reading.isM2PublicV1, isTrue);
    expect(reading.overall, _overall);
    expect(reading.visualObservation, '');
    expect(reading.symbols, isEmpty);
    expect(reading.love + reading.career + reading.nearFuture + reading.takeaway,
        isEmpty);
    expect(readings.byId('coffee-m2-r1')?.overall, _overall);

    expect(transport.featureWideRecoveries, isEmpty);
    expect(transport.exactFetches, isNotEmpty);
    expect(
      transport.exactFetches.every((f) => f.path == '/v1/reading-operations/$opId'),
      isTrue,
    );
    expect(
      transport.calls.where((c) => c.path.endsWith('/result')).map((c) => c.path).toSet(),
      {'/v1/reading-operations/$opId/result'},
    );
    // BE temp photos released; BF handoff metadata kept until acknowledgement.
    await waitFor(() => c.record.resultPendingAcknowledgement);
    await expectDeleted(tempPaths);
    expect(c.heroPath, isNull);
    expect(c.record.operationId, opId);
    expect(c.record.resultId, 'coffee-m2-r1');
    expect(ai.calls, 0);
  });

  test('V3N: exact-op polling → v3_narrative_v1 restored verbatim; restart serves it locally, never duplicated',
      () async {
    // SYNTHETIC two-paragraph narrative in the real V3N result shape.
    const narrative = 'Yakın zamanda önünde birden fazla seçeneğin belirdiğini hissedebilirsin.'
        '\n\nİçinde biriktirdiklerini paylaşma isteği uyanabilir.';
    final c = build();
    final opId = await submitThree(c);
    backend.completeServerSide(opId,
        resultId: 'coffee-v3n-r1', result: v3NarrativeV1Result(narrative));
    await waitFor(() => c.reading != null);
    final reading = c.reading!;
    expect(reading.id, 'coffee-v3n-r1');
    expect(reading.coffeeResultContract, 'v3_narrative_v1');
    expect(reading.isServerGatedV3, isTrue);
    expect(reading.overall, narrative);
    expect(readings.byId('coffee-v3n-r1')?.overall, narrative);
    await waitFor(() => c.record.resultPendingAcknowledgement);
    c.dispose();
    controllers.remove(c);

    final restarted = build();
    final fetchesBefore = backend.resultFetchCalls;
    await restarted.boot();
    expect(restarted.reading?.id, 'coffee-v3n-r1');
    expect(restarted.reading?.overall, narrative);
    expect(backend.resultFetchCalls, fetchesBefore); // served locally
    expect(readings.all().where((r) => r.id == 'coffee-v3n-r1'), hasLength(1));
    expect(ai.calls, 0);
  });

  test('BF/BG result survives restart until New Cup; New Cup = fresh identity',
      () async {
    final c = build();
    final opId = await submitThree(c);
    backend.completeServerSide(opId,
        resultId: 'coffee-m2-r2', result: m2PublicV1Result(_overall));
    await waitFor(() => c.record.resultPendingAcknowledgement);
    c.dispose();
    controllers.remove(c);

    final restarted = build();
    final fetchesBefore = backend.resultFetchCalls;
    await restarted.boot();
    expect(restarted.reading?.id, 'coffee-m2-r2');
    expect(restarted.reading?.overall, _overall);
    expect(restarted.stage, CoffeeV3FlowStage.activeObserving);
    expect(backend.resultFetchCalls, fetchesBefore); // served locally

    restarted.resetToFreshDraft();
    await waitFor(() => restarted.reading == null);
    final store = CoffeeV3SubmissionStore(storage, ownerId: 'owner-flow');
    expect(store.load(), isNull);
    expect(store.loadAcknowledgedOperationId(), opId);
    expect(restarted.stage, CoffeeV3FlowStage.intro);

    await captureThree(restarted);
    await restarted.beginSubmission();
    expect(transport.creates.last.body?['sourceRequestId'], 'coffee-v3-src-2');
    expect(restarted.operationId, isNot(opId));
  });

  test('AY failed exact op → existing error copy, temp released, terminal',
      () async {
    final c = build();
    final opId = await submitThree(c);
    final paths = [
      for (final s in coffeeV3CanonicalSlotOrder) c.record.slots[s]!.asset!.path,
    ];
    await transport.failServerSide(opId);
    await waitFor(() => c.observeError != null);
    await waitFor(() => c.heroPath == null); // upload files released
    expect(c.observeError, ReadingLiveCopy.failed);
    expect(c.stage, CoffeeV3FlowStage.activeObserving);
    await expectDeleted(paths);
    expect(c.record.operationId, opId);
    // No in-place retake: photos cannot be replaced on this operation.
    c.setPreviewCandidate(CoffeeV3PhotoSlot.cupViewB, const CoffeeImagePick(path: 'x'));
    expect(c.previewCandidate, isNull);
    c.resetToFreshDraft();
    await waitFor(() => c.observeError == null);
    expect(c.record.isDraft, isTrue);
    expect(c.record.sourceRequestId, isNull);
  });

  group('new reading entry after a settled failure', () {
    test('same session: the failure screen is released to a clean three-photo draft, nothing re-sent',
        () async {
      final c = build();
      final opId = await submitThree(c);
      await transport.failServerSide(opId);
      await waitFor(() => c.observeError != null);
      await waitFor(() => c.heroPath == null);
      final creates = transport.creates.length;
      final fetches = transport.exactFetches.length;

      expect(await c.releaseSettledFailureForNewReading(), isTrue);
      expect(c.observeError, isNull);
      expect(c.record.isDraft, isTrue);
      expect(c.record.operationId, isNull);
      expect(c.stage, CoffeeV3FlowStage.intro);
      final store = CoffeeV3SubmissionStore(storage, ownerId: 'owner-flow');
      expect(store.loadAcknowledgedOperationId(), opId);
      await Future<void>.delayed(const Duration(seconds: 4));
      expect(transport.creates, hasLength(creates));
      expect(transport.exactFetches, hasLength(fetches));

      await captureThree(c);
      await c.beginSubmission();
      expect(transport.creates.last.body?['sourceRequestId'], 'coffee-v3-src-2');
      expect(c.operationId, isNot(opId));
    });

    test('after restart: a persisted settled failure never reopens the error screen',
        () async {
      final c = build();
      final opId = await submitThree(c);
      await transport.failServerSide(opId);
      await waitFor(() => c.heroPath == null);
      c.dispose();
      controllers.remove(c);

      final restarted = build();
      final boot = restarted.boot();
      expect(await restarted.releaseSettledFailureForNewReading(), isTrue);
      await boot;
      await Future<void>.delayed(const Duration(seconds: 4));
      expect(restarted.observeError, isNull);
      expect(restarted.record.isDraft, isTrue);
      expect(restarted.stage, CoffeeV3FlowStage.intro);
      expect(transport.creates, hasLength(1));
    });

    test('a waiting operation is left alone: still bound and observed', () async {
      final c = build();
      final opId = await submitThree(c);
      expect(await c.releaseSettledFailureForNewReading(), isFalse);
      expect(c.operationId, opId);
      expect(c.stage, CoffeeV3FlowStage.activeObserving);
    });

    test('a completed result is left alone until New Cup', () async {
      final c = build();
      final opId = await submitThree(c);
      backend.completeServerSide(opId,
          resultId: 'coffee-m2-r9', result: m2PublicV1Result(_overall));
      await waitFor(() => c.record.resultPendingAcknowledgement);
      expect(await c.releaseSettledFailureForNewReading(), isFalse);
      expect(c.reading?.id, 'coffee-m2-r9');
      expect(c.operationId, opId);
    });

    test('a draft with photos is kept', () async {
      final c = build();
      await c.boot();
      await captureThree(c);
      expect(await c.releaseSettledFailureForNewReading(), isFalse);
      expect(c.stage, CoffeeV3FlowStage.finalReview);
      expect(c.record.slots.values.where((s) => s.asset != null), hasLength(3));
    });
  });

  test('AZ restart while waiting observes the SAME operation id', () async {
    final c = build();
    final opId = await submitThree(c);
    c.dispose();
    controllers.remove(c);
    final before = transport.exactFetches.length;

    final restarted = build();
    await restarted.boot();
    await waitFor(() => transport.exactFetches.length > before);
    expect(restarted.operationId, opId);
    expect(transport.creates, hasLength(1));
    expect(
      transport.exactFetches.skip(before).every(
            (f) => f.path == '/v1/reading-operations/$opId',
          ),
      isTrue,
    );
    expect(transport.featureWideRecoveries, isEmpty);
  });

  test('exact op gone (404) ends terminal, never attaches elsewhere', () async {
    final c = build();
    await submitThree(c);
    // Simulate an operation the server no longer knows.
    final store = CoffeeV3SubmissionStore(storage, ownerId: 'owner-flow');
    await store.saveDurable(store.load()!.copyWith(operationId: 'f' * 32));
    c.dispose();
    controllers.remove(c);
    final restarted = build();
    await restarted.boot();
    await waitFor(() => restarted.observeError != null);
    expect(restarted.observeError, ReadingLiveCopy.failed);
    expect(transport.featureWideRecoveries, isEmpty);
  });

  // 2026-11-10: Gem acceleration is retired. A waiting V3 operation is never
  // quoted, never accelerated and never debited; it is simply observed until
  // the server finishes it. (Replaces the former BH/BI/BJ/BL Gem contract.)
  group('no Gem acceleration (retired economy)', () {
    Future<void> settle() async {
      for (var i = 0; i < 5; i++) {
        await Future<void>.delayed(Duration.zero);
      }
    }

    test('BH/BK/BM: a waiting V3 op gets no quote, no CTA and no accelerate call',
        () async {
      final c = build();
      final opId = await submitThree(c);
      await settle();
      expect(c.accelerationCost, isNull);
      expect(c.canAccelerate, isFalse);
      await c.accelerateWaiting();
      expect(backend.accelerationQuoteCalls, 0);
      expect(backend.accelerationCalls, 0);
      expect(backend.accelerationDebitCount, 0);
      expect(balances, isEmpty);
      expect(
        transport.calls.where((call) => call.path.endsWith('/accelerate')),
        isEmpty,
      );
      expect(c.operationId, opId);
      expect(transport.featureWideRecoveries, isEmpty);
    });

    test('BI: a server-side Gem price change never reaches the user', () async {
      final c = build();
      await submitThree(c);
      backend.coffeeAccelerationCost = 12;
      await settle();
      await c.accelerateWaiting();
      expect(c.accelerationError, isNull);
      expect(c.accelerationCost, isNull);
      expect(backend.accelerationCalls, 0);
      expect(backend.accelerationDebitCount, 0);
    });

    test('BJ: an empty Gem balance never blocks or errors the reading', () async {
      final c = build();
      await submitThree(c);
      backend.accelerationInsufficient = true;
      await settle();
      await c.accelerateWaiting();
      expect(c.accelerationError, isNull);
      expect(backend.accelerationDebitCount, 0);
      expect(c.reading, isNull); // still honestly waiting, no fake success
    });

    test('BL: an active V3 op is still observed after restart with the flag OFF',
        () async {
      final c = build();
      final opId = await submitThree(c);
      allowed = false;
      c.dispose();
      controllers.remove(c);
      final restarted = build();
      await restarted.boot();
      expect(restarted.stage, CoffeeV3FlowStage.activeObserving);
      expect(restarted.canAccelerate, isFalse);
      backend.completeServerSide(opId,
          resultId: 'coffee-m2-no-gems', result: m2PublicV1Result(_overall));
      final again = build();
      await again.boot();
      await waitFor(() => again.reading != null);
      expect(again.reading?.overall, _overall);
      expect(backend.accelerationDebitCount, 0);
    });
  });

  group('rollout semantics', () {
    test('E flag-off ACTIVE V3 keeps recovering to its m2 result', () async {
      final c = build();
      final opId = await submitThree(c);
      c.dispose();
      controllers.remove(c);
      allowed = false;
      backend.completeServerSide(opId,
          resultId: 'coffee-m2-flagoff', result: m2PublicV1Result(_overall));
      final restarted = build();
      await restarted.boot();
      await waitFor(() => restarted.reading != null);
      expect(restarted.reading?.overall, _overall);
      expect(restarted.reading?.isM2PublicV1, isTrue);
    });

    test('F flag-off DRAFT preserved: reviewable/replaceable, create blocked',
        () async {
      final c = build();
      await c.boot();
      await captureThree(c);
      allowed = false;
      expect(c.stage, CoffeeV3FlowStage.finalReview);
      expect(c.canSubmit, isFalse);
      expect(c.createBlock, CoffeeV3CreateBlock.creationDisabled);
      await c.beginSubmission();
      expect(transport.creates, isEmpty);
      // Replacement still allowed in a draft.
      c.beginReplacing(CoffeeV3PhotoSlot.saucer);
      final file = File('${temp.path}/replacement.jpg');
      await file.writeAsBytes(plainJpegBytes(totalSize: 31337));
      c.setPreviewCandidate(CoffeeV3PhotoSlot.saucer, CoffeeImagePick(path: file.path));
      expect(await c.confirmCandidate(),
          CoffeeV3ConfirmOutcome.committedReturnToReview);
      final replaced = c.record.slots[CoffeeV3PhotoSlot.saucer]!.asset!;
      expect(await file.exists(), isTrue); // source original untouched
      // Reopen: draft still there, never auto-cleared.
      c.dispose();
      controllers.remove(c);
      final reopened = build();
      await reopened.boot();
      expect(reopened.stage, CoffeeV3FlowStage.finalReview);
      expect(reopened.record.slots[CoffeeV3PhotoSlot.saucer]?.asset, replaced);
      // Cancel is allowed and returns the visit to the default route.
      await reopened.cancelDraft();
      expect(reopened.stage, CoffeeV3FlowStage.exitToDefault);
    });

    test('AC server V3 flag off: 400 keeps the draft, shows unavailable', () async {
      transport.rejectV3Create = true;
      final c = build();
      await c.boot();
      await captureThree(c);
      await c.beginSubmission();
      expect(c.stage, CoffeeV3FlowStage.finalReview);
      expect(c.createBlock, CoffeeV3CreateBlock.serverUnavailable);
      expect(c.operationId, isNull);
      expect(transport.stageCalls, isEmpty);
      expect(transport.gemCalls, isEmpty);
      expect(c.record.sourceRequestId, 'coffee-v3-src-1');
    });

    test('empty V3 with creation disallowed hands back to the default route',
        () async {
      allowed = false;
      final c = build();
      await c.boot();
      expect(c.stage, CoffeeV3FlowStage.exitToDefault);
    });
  });
}
