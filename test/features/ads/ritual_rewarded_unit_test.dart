import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ads/ads_request_policy.dart';
import 'package:oracly_new/features/ads/ritual_rewarded_show.dart';
import 'package:oracly_new/features/ads/ritual_rewarded_unit.dart';
import 'package:oracly_new/features/gems/services/rewarded_ad_config.dart';

void main() {
  const qa = 'ca-app-pub-8094570449180229/1348268811';
  const gems = 'ca-app-pub-8094570449180229/7167622036';

  test('the fortune unit stays off unless a debug Android QA build asks', () {
    const ios = 'ca-app-pub-8094570449180229/5085964155';
    expect(
      RitualRewardedUnit.forWatch(releaseMode: true, qaEnabled: true),
      isNull,
    );
    expect(
      RitualRewardedUnit.forWatch(
        releaseMode: true,
        platform: TargetPlatform.iOS,
        releaseApproved: false,
      ),
      isNull,
    );
    expect(
      RitualRewardedUnit.forWatch(
        releaseMode: true,
        platform: TargetPlatform.iOS,
        releaseApproved: true,
      ),
      ios,
    );
    expect(
      RitualRewardedUnit.forWatch(
        releaseMode: true,
        platform: TargetPlatform.android,
        releaseApproved: true,
      ),
      isNull,
    );
    expect(ios, isNot(qa));
    expect(ios, isNot(gems));
    expect(
      RitualRewardedUnit.forWatch(releaseMode: false, qaEnabled: false),
      'ca-app-pub-3940256099942544/5224354917',
    );
    expect(
      RitualRewardedUnit.forWatch(
        releaseMode: false,
        platform: TargetPlatform.iOS,
        qaEnabled: true,
      ),
      'ca-app-pub-3940256099942544/5224354917',
    );
    expect(
      RitualRewardedUnit.forWatch(
        releaseMode: false,
        qaEnabled: true,
        testDevices: const ['AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'],
      ),
      qa,
    );
    expect(qa, isNot(gems));
    expect(RewardedAdConfig.unitId(platform: TargetPlatform.android, releaseMode: true), isNull);
  });

  test('coffee and palm use the QA switch; other ads and release do not', () {
    final fortune = File(
      'lib/features/fortune_pack/free_access/free_fortune_watch.dart',
    ).readAsStringSync();
    final debugAds = File(
      'lib/features/fortune_pack/entry/qa_test_rewarded_ad_button.dart',
    ).readAsStringSync();
    final gemsConfig = File(
      'lib/features/gems/services/rewarded_ad_config.dart',
    ).readAsStringSync();
    final release = File(
      'android/app/src/release/AndroidManifest.xml',
    ).readAsStringSync();
    final debug = File(
      'android/app/src/debug/AndroidManifest.xml',
    ).readAsStringSync();
    expect(fortune, contains("kind: kind == 'palm' ? 'palm' : 'coffee'"));
    expect(fortune, contains('ritualQaUnit: true'));
    expect(fortune, contains('kReleaseMode'));
    expect(debugAds.contains('ritualQaUnit'), isFalse);
    expect(gemsConfig.contains('1348268811'), isFalse);
    expect(release, contains('tools:node="remove"'));
    expect(debug, contains('\${oraclyAdmobAppId}'));
  });

  test('release without approval never requests the iOS unit', () async {
    var debugCalls = 0;
    final seen = await showFortuneStepAd(
      releaseMode: true,
      platform: TargetPlatform.iOS,
      releaseApproved: false,
      canRequestAds: true,
      premium: false,
      paidReading: false,
      customData: 'signed',
      abandoned: () => false,
      markShowing: () {},
      debugShow: () async {
        debugCalls += 1;
        return DebugAdObservation.rewardSeen;
      },
    );
    expect(seen, DebugAdObservation.blocked);
    expect(debugCalls, 0);
  });

  test('the Android debug sample stays off the fortune gate', () {
    final button = File(
      'lib/features/fortune_pack/entry/qa_test_rewarded_ad_button.dart',
    ).readAsStringSync();
    final sample = File(
      'lib/features/ads/debug/debug_sample_rewarded.dart',
    ).readAsStringSync();
    final fortune = File(
      'lib/features/fortune_pack/free_access/free_fortune_watch.dart',
    ).readAsStringSync();
    expect(button, contains('showAndroidDebugSampleRewarded'));
    expect(button, contains('!diagnostic && ref.read(premiumStatusProvider).isPremium'));
    expect(sample, contains('OraclyDebugAdUnits.androidRewarded'));
    expect(sample, contains('kReleaseMode'));
    expect(sample.contains('setServerSideOptions'), isFalse);
    expect(sample.contains('1348268811'), isFalse);
    expect(sample.contains('7167622036'), isFalse);
    expect(fortune, contains('premium: ref.read(premiumStatusProvider).isPremium'));
    expect(fortune, contains('ritualQaUnit: true'));
  });

  test('the bundled debug env does not make a free account Premium', () {
    final lines = File('.env.example')
        .readAsLinesSync()
        .map((line) => line.trim())
        .where((line) => line.startsWith('ORACLY_DEV_PREMIUM='))
        .toList();
    expect(lines, ['ORACLY_DEV_PREMIUM=false']);
  });

  test('QA switch without a test device id never requests the real unit', () {
    expect(
      RitualRewardedUnit.forWatch(
        releaseMode: false,
        qaEnabled: true,
        testDevices: const [],
      ),
      isNull,
    );
    // This test run passes no define: the real unit stays closed.
    expect(RitualRewardedUnit.testDeviceIds, isEmpty);
    expect(
      RitualRewardedUnit.forWatch(releaseMode: false, qaEnabled: true),
      isNull,
    );
  });

  test('test device ids come from a local define and must be SDK hashes', () {
    expect(
      RitualRewardedUnit.parseTestDeviceIds(
        ' aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa ,bad,,'
        'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA,BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
      ),
      ['AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'],
    );
    expect(RitualRewardedUnit.parseTestDeviceIds(''), isEmpty);
    final unit = File('lib/features/ads/ritual_rewarded_unit.dart').readAsStringSync();
    expect(unit, contains("'ORACLY_ADMOB_TEST_DEVICE_IDS'"));
    expect(RegExp(r"'[A-F0-9]{32}'").hasMatch(unit), isFalse);
    final port = File(
      'lib/features/ads/services/google_mobile_ads_port.dart',
    ).readAsStringSync();
    expect(port, contains('!kReleaseMode'));
    expect(port, contains('RitualRewardedUnit.qaEnabled'));
    expect(port, contains('testDeviceIds: testDevices'));
    expect(
      port.indexOf('updateRequestConfiguration'),
      lessThan(port.indexOf('MobileAds.instance.initialize()')),
    );
    expect(port.contains('1348268811'), isFalse);
  });

  test('the real unit waits for the SDK test device check; release has none', () {
    final show = File(
      'lib/features/ads/debug/debug_fullscreen_show.dart',
    ).readAsStringSync();
    final guard = show.indexOf('adsSdkConfirmsTestDevice()');
    expect(guard, greaterThan(0));
    expect(guard, lessThan(show.indexOf('RewardedAd.load(')));
    expect(show, contains('unit == RitualRewardedUnit.androidQa'));
    final debugProbe = File(
      'android/app/src/debug/kotlin/app/oracly/AdsTestDeviceProbe.kt',
    ).readAsStringSync();
    final releaseProbe = File(
      'android/app/src/release/kotlin/app/oracly/AdsTestDeviceProbe.kt',
    ).readAsStringSync();
    expect(debugProbe, contains('isTestDevice('));
    expect(releaseProbe.contains('MethodChannel'), isFalse);
    expect(releaseProbe.contains('AdRequest'), isFalse);
  });
}
