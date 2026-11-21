/// Fortune-step rewarded unit. Release and the gem unit never receive it.
library;

import 'package:flutter/foundation.dart';

import 'ads_debug_units.dart';

abstract final class RitualRewardedUnit {
  static const androidQa = 'ca-app-pub-8094570449180229/1348268811';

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

  /// Null means no ad request at all. The real unit needs the QA switch AND
  /// at least one test device hash; without one it would serve live ads.
  static String? forWatch({
    required bool releaseMode,
    TargetPlatform platform = TargetPlatform.android,
    bool qaEnabled = RitualRewardedUnit.qaEnabled,
    List<String>? testDevices,
  }) {
    if (releaseMode) return null;
    if (!qaEnabled || platform != TargetPlatform.android) {
      return OraclyDebugAdUnits.androidRewarded;
    }
    if ((testDevices ?? testDeviceIds).isEmpty) return null;
    return androidQa;
  }
}
