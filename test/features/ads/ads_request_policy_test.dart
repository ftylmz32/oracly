import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ads/ads_debug_units.dart';
import 'package:oracly_new/features/ads/ads_request_policy.dart';

void main() {
  test('release has no test unit and a client observation grants nothing', () {
    for (final format in OraclyDebugAdFormat.values) {
      expect(OraclyDebugAdUnits.unit(format, releaseMode: true), isNull);
      expect(
        OraclyDebugAdUnits.unit(format, releaseMode: false),
        startsWith('ca-app-pub-3940256099942544/'),
      );
    }
    for (final observation in DebugAdObservation.values) {
      expect(adsObservationGrantsCredit(observation), isFalse);
    }
  });

  test('premium, a closed gate, and a paid reading block the request', () {
    expect(
      adsRequestAllowed(
        releaseMode: false,
        premium: true,
        canRequestAds: true,
        paidReading: false,
      ),
      isFalse,
    );
    expect(
      adsRequestAllowed(
        releaseMode: false,
        premium: false,
        canRequestAds: false,
        paidReading: false,
      ),
      isFalse,
    );
    expect(
      adsRequestAllowed(
        releaseMode: false,
        premium: false,
        canRequestAds: true,
        paidReading: true,
      ),
      isFalse,
    );
    expect(
      adsRequestAllowed(
        releaseMode: false,
        premium: false,
        canRequestAds: true,
        paidReading: false,
      ),
      isTrue,
    );
  });

  test('app launch source does not load an app-open ad', () {
    for (final path in [
      'lib/app/oracly_app.dart',
      'lib/features/ads/providers/ads_providers.dart',
    ]) {
      final source = File(path).readAsStringSync().toLowerCase();
      expect(source.contains('appopenad'), isFalse, reason: path);
      expect(source.contains('interstitialad'), isFalse, reason: path);
    }
  });
}
