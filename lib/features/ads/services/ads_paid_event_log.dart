/// Records AdMob paid events as observed values only.
/// Never invents profit or cost claims from incomplete data.
library;

import 'package:flutter/foundation.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

abstract final class AdsPaidEventLog {
  AdsPaidEventLog._();

  static void record({
    required String placement,
    required String adUnitId,
    required double valueMicros,
    required PrecisionType precision,
    required String currencyCode,
  }) {
    if (kReleaseMode) return;
    debugPrint(
      '[AdsPaidEvent] placement=$placement '
      'unit=$adUnitId '
      'currency=$currencyCode '
      'micros=$valueMicros '
      'precision=${precision.name}',
    );
  }
}
