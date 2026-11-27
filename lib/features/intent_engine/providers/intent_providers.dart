/// Intent state for Home and Luna. Local only.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/auth/user_local_data_isolation.dart';
import '../../../core/modules/oracly_feature_id.dart';
import '../../daily_ritual/services/daily_ritual_service.dart';
import '../../discovery_journal/providers/discovery_journal_providers.dart';
import '../models/intent_plan.dart';
import '../models/intent_snapshot.dart';
import '../models/user_intent.dart';
import '../services/intent_completed.dart';
import '../services/intent_engine.dart';
import '../services/intent_store.dart';

final intentClockProvider = Provider<DateTime Function()>((_) => DateTime.now);

class IntentController extends Notifier<IntentSnapshot> {
  @override
  IntentSnapshot build() {
    final storage = ref.watch(localStorageProvider);
    final epoch = UserLocalDataIsolation.accountSwitchEpoch;
    void reread() => ref.invalidateSelf();
    epoch.addListener(reread);
    ref.onDispose(() => epoch.removeListener(reread));
    return IntentStore(storage).load();
  }

  IntentStore get _store => IntentStore(ref.read(localStorageProvider));

  String get _today =>
      DailyRitualService.dateKey(ref.read(intentClockProvider)());

  Future<void> select(UserIntent intent) async {
    state = await _store.select(intent);
  }

  Future<void> skip() async {
    state = await _store.skip();
  }

  Future<void> setUseHistory(bool enabled) async {
    state = await _store.setUseHistory(enabled);
  }

  Future<void> markStarted(OraclyFeatureId feature) async {
    final journal = ref.read(discoveryJournalEntriesProvider).asData?.value;
    state = await _store.markStarted(
      feature,
      _today,
      journal == null ? null : IntentCompleted.idsFor(journal, feature),
    );
  }

  Future<void> clear() async {
    state = await _store.clear();
  }
}

final intentControllerProvider =
    NotifierProvider<IntentController, IntentSnapshot>(IntentController.new);

final intentCompletedProvider = Provider<Set<OraclyFeatureId>>((ref) {
  final snapshot = ref.watch(intentControllerProvider);
  if (!snapshot.useHistory) return const {};
  final journal = ref.watch(discoveryJournalEntriesProvider);
  return IntentCompleted.fromJournal(journal.asData?.value ?? const []);
});

final intentPlanProvider = Provider<IntentPlan?>((ref) {
  final snapshot = ref.watch(intentControllerProvider);
  final intent = snapshot.intent;
  if (!snapshot.isSelected || intent == null) return null;
  final today = DailyRitualService.dateKey(ref.watch(intentClockProvider)());
  final entries =
      ref.watch(discoveryJournalEntriesProvider).asData?.value ?? const [];
  return IntentEngine.recommend(
    intent: intent,
    useHistory: snapshot.useHistory,
    today: today,
    completed: ref.watch(intentCompletedProvider),
    lastFeature: snapshot.lastFeature,
    lastDay: snapshot.lastDay,
    priorSaved: IntentCompleted.savedSince(
      entries: entries,
      feature: snapshot.lastFeature,
      startedDay: snapshot.lastDay,
      baselineIds: snapshot.baselineIds,
    ),
  );
});
