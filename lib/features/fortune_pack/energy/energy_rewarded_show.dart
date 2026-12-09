/// One user-started energy ad. Debug uses the existing fullscreen helper;
/// a Play QA release build loads the defined energy unit with SSV custom data.
/// The SDK reward never writes energy — only the server balance does.
library;

import 'dart:async';

import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../../ads/ads_request_policy.dart';

Future<DebugAdObservation> showEnergyRewardedAd({
  required String adUnitId,
  required bool releaseMode,
  required bool canRequestAds,
  required bool Function() abandoned,
  required void Function() markShowing,
  required String customData,
  required Future<DebugAdObservation> Function() debugShow,
}) async {
  if (!releaseMode) return debugShow();
  final unit = adUnitId.trim();
  if (unit.isEmpty || !canRequestAds || abandoned()) {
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
              reward ? DebugAdObservation.rewardSeen : DebugAdObservation.dismissed,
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
