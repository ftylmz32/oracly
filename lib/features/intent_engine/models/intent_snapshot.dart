/// Local intent state for one account. No scores, no diagnosis.
library;

import '../../../core/modules/oracly_feature_id.dart';
import 'user_intent.dart';

class IntentSnapshot {
  const IntentSnapshot({
    this.status = IntentStatus.unset,
    this.intent,
    this.useHistory = false,
    this.lastFeature,
    this.lastDay,
    this.baselineIds,
    this.pastIntents = const [],
  });

  final IntentStatus status;
  final UserIntent? intent;
  final bool useHistory;
  final OraclyFeatureId? lastFeature;
  final String? lastDay;

  /// Journal ids already present when this discovery started.
  /// Null keeps the older day-only check for snapshots saved before it.
  final List<String>? baselineIds;
  final List<UserIntent> pastIntents;

  bool get isSelected =>
      status == IntentStatus.selected && intent != null;

  static const empty = IntentSnapshot();

  static IntentStatus statusOf(Object? name) {
    for (final status in IntentStatus.values) {
      if (status.name == name) return status;
    }
    return IntentStatus.unset;
  }

  static UserIntent? intentOf(Object? name) {
    for (final intent in UserIntent.values) {
      if (intent.name == name) return intent;
    }
    return null;
  }

  static List<String>? idsOf(Object? raw) {
    if (raw is! List) return null;
    return [for (final id in raw) if (id is String) id];
  }

  static OraclyFeatureId? featureOf(Object? name) {
    for (final id in OraclyFeatureId.values) {
      if (id.name == name) return id;
    }
    return null;
  }
}
