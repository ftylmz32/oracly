/// Keeps coffee and palm unchanged while fortune packs are off.
library;

import 'package:flutter/widgets.dart';

import '../../../core/feature_flags/feature_flag_runtime.dart';
import '../../../core/feature_flags/product_feature_flags.dart';
import 'fortune_pack_entry_gate.dart';

Widget personalFortuneEntry(Widget child, {required bool resume}) {
  if (resume || !FeatureFlagRuntime.isEnabled(ProductFeatureFlags.fortunePackOffers.key)) {
    return child;
  }
  return FortunePackEntryGate(child: child);
}
