/// Fortune-step rewarded unit. The gem unit never receives a fortune step.
library;

import 'package:flutter/foundation.dart';

import 'ads_debug_units.dart';

abstract final class RitualRewardedUnit {
  static const androidQa = 'ca-app-pub-8094570449180229/1348268811';

  /// Production iOS fortune step. Android release never receives it.
  static const iosRelease = 'ca-app-pub-8094570449180229/5085964155';

  /// Set only on a debug QA build that also carries the ORACLY AdMob app id.
  static const qaEnabled = bool.fromEnvironment('ORACLY_RITUAL_REWARDED_QA');

  /// Local define only, never committed: comma-separated SDK test device
  /// hashes, e.g. one per Android user profile. Release never reads it.
  static const _testDeviceIdsRaw = String.fromEnvironment(
    'ORACLY_ADMOB_TEST_DEVICE_IDS',
  );

  static final _deviceHash = RegExp(r'^[A-F0-9]{32}$');

  /// Well-formed hashes from [raw]; anything else is dropped.
  static List<String> parseTestDeviceIds(String raw) => raw
      .split(',')
      .map((id) => id.trim().toUpperCase())
      .where(_deviceHash.hasMatch)
      .toSet()
      .toList(growable: false);

  static List<String> get testDeviceIds => parseTestDeviceIds(_testDeviceIdsRaw);

  /// Null means no ad request. Release asks only for the approved iOS unit.
  /// Debug asks for the Android QA unit only with a test-device hash.
  static String? forWatch({
    required bool releaseMode,
    TargetPlatform platform = TargetPlatform.android,
    bool qaEnabled = RitualRewardedUnit.qaEnabled,
    bool releaseApproved = false,
    List<String>? testDevices,
  }) {
    if (releaseMode) {
      if (!releaseApproved || platform != TargetPlatform.iOS) return null;
      return iosRelease;
    }
    if (!qaEnabled || platform != TargetPlatform.android) {
      return OraclyDebugAdUnits.androidRewarded;
    }
    if ((testDevices ?? testDeviceIds).isEmpty) return null;
    return androidQa;
  }
}
