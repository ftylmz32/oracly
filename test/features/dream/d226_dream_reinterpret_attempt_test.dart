// D-226 §4 — each "Interpret again" is its own request identity; retrying a
// FAILED reinterpret (and transport retries inside it) keeps the same key.
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ai/production/ai_failure.dart';
import 'package:oracly_new/features/ai/production/ai_request_exception.dart';
import 'package:oracly_new/features/ai/production/contexts/reading_ai_context.dart';
import 'package:oracly_new/features/ai/production/dream_request_identity.dart';
import 'package:oracly_new/features/dream/controllers/dream_analysis_controller.dart';
import 'package:oracly_new/features/dream/models/dream.dart';
import 'package:oracly_new/features/dream/models/dream_emotion.dart';
import 'package:oracly_new/features/dream/models/dream_entry_selection.dart';
import 'package:oracly_new/features/dream/services/dream_experience_service.dart';

const _narrative = 'Uzun bir koridorda yürüyordum ve kapılar açıldı.';

/// Wire key the unchanged dream would carry (same chain as
/// OpenAiPaidRequests.dream), read inside the reinterpret zone.
String _wireKey() => DreamRequestIdentity.idempotencyKey(
      DreamRequestIdentity.fingerprint(
        const DreamAiContext(narrative: _narrative, language: 'tr'),
      ),
    );

class _FakeService implements DreamExperienceService {
  final keys = <String>[];
  final failNext = <bool>[];

  @override
  Future<DreamExperienceResult> analyze({
    required String narrative,
    List<DreamEmotion> selectedEmotions = const [],
    List<String> tags = const [],
    DreamEntrySelection? entry,
  }) async =>
      DreamExperienceResult(
        dream: Dream(id: 'd1', narrative: narrative, recordedAt: DateTime(2026)),
      );

  @override
  Future<DreamExperienceResult> reinterpret(Dream current) async {
    keys.add(_wireKey());
    if (failNext.isNotEmpty && failNext.removeAt(0)) {
      throw AiRequestException(AiFailure.timeout());
    }
    return DreamExperienceResult(dream: current);
  }

  @override
  Future<List<Dream>> loadHistory() async => const [];

  @override
  dynamic noSuchMethod(Invocation invocation) => super.noSuchMethod(invocation);
}

Future<void> _again(DreamAnalysisController c) =>
    c.reinterpret().catchError((Object _) {});

void main() {
  late _FakeService service;
  late DreamAnalysisController controller;
  setUp(() async {
    service = _FakeService();
    controller =
        DreamAnalysisController(service, organizingDelay: Duration.zero);
    await controller.submit(narrative: _narrative);
  });

  test('root cause: unbound key is content-only (replays prior answer)', () {
    expect(_wireKey(), startsWith('dream-'));
    expect(_wireKey(), _wireKey());
  });

  test('two reinterprets of the same dream use different keys', () async {
    await _again(controller);
    await _again(controller);
    expect(service.keys, hasLength(2));
    expect(service.keys.every((k) => k.startsWith('or-dream-')), isTrue);
    expect(service.keys.every((k) => k.contains(':ds-')), isTrue);
    expect(service.keys[0], isNot(service.keys[1]));
    expect(controller.phase, DreamJourneyPhase.complete);
  });

  test('retry of a failed reinterpret keeps its key', () async {
    service.failNext.add(true);
    await _again(controller);
    expect(controller.reinterpretFailed, isTrue);
    await _again(controller);
    expect(controller.phase, DreamJourneyPhase.complete);
    expect(service.keys[1], service.keys[0]);
  });

  test('back from a failed reinterpret, next one is a new attempt', () async {
    service.failNext.add(true);
    await _again(controller);
    controller.returnToReading();
    await _again(controller);
    expect(service.keys[1], isNot(service.keys[0]));
  });

  test('first analysis is not bound by the reinterpret attempt', () {
    expect(service.keys, isEmpty);
    expect(controller.phase, DreamJourneyPhase.complete);
  });
}
