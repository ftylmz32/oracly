/// Completed discoveries the user allowed the engine to see.
library;

import '../../../core/modules/oracly_feature_id.dart';
import '../../daily_ritual/services/daily_ritual_service.dart';
import '../../discovery_journal/models/discovery_journal_entry.dart';
import '../../discovery_journal/models/discovery_journal_kind.dart';

abstract final class IntentCompleted {
  IntentCompleted._();

  static Set<OraclyFeatureId> fromJournal(List<DiscoveryJournalEntry> entries) {
    final ids = <OraclyFeatureId>{};
    for (final entry in entries) {
      final id = _id(entry.kind);
      if (id != null) ids.add(id);
    }
    return ids;
  }

  /// A start is finished when the existing journal has that discovery
  /// on or after the day it was started. Older rows do not count.
  static bool savedSince({
    required List<DiscoveryJournalEntry> entries,
    required OraclyFeatureId? feature,
    required String? startedDay,
  }) {
    if (feature == null || startedDay == null || startedDay.isEmpty) {
      return false;
    }
    for (final entry in entries) {
      if (_id(entry.kind) != feature) continue;
      if (DailyRitualService.dateKey(entry.date).compareTo(startedDay) >= 0) {
        return true;
      }
    }
    return false;
  }

  static OraclyFeatureId? _id(DiscoveryJournalKind kind) {
    return switch (kind) {
      DiscoveryJournalKind.tarot => OraclyFeatureId.tarot,
      DiscoveryJournalKind.dream => OraclyFeatureId.dream,
      DiscoveryJournalKind.coffee => OraclyFeatureId.coffee,
      DiscoveryJournalKind.palm => OraclyFeatureId.palm,
      DiscoveryJournalKind.astrology => OraclyFeatureId.astrology,
      DiscoveryJournalKind.starMap => OraclyFeatureId.starMap,
      DiscoveryJournalKind.soulMate => OraclyFeatureId.soulMate,
      DiscoveryJournalKind.companion ||
      DiscoveryJournalKind.dailyMessage =>
        null,
    };
  }
}
