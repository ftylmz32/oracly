/// One deterministic suggestion and its alternative.
library;

import '../../../core/modules/oracly_feature_id.dart';
import 'user_intent.dart';

class IntentPlan {
  const IntentPlan({
    required this.primary,
    required this.alternative,
    required this.reason,
  });

  final OraclyFeatureId primary;
  final OraclyFeatureId alternative;
  final IntentReason reason;
}
