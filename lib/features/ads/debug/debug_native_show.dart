/// Debug-only native template. No factory, no credit, hidden in release.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../ads_debug_units.dart';
import '../ads_request_policy.dart';

Future<DebugAdObservation> showDebugNativeAd({
  required bool canRequestAds,
  required bool premium,
  required bool paidReading,
  required bool Function() abandoned,
  required void Function(NativeAd ad) onVisible,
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
  final unit = OraclyDebugAdUnits.unit(
    OraclyDebugAdFormat.native,
    releaseMode: false,
  );
  if (unit == null) return DebugAdObservation.blocked;
  final done = Completer<DebugAdObservation>();
  void finish(DebugAdObservation value) {
    if (!done.isCompleted) done.complete(value);
  }

  final ad = NativeAd(
    adUnitId: unit,
    listener: NativeAdListener(
      onAdLoaded: (loaded) {
        if (abandoned()) {
          loaded.dispose();
          finish(DebugAdObservation.interrupted);
          return;
        }
        onVisible(loaded as NativeAd);
        finish(DebugAdObservation.visible);
      },
      onAdFailedToLoad: (failed, _) {
        failed.dispose();
        finish(DebugAdObservation.failedToLoad);
      },
    ),
    request: const AdRequest(),
    nativeTemplateStyle: NativeTemplateStyle(templateType: TemplateType.small),
  );
  await ad.load();
  return done.future.timeout(
    const Duration(seconds: 20),
    onTimeout: () {
      ad.dispose();
      return DebugAdObservation.failedToLoad;
    },
  );
}
