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

  static List<String> idsFor(
    List<DiscoveryJournalEntry> entries,
    OraclyFeatureId feature,
  ) {
    return [
      for (final entry in entries)
        if (_id(entry.kind) == feature) entry.id,
    ];
  }

  /// Finished only when a journal row for this start exists.
  /// [baselineIds] are rows already saved when the start was marked, so an
  /// older reading the same day does not close a new unfinished one.
  /// A null baseline keeps the day check for snapshots saved before ids.
  static bool savedSince({
    required List<DiscoveryJournalEntry> entries,
    required OraclyFeatureId? feature,
    required String? startedDay,
    List<String>? baselineIds,
  }) {
    if (feature == null || startedDay == null || startedDay.isEmpty) {
      return false;
    }
    final known = baselineIds?.toSet();
    for (final entry in entries) {
      if (_id(entry.kind) != feature) continue;
      if (DailyRitualService.dateKey(entry.date).compareTo(startedDay) < 0) {
        continue;
      }
      if (known == null || !known.contains(entry.id)) return true;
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
