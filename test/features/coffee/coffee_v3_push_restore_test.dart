/// A "Kahve falın hazır" push opens Coffee with the push's operationId
/// (CoffeeV2EntryGate → CoffeeReferenceScreen → recoverOperation). These
/// cases run that exact controller path with the REAL OpenAiCoffeeAnalysis
/// restore, so a server-gated V3 result (`v3_narrative_v1`) is restored
/// verbatim through its contract branch — never the legacy parser — and is
/// saved once, whether or not the device already holds it.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/coffee/controllers/coffee_reading_controller.dart';
import 'package:oracly_new/features/coffee/data/coffee_reading_store.dart';
import 'package:oracly_new/features/coffee/models/coffee_image_pick.dart';
import 'package:oracly_new/features/coffee/models/coffee_result_contract.dart';
import 'package:oracly_new/features/coffee/services/coffee_experience_service.dart';
import 'package:oracly_new/features/coffee/services/coffee_image_input_port.dart';
import 'package:oracly_new/features/coffee/services/openai_coffee_analysis.dart';
import 'package:oracly_new/features/reading_operation/models/reading_operation_status.dart';
import 'package:oracly_new/features/reading_operation/services/reading_feature_runner.dart';
import 'package:oracly_new/features/reading_operation/services/reading_pending_operation_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../support/coffee_v3_test_support.dart';
import '../../support/fake_reading_operation_backend.dart';

class _NoImages implements CoffeeImageInputPort {
  @override
  bool get cameraAvailable => false;
  @override
  bool get galleryAvailable => false;
  @override
  Future<CoffeeImagePick?> pickFromCamera() async => null;
  @override
  Future<CoffeeImagePick?> pickFromGallery() async => null;
}

// Synthetic narrative (never product copy, never a real reading).
const _narrative = 'Yakın zamanda önünde yeni bir kapı aralanabilir.\n\n'
    'Bu dönemde içindeki sesi dinlemek sana iyi gelecek.';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late CoffeeReadingStore store;
  late ReadingPendingOperationStore pending;
  late NoProviderAi ai;

  setUp(() async {
    SharedPreferences.setMockInitialValues({});
    final storage = LocalStorage(await SharedPreferences.getInstance());
    store = CoffeeReadingStore(storage);
    pending = ReadingPendingOperationStore(storage);
    ai = NoProviderAi();
  });

  CoffeeReadingController controllerFor(ReadingFeatureRunner runner) => CoffeeReadingController(
        experience: CoffeeExperienceService(
          store: store,
          analysis: OpenAiCoffeeAnalysis(ai: ai),
        ),
        images: _NoImages(),
        live: runner,
        pendingStore: pending,
      );

  Future<({FakeReadingOperationBackend backend, ReadingFeatureRunner runner, String id})> readyV3() async {
    final backend = FakeReadingOperationBackend(immediatelyEligible: false);
    final runner = fakeImmediateReadingFeatureRunner(
      backend: backend,
      serverOwnedCompletion: true,
    );
    final op = await runner.flow.begin(
      readingType: ReadingType.coffee,
      sourceRequestId: 'push-v3-${DateTime.now().microsecondsSinceEpoch}',
    );
    final id = op.snapshot!.operationId;
    backend.completeServerSide(
      id,
      resultId: 'coffee_$id',
      result: v3NarrativeV1Result(_narrative),
    );
    return (backend: backend, runner: runner, id: id);
  }

  test('no local record: the push fetches the owner\'s V3 result once and shows it verbatim', () async {
    final ready = await readyV3();
    expect(store.all(), isEmpty);
    final controller = controllerFor(ready.runner);
    addTearDown(controller.dispose);

    await controller.recoverOperation(ready.id);

    expect(controller.phase, CoffeePhase.result);
    expect(controller.reading?.id, 'coffee_${ready.id}');
    expect(controller.reading?.coffeeResultContract, coffeeV3NarrativeV1ResultContract);
    expect(controller.reading?.overall, _narrative); // never scrubbed or recomposed
    expect(store.all(), hasLength(1));
    expect(ready.backend.resultFetchCalls, 1);
    expect(ai.calls, 0); // restore never calls a provider
  });

  test('local record present: the push opens it without fetching the result again', () async {
    final ready = await readyV3();
    final first = controllerFor(ready.runner);
    await first.recoverOperation(ready.id);
    first.dispose();
    final fetches = ready.backend.resultFetchCalls;

    final controller = controllerFor(ready.runner);
    addTearDown(controller.dispose);
    await controller.recoverOperation(ready.id);

    expect(controller.phase, CoffeePhase.result);
    expect(controller.reading?.overall, _narrative);
    expect(ready.backend.resultFetchCalls, fetches);
    expect(store.all(), hasLength(1));
  });

  test('repeated push taps (warm and after a restart) never add a second Günlük record', () async {
    final ready = await readyV3();
    final warm = controllerFor(ready.runner);
    addTearDown(warm.dispose);
    await warm.recoverOperation(ready.id);
    await warm.recoverOperation(ready.id);
    final restarted = controllerFor(ready.runner);
    addTearDown(restarted.dispose);
    await restarted.recoverOperation(ready.id);

    expect(store.all(), hasLength(1));
    expect(store.all().single.id, 'coffee_${ready.id}');
  });

  test('a failed operation shows the failure line and saves nothing', () async {
    final backend = FakeReadingOperationBackend(immediatelyEligible: false);
    final runner = fakeImmediateReadingFeatureRunner(backend: backend, serverOwnedCompletion: true);
    final op = await runner.flow.begin(readingType: ReadingType.coffee, sourceRequestId: 'push-failed');
    final id = op.snapshot!.operationId;
    await runner.flow.failFinal(id);
    final controller = controllerFor(runner);
    addTearDown(controller.dispose);

    await controller.recoverOperation(id);

    expect(controller.phase, CoffeePhase.error);
    expect(controller.reading, isNull);
    expect(store.all(), isEmpty);
    expect(backend.resultFetchCalls, 0);
  });

  test('an id the server does not return for this account (foreign, expired, deleted) opens nothing', () async {
    final backend = FakeReadingOperationBackend(immediatelyEligible: false);
    final runner = fakeImmediateReadingFeatureRunner(backend: backend, serverOwnedCompletion: true);
    final controller = controllerFor(runner);
    addTearDown(controller.dispose);

    // The server scopes every operation read to the authenticated owner, so a
    // foreign or expired id is indistinguishable from an unknown one: 404.
    await controller.recoverOperation('f' * 32);

    expect(controller.phase, CoffeePhase.entry);
    expect(controller.reading, isNull);
    expect(store.all(), isEmpty);
    expect(backend.resultFetchCalls, 0);
  });
}
