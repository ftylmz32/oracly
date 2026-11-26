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
    this.pastIntents = const [],
  });

  final IntentStatus status;
  final UserIntent? intent;
  final bool useHistory;
  final OraclyFeatureId? lastFeature;
  final String? lastDay;
  final List<UserIntent> pastIntents;

  bool get isSelected =>
      status == IntentStatus.selected && intent != null;

  static const empty = IntentSnapshot();
}
