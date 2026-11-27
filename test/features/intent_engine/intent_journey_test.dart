import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/modules/oracly_feature_id.dart';
import 'package:oracly_new/features/discovery_journal/models/discovery_journal_entry.dart';
import 'package:oracly_new/features/discovery_journal/models/discovery_journal_kind.dart';
import 'package:oracly_new/features/intent_engine/models/user_intent.dart';
import 'package:oracly_new/features/intent_engine/services/intent_completed.dart';
import 'package:oracly_new/features/intent_engine/services/intent_engine.dart';

void main() {
  DiscoveryJournalEntry row(DiscoveryJournalKind kind, DateTime date) {
    return DiscoveryJournalEntry(
      id: 'row',
      kind: kind,
      date: date,
      title: 'saved',
    );
  }

  test('an unfinished prior start continues; a saved one does not', () {
    final open = IntentEngine.recommend(
      intent: UserIntent.dreams,
      useHistory: false,
      today: '2026-11-26',
      lastFeature: OraclyFeatureId.dream,
      lastDay: '2026-11-25',
    );
    expect(open.reason, IntentReason.continuePrior);

    final saved = IntentCompleted.savedSince(
      entries: [row(DiscoveryJournalKind.dream, DateTime(2026, 11, 25))],
      feature: OraclyFeatureId.dream,
      startedDay: '2026-11-25',
    );
    expect(saved, isTrue);
    final settled = IntentEngine.recommend(
      intent: UserIntent.dreams,
      useHistory: false,
      today: '2026-11-26',
      lastFeature: OraclyFeatureId.dream,
      lastDay: '2026-11-25',
      priorSaved: saved,
    );
    expect(settled.reason, IntentReason.fresh);
    expect(settled.primary, OraclyFeatureId.dream);
    expect(settled.alternative, OraclyFeatureId.tarot);
  });

  test('an older reading does not settle a later unfinished start', () {
    final saved = IntentCompleted.savedSince(
      entries: [row(DiscoveryJournalKind.coffee, DateTime(2026, 11, 20))],
      feature: OraclyFeatureId.coffee,
      startedDay: '2026-11-25',
    );
    expect(saved, isFalse);
    final plan = IntentEngine.recommend(
      intent: UserIntent.peace,
      useHistory: false,
      today: '2026-11-26',
      lastFeature: OraclyFeatureId.coffee,
      lastDay: '2026-11-25',
      priorSaved: saved,
    );
    expect(plan.reason, IntentReason.continuePrior);
    expect(plan.primary, OraclyFeatureId.coffee);
  });

  test('a same-day saved reading does not close a later unfinished start', () {
    final morning = DiscoveryJournalEntry(
      id: 'coffee-morning',
      kind: DiscoveryJournalKind.coffee,
      date: DateTime(2026, 11, 26, 9),
      title: 'saved',
    );
    final saved = IntentCompleted.savedSince(
      entries: [morning],
      feature: OraclyFeatureId.coffee,
      startedDay: '2026-11-26',
      baselineIds: const ['coffee-morning'],
    );
    expect(saved, isFalse);
    final settled = IntentCompleted.savedSince(
      entries: [
        morning,
        DiscoveryJournalEntry(
          id: 'coffee-evening',
          kind: DiscoveryJournalKind.coffee,
          date: DateTime(2026, 11, 26, 18),
          title: 'saved',
        ),
      ],
      feature: OraclyFeatureId.coffee,
      startedDay: '2026-11-26',
      baselineIds: const ['coffee-morning'],
    );
    expect(settled, isTrue);
  });

  test('an alternative start is the door that continues until it is saved', () {
    final plan = IntentEngine.recommend(
      intent: UserIntent.open,
      useHistory: false,
      today: '2026-11-26',
      lastFeature: OraclyFeatureId.palm,
      lastDay: '2026-11-25',
    );
    expect(plan.reason, IntentReason.continuePrior);
    expect(plan.primary, OraclyFeatureId.palm);
    final done = IntentEngine.recommend(
      intent: UserIntent.open,
      useHistory: false,
      today: '2026-11-26',
      lastFeature: OraclyFeatureId.palm,
      lastDay: '2026-11-25',
      priorSaved: true,
    );
    expect(done.reason, IntentReason.fresh);
    expect(done.primary, OraclyFeatureId.coffee);
  });
}
