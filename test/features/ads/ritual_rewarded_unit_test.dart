import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ads/ritual_rewarded_unit.dart';
import 'package:oracly_new/features/gems/services/rewarded_ad_config.dart';

void main() {
  const qa = 'ca-app-pub-8094570449180229/1348268811';
  const gems = 'ca-app-pub-8094570449180229/7167622036';

  test('the fortune unit stays off unless a debug Android QA build asks', () {
    expect(
      RitualRewardedUnit.forWatch(releaseMode: true, qaEnabled: true),
      isNull,
    );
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
      RitualRewardedUnit.forWatch(releaseMode: false, qaEnabled: true),
      qa,
    );
    expect(qa, isNot(gems));
    expect(RewardedAdConfig.unitId(platform: TargetPlatform.android, releaseMode: true), isNull);
  });

  test('coffee and palm use the QA switch; other ads and release do not', () {
    final fortune = File(
      'lib/features/fortune_pack/free_access/free_fortune_access_screen.dart',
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
    expect(fortune, contains("kind: widget.kind == 'palm' ? 'palm' : 'coffee'"));
    expect(fortune, contains('ritualQaUnit: true'));
    expect(fortune, contains('kReleaseMode'));
    expect(debugAds.contains('ritualQaUnit'), isFalse);
    expect(gemsConfig.contains('1348268811'), isFalse);
    expect(release, contains('tools:node="remove"'));
    expect(debug, contains('\${oraclyAdmobAppId}'));
  });

  test('the bundled debug env does not make a free account Premium', () {
    final lines = File('.env.example')
        .readAsLinesSync()
        .map((line) => line.trim())
        .where((line) => line.startsWith('ORACLY_DEV_PREMIUM='))
        .toList();
    expect(lines, ['ORACLY_DEV_PREMIUM=false']);
  });
}
