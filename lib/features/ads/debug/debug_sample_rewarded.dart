/// Android debug diagnostic for Google's sample rewarded unit.
/// Premium does not apply. No SSV options and no credit.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../ads_debug_units.dart';
import '../ads_request_policy.dart';
import '../services/google_mobile_ads_port.dart';
import 'ads_test_device_probe.dart';

Future<DebugAdObservation> showAndroidDebugSampleRewarded({
  required bool Function() abandoned,
  required void Function() markShowing,
}) async {
  if (kReleaseMode || defaultTargetPlatform != TargetPlatform.android) {
    return DebugAdObservation.blocked;
  }
  try {
    await const GoogleMobileAdsPort().initialize();
  } catch (_) {
    return DebugAdObservation.failedToLoad;
  }
  // Log only: the sample unit is always a test ad. This shows whether the
  // real QA unit would be allowed on this profile, without requesting it.
  await adsSdkConfirmsTestDevice();
  final done = Completer<DebugAdObservation>();
  var reward = false;
  void finish(DebugAdObservation value) {
    if (!done.isCompleted) done.complete(value);
  }

  await RewardedAd.load(
    adUnitId: OraclyDebugAdUnits.androidRewarded,
    request: const AdRequest(),
    rewardedAdLoadCallback: RewardedAdLoadCallback(
      onAdLoaded: (ad) {
        if (abandoned()) {
          ad.dispose();
          finish(DebugAdObservation.interrupted);
          return;
        }
        ad.fullScreenContentCallback = FullScreenContentCallback(
          onAdFailedToShowFullScreenContent: (failed, _) {
            failed.dispose();
            finish(DebugAdObservation.failedToShow);
          },
          onAdDismissedFullScreenContent: (dismissed) {
            dismissed.dispose();
            finish(
              reward
                  ? DebugAdObservation.rewardSeen
                  : DebugAdObservation.dismissed,
            );
          },
        );
        markShowing();
        unawaited(ad.show(onUserEarnedReward: (_, _) => reward = true));
      },
      onAdFailedToLoad: (_) => finish(DebugAdObservation.failedToLoad),
    ),
  );
  return done.future.timeout(
    const Duration(minutes: 3),
    onTimeout: () => DebugAdObservation.failedToLoad,
  );
}
