/// Google's published Android test units. Release never receives an id.
library;

import 'package:flutter/foundation.dart';

import 'ads_request_policy.dart';

abstract final class OraclyDebugAdUnits {
  static const androidBanner = 'ca-app-pub-3940256099942544/6300978111';
  static const androidInterstitial = 'ca-app-pub-3940256099942544/1033173712';
  static const androidRewarded = 'ca-app-pub-3940256099942544/5224354917';
  static const androidRewardedInterstitial =
      'ca-app-pub-3940256099942544/5354046379';
  static const androidNative = 'ca-app-pub-3940256099942544/2247696110';
  static const androidAppOpen = 'ca-app-pub-3940256099942544/9257395921';

  static String? unit(
    OraclyDebugAdFormat format, {
    bool? releaseMode,
  }) {
    if (releaseMode ?? kReleaseMode) return null;
    return switch (format) {
      OraclyDebugAdFormat.banner => androidBanner,
      OraclyDebugAdFormat.interstitial => androidInterstitial,
      OraclyDebugAdFormat.rewarded => androidRewarded,
      OraclyDebugAdFormat.rewardedInterstitial => androidRewardedInterstitial,
      OraclyDebugAdFormat.native => androidNative,
      OraclyDebugAdFormat.appOpen => androidAppOpen,
    };
  }
}
