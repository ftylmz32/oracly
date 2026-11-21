/// Asks the Mobile Ads SDK itself whether this device and Android user
/// profile will receive test ads. Debug Android only; anything else,
/// including a missing channel or an error, counts as "not a test device".
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';

const _channel = MethodChannel('oracly/ads_test_device');

Future<bool> adsSdkConfirmsTestDevice() async {
  if (kReleaseMode || defaultTargetPlatform != TargetPlatform.android) {
    return false;
  }
  try {
    final confirmed = await _channel.invokeMethod<bool>('isTestDevice') == true;
    debugPrint('[AdsQa] SDK test device confirmed=$confirmed');
    return confirmed;
  } catch (_) {
    debugPrint('[AdsQa] SDK test device confirmed=false (probe unavailable)');
    return false;
  }
}
