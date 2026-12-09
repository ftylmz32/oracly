/// Energy rewarded unit. A local QA define only, never committed; it must
/// differ from the fortune-step units (the server refuses an overlap).
library;

import 'package:flutter/foundation.dart';

import '../../ads/ritual_rewarded_unit.dart';

abstract final class EnergyRewardedUnit {
  EnergyRewardedUnit._();

  /// Approved AdMob Rewarded Energy unit IDs (1 ad/day, +5 energy).
  static const androidEnergy = 'ca-app-pub-8094570449180229/6322159208';
  static const iosEnergy = 'ca-app-pub-8094570449180229/4612783877';

  static const _defined = String.fromEnvironment('ORACLY_ENERGY_REWARDED_UNIT');

  static final _unitPattern = RegExp(r'^ca-app-pub-\d{16}/\d{10}$');

  /// Null means no ad request.
  ///
  /// Play QA phone builds may use the defined/platform unit in release (the
  /// server is Play QA only). Debug Android still needs an SDK test-device
  /// hash so no real impression is bought. Production / web never receive a
  /// unit here while production activation remains closed.
  static String? forWatch({
    bool releaseMode = kReleaseMode,
    TargetPlatform? platform,
    String? unit,
    List<String>? testDevices,
    bool playQaLive = false,
  }) {
    final p = platform ?? defaultTargetPlatform;
    if (p != TargetPlatform.android && p != TargetPlatform.iOS) return null;
    final raw = unit ??
        (_defined.trim().isNotEmpty
            ? _defined
            : (p == TargetPlatform.android ? androidEnergy : iosEnergy));
    final id = raw.trim();
    if (!_unitPattern.hasMatch(id)) return null;
    if (id == RitualRewardedUnit.androidQa || id == RitualRewardedUnit.iosRelease) {
      return null;
    }
    if (playQaLive) return id;
    if (releaseMode || p != TargetPlatform.android) return null;
    if ((testDevices ?? RitualRewardedUnit.testDeviceIds).isEmpty) return null;
    return id;
  }
}
