/// Fortune-step rewarded unit. Release and the gem unit never receive it.
library;

import 'package:flutter/foundation.dart';

import 'ads_debug_units.dart';

abstract final class RitualRewardedUnit {
  static const androidQa = 'ca-app-pub-8094570449180229/1348268811';

  /// Set only on a debug QA build that also carries the ORACLY AdMob app id.
  static const qaEnabled = bool.fromEnvironment('ORACLY_RITUAL_REWARDED_QA');

  static String? forWatch({
    required bool releaseMode,
    TargetPlatform platform = TargetPlatform.android,
    bool qaEnabled = RitualRewardedUnit.qaEnabled,
  }) {
    if (releaseMode) return null;
    if (!qaEnabled || platform != TargetPlatform.android) {
      return OraclyDebugAdUnits.androidRewarded;
    }
    return androidQa;
  }
}
