/// Debug-only full-screen test ads. Release returns before any request.
/// App open is called only from the debug control, never during launch.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../ads_debug_units.dart';
import '../ads_request_policy.dart';
import '../ritual_rewarded_unit.dart';
import 'ads_test_device_probe.dart';

Future<DebugAdObservation> showDebugFullscreenAd({
  required OraclyDebugAdFormat format,
  required bool canRequestAds,
  required bool premium,
  required bool paidReading,
  required bool Function() abandoned,
  required void Function() markShowing,
  String? serverCustomData,
  bool ritualQaUnit = false,
  String? rewardedUnit,
}) async {
  if (kReleaseMode) return DebugAdObservation.blocked;
  if (!adsRequestAllowed(
    releaseMode: false,
    premium: premium,
    canRequestAds: canRequestAds,
    paidReading: paidReading,
  )) {
    return DebugAdObservation.blocked;
  }
  final realUnit = format == OraclyDebugAdFormat.rewarded ? rewardedUnit : null;
  final unit = realUnit ??
      (ritualQaUnit && format == OraclyDebugAdFormat.rewarded
          ? RitualRewardedUnit.forWatch(
              releaseMode: false,
              platform: defaultTargetPlatform,
            )
          : OraclyDebugAdUnits.unit(format, releaseMode: false));
  if (unit == null) {
    if (ritualQaUnit) debugPrint('[AdsQa] real unit blocked: no test device id');
    return DebugAdObservation.blocked;
  }
  // A real (fortune or energy) unit is requested only after the SDK itself
  // says this device + Android user profile gets test ads. Otherwise: no request.
  if (realUnit != null || unit == RitualRewardedUnit.androidQa) {
    if (!await adsSdkConfirmsTestDevice()) {
      debugPrint('[AdsQa] real unit blocked: SDK did not confirm test device');
      return DebugAdObservation.blocked;
    }
    if (abandoned()) return DebugAdObservation.interrupted;
  }
  final done = Completer<DebugAdObservation>();
  var reward = false;
  void finish(DebugAdObservation value) {
    if (!done.isCompleted) done.complete(value);
  }

  void bind<T extends AdWithoutView>(
    T ad,
    void Function(FullScreenContentCallback<T> callback) listen,
    Future<void> Function() show,
  ) {
    if (abandoned()) {
      ad.dispose();
      finish(DebugAdObservation.interrupted);
      return;
    }
    listen(
      FullScreenContentCallback<T>(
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
      ),
    );
    markShowing();
    unawaited(() async {
      final custom = serverCustomData?.trim();
      if (custom != null && custom.isNotEmpty && ad is RewardedAd) {
        await ad.setServerSideOptions(ServerSideVerificationOptions(customData: custom));
      }
      if (custom != null && custom.isNotEmpty && ad is RewardedInterstitialAd) {
        await ad.setServerSideOptions(ServerSideVerificationOptions(customData: custom));
      }
      await show();
    }());
  }

  switch (format) {
    case OraclyDebugAdFormat.rewarded:
      await RewardedAd.load(
        adUnitId: unit,
        request: const AdRequest(),
        rewardedAdLoadCallback: RewardedAdLoadCallback(
          onAdLoaded: (ad) => bind(
            ad,
            (callback) => ad.fullScreenContentCallback = callback,
            () => ad.show(onUserEarnedReward: (_, _) => reward = true),
          ),
          onAdFailedToLoad: (_) => finish(DebugAdObservation.failedToLoad),
        ),
      );
    case OraclyDebugAdFormat.interstitial:
      await InterstitialAd.load(
        adUnitId: unit,
        request: const AdRequest(),
        adLoadCallback: InterstitialAdLoadCallback(
          onAdLoaded: (ad) => bind(
            ad,
            (callback) => ad.fullScreenContentCallback = callback,
            ad.show,
          ),
          onAdFailedToLoad: (_) => finish(DebugAdObservation.failedToLoad),
        ),
      );
    case OraclyDebugAdFormat.rewardedInterstitial:
      await RewardedInterstitialAd.load(
        adUnitId: unit,
        request: const AdRequest(),
        rewardedInterstitialAdLoadCallback: RewardedInterstitialAdLoadCallback(
          onAdLoaded: (ad) => bind(
            ad,
            (callback) => ad.fullScreenContentCallback = callback,
            () => ad.show(onUserEarnedReward: (_, _) => reward = true),
          ),
          onAdFailedToLoad: (_) => finish(DebugAdObservation.failedToLoad),
        ),
      );
    case OraclyDebugAdFormat.appOpen:
      await AppOpenAd.load(
        adUnitId: unit,
        request: const AdRequest(),
        adLoadCallback: AppOpenAdLoadCallback(
          onAdLoaded: (ad) => bind(
            ad,
            (callback) => ad.fullScreenContentCallback = callback,
            ad.show,
          ),
          onAdFailedToLoad: (_) => finish(DebugAdObservation.failedToLoad),
        ),
      );
    case OraclyDebugAdFormat.banner:
    case OraclyDebugAdFormat.native:
      return DebugAdObservation.blocked;
  }
  return done.future.timeout(
    const Duration(minutes: 3),
    onTimeout: () => DebugAdObservation.failedToLoad,
  );
}
