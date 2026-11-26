/// Deterministic suggestions from an explicit intention.
///
/// Same inputs always yield the same plan. No network, no model, no
/// purchase or ad signal.
library;

import '../../../core/modules/oracly_feature_id.dart';
import '../models/intent_plan.dart';
import '../models/user_intent.dart';

abstract final class IntentEngine {
  IntentEngine._();

  static const pairs = <UserIntent, (OraclyFeatureId, OraclyFeatureId)>{
    UserIntent.love: (OraclyFeatureId.soulMate, OraclyFeatureId.tarot),
    UserIntent.peace: (OraclyFeatureId.coffee, OraclyFeatureId.dream),
    UserIntent.future: (OraclyFeatureId.astrology, OraclyFeatureId.starMap),
    UserIntent.direction: (OraclyFeatureId.tarot, OraclyFeatureId.starMap),
    UserIntent.selfDiscovery: (OraclyFeatureId.palm, OraclyFeatureId.starMap),
    UserIntent.beginning: (OraclyFeatureId.tarot, OraclyFeatureId.coffee),
    UserIntent.dreams: (OraclyFeatureId.dream, OraclyFeatureId.tarot),
    UserIntent.open: (OraclyFeatureId.coffee, OraclyFeatureId.palm),
  };

  static IntentPlan recommend({
    required UserIntent intent,
    required bool useHistory,
    required String today,
    Set<OraclyFeatureId> completed = const {},
    OraclyFeatureId? lastFeature,
    String? lastDay,
    bool priorSaved = false,
  }) {
    final pair = pairs[intent]!;
    final priorDay = lastDay != null &&
        lastDay.isNotEmpty &&
        lastDay.compareTo(today) < 0;
    if (lastFeature != null && priorDay) {
      final finished =
          priorSaved || (useHistory && completed.contains(lastFeature));
      if (!finished) {
        final alt = lastFeature == pair.$1 ? pair.$2 : pair.$1;
        return IntentPlan(
          primary: lastFeature,
          alternative: alt,
          reason: IntentReason.continuePrior,
        );
      }
    }
    final primaryDone = useHistory && completed.contains(pair.$1);
    final altDone = useHistory && completed.contains(pair.$2);
    if (primaryDone && !altDone) {
      return IntentPlan(
        primary: pair.$2,
        alternative: pair.$1,
        reason: IntentReason.afterCompleted,
      );
    }
    if (primaryDone && altDone) {
      return IntentPlan(
        primary: pair.$1,
        alternative: pair.$2,
        reason: IntentReason.revisit,
      );
    }
    return IntentPlan(
      primary: pair.$1,
      alternative: pair.$2,
      reason: IntentReason.fresh,
    );
  }
}
