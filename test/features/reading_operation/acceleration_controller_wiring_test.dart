library;

import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/coffee/controllers/coffee_reading_controller.dart';
import 'package:oracly_new/features/coffee/data/coffee_reading_store.dart';
import 'package:oracly_new/features/coffee/models/coffee_image_pick.dart';
import 'package:oracly_new/features/coffee/models/coffee_reading.dart';
import 'package:oracly_new/features/coffee/services/coffee_analysis_port.dart';
import 'package:oracly_new/features/coffee/services/coffee_experience_service.dart';
import 'package:oracly_new/features/coffee/services/coffee_image_input_port.dart';
import 'package:oracly_new/features/palm/controllers/palm_reading_controller.dart';
import 'package:oracly_new/features/palm/data/palm_reading_store.dart';
import 'package:oracly_new/features/palm/models/palm_hand.dart';
import 'package:oracly_new/features/palm/models/palm_reading.dart';
import 'package:oracly_new/features/palm/services/palm_analysis_port.dart';
import 'package:oracly_new/features/palm/services/palm_experience_service.dart';
import 'package:oracly_new/features/reading_operation/models/reading_operation_status.dart';
import 'package:oracly_new/features/reading_operation/services/reading_live_flow.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../support/fake_reading_operation_backend.dart';

class _Images implements CoffeeImageInputPort {
  const _Images(this.path); final String path;
  @override bool get cameraAvailable => false;
  @override bool get galleryAvailable => true;
  @override Future<CoffeeImagePick?> pickFromCamera() async => null;
  @override Future<CoffeeImagePick?> pickFromGallery() async => CoffeeImagePick(path: path);
}

class _StagedCoffee implements CoffeeAnalysisPort, CoffeeStagedAnalysisPort {
  final gate = Completer<void>();
  int calls = 0;
  @override bool get isAvailable => true;
  @override Future<CoffeeReading> analyze(CoffeeImagePick image) => throw UnimplementedError();
  @override Future<CoffeeReading> analyzeStaged({required String operationId, required String mimeType}) async {
    calls++; await gate.future;
    return CoffeeReading(id: 'accelerated-coffee', createdAt: DateTime.utc(2026), overall: 'real', love: '', career: '', money: '', nearFuture: '', takeaway: 'done');
  }
}

class _StagedPalm implements PalmAnalysisPort, PalmStagedAnalysisPort {
  final gate = Completer<void>();
  int calls = 0;
  PalmHand? seenHand;
  @override bool get isAvailable => true;
  @override Future<PalmReading> analyze(CoffeeImagePick image, {required PalmHand hand}) => throw UnimplementedError();
  @override Future<PalmReading> analyzeStaged({required String operationId, required String mimeType, required PalmHand hand}) async {
    calls++; seenHand = hand; await gate.future;
    return PalmReading(id: 'accelerated-palm', createdAt: DateTime.utc(2026), hand: hand, overall: 'real', takeaway: 'done');
  }
}

/// Product decision 2026-11-10: Gem acceleration is retired. Even for an
/// operation that is still waiting (e.g. created by an older backend), the
/// Coffee and Palm controllers fetch no quote, arm no CTA, send no
/// acceleration and apply no Gem balance; the reading resumes as soon as the
/// server itself says the wait is over. (Replaces the Gem-acceleration
/// contract this file used to pin.)
void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  Future<({CoffeeReadingController controller, FakeReadingOperationBackend backend, _StagedCoffee analysis, List<int> balances})>
      coffee(String source) async {
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    final backend = FakeReadingOperationBackend(immediatelyEligible: false);
    final runner = fakeImmediateReadingFeatureRunner(backend: backend);
    await runner.flow.begin(readingType: ReadingType.coffee, sourceRequestId: source);
    final analysis = _StagedCoffee();
    final balances = <int>[];
    final controller = CoffeeReadingController(
      experience: CoffeeExperienceService(store: CoffeeReadingStore(LocalStorage(prefs)), analysis: analysis),
      images: const _Images('unused'), live: runner,
      acceptAuthoritativeBalance: (value) async => balances.add(value),
    );
    addTearDown(controller.dispose);
    return (controller: controller, backend: backend, analysis: analysis, balances: balances);
  }

  Future<({PalmReadingController controller, FakeReadingOperationBackend backend, _StagedPalm analysis, List<int> balances})>
      palm(String source) async {
    SharedPreferences.setMockInitialValues({});
    final prefs = await SharedPreferences.getInstance();
    final backend = FakeReadingOperationBackend(immediatelyEligible: false);
    final runner = fakeImmediateReadingFeatureRunner(backend: backend);
    await runner.flow.begin(readingType: ReadingType.palm, sourceRequestId: source);
    final analysis = _StagedPalm();
    final balances = <int>[];
    final controller = PalmReadingController(
      experience: PalmExperienceService(store: PalmReadingStore(LocalStorage(prefs)), analysis: analysis),
      images: const _Images('unused'), live: runner,
      acceptAuthoritativeBalance: (value) async => balances.add(value),
    );
    addTearDown(controller.dispose);
    return (controller: controller, backend: backend, analysis: analysis, balances: balances);
  }

  test('Coffee: a waiting operation never fetches a Gem quote, arms no CTA and sends no acceleration', () async {
    final w = await coffee('coffee-no-accel');
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    expect(w.backend.accelerationQuoteCalls, 0);
    expect(w.controller.accelerationCost, isNull);
    expect(w.controller.canAccelerate, isFalse);
    await w.controller.accelerateWaiting();
    expect(w.backend.accelerationCalls, 0);
    expect(w.backend.accelerationDebitCount, 0);
    expect(w.analysis.calls, 0);
    expect(w.balances, isEmpty);
    expect(w.controller.liveState?.kind, ReadingLiveKind.waiting);
    expect(w.controller.accelerationError, isNull);
  });

  test('Palm: a waiting operation never fetches a Gem quote, arms no CTA and sends no acceleration', () async {
    final w = await palm('palm-no-accel');
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    expect(w.backend.accelerationQuoteCalls, 0);
    expect(w.controller.accelerationCost, isNull);
    expect(w.controller.canAccelerate, isFalse);
    await w.controller.accelerateWaiting();
    expect(w.backend.accelerationCalls, 0);
    expect(w.analysis.calls, 0);
    expect(w.balances, isEmpty);
    expect(w.controller.liveState?.kind, ReadingLiveKind.waiting);
    expect(w.controller.accelerationError, isNull);
  });

  test('Coffee shows the SAME operation\'s result once the server finishes it — no Gems involved', () async {
    final w = await coffee('coffee-server-eligible');
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    final operationId = w.controller.liveState!.snapshot!.operationId;
    // No pending local pointer: Coffee completion is server-owned. The server
    // ends the wait, its worker runs and completes the operation.
    w.backend.startServerSide(operationId);
    w.backend.completeServerSide(
      operationId,
      resultId: 'coffee_server_no_gems',
      result: const {
        'overall': 'server reading',
        'love': '', 'career': '', 'money': '', 'nearFuture': '',
        'takeaway': 'done',
      },
    );
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    // Observed as finished by the server (result loading itself is pinned by
    // server_owned_completion_client_test (A)/(D) on the production wiring).
    expect(w.controller.liveState?.kind, ReadingLiveKind.ready);
    expect(w.controller.liveState?.snapshot?.operationId, operationId);
    expect(w.analysis.calls, 0);
    expect(w.backend.accelerationCalls, 0);
    expect(w.balances, isEmpty);
  });

  test('Palm resumes the same right-hand operation once the server ends the wait — no Gems involved', () async {
    final w = await palm('palm-server-eligible');
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    w.backend.immediatelyEligible = true;
    w.analysis.gate.complete();
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    expect(w.analysis.calls, 1);
    expect(w.analysis.seenHand, PalmHand.right);
    expect(w.controller.liveState?.kind, ReadingLiveKind.ready);
    expect(w.backend.accelerationCalls, 0);
    expect(w.balances, isEmpty);
  });

  test('a server-side Gem price never reaches the client any more', () async {
    final w = await coffee('coffee-price-ignored');
    w.backend.coffeeAccelerationCost = 25;
    await w.controller.recoverActive();
    await Future<void>.delayed(Duration.zero);
    expect(w.controller.accelerationCost, isNull);
    expect(w.backend.accelerationQuoteCalls, 0);
  });
}
