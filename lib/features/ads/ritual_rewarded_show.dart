/// One user-started iOS fortune ad. A missing fill returns; it writes nothing.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import 'ads_request_policy.dart';
import 'ritual_rewarded_unit.dart';

Future<DebugAdObservation> showFortuneStepAd({
  required bool releaseMode,
  required TargetPlatform platform,
  required bool releaseApproved,
  required bool canRequestAds,
  required bool premium,
  required bool paidReading,
  required String customData,
  required bool Function() abandoned,
  required void Function() markShowing,
  required Future<DebugAdObservation> Function() debugShow,
}) async {
  if (!releaseMode) return debugShow();
  final unit = RitualRewardedUnit.forWatch(
    releaseMode: true,
    platform: platform,
    releaseApproved: releaseApproved,
  );
  if (unit == null || premium || paidReading || !canRequestAds || abandoned()) {
    return DebugAdObservation.blocked;
  }
  final done = Completer<DebugAdObservation>();
  var reward = false;
  void finish(DebugAdObservation value) {
    if (!done.isCompleted) done.complete(value);
  }

  await RewardedAd.load(
    adUnitId: unit,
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
        unawaited(() async {
          final custom = customData.trim();
          if (custom.isNotEmpty) {
            await ad.setServerSideOptions(
              ServerSideVerificationOptions(customData: custom),
            );
          }
          await ad.show(onUserEarnedReward: (_, _) => reward = true);
        }());
      },
      onAdFailedToLoad: (_) => finish(DebugAdObservation.failedToLoad),
    ),
  );
  return done.future.timeout(
    const Duration(minutes: 3),
    onTimeout: () => DebugAdObservation.failedToLoad,
  );
}
