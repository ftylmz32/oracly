/// A completion push is only useful if Android can resolve its tap. The
/// backend sets `android.notification.clickAction`; the launcher activity must
/// declare that exact action, or the tap ends in START_INTENT_NOT_RESOLVED and
/// no screen opens (seen on device 2026-11-23, user 10, result code -91).
library;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';

void main() {
  test('the backend click action is declared on MainActivity', () {
    final backend = File(
      'backend/src/reading/reading-notifications.ts',
    ).readAsStringSync();
    final match = RegExp(r"clickAction:\s*'([A-Z_]+)'").firstMatch(backend);
    expect(match, isNotNull, reason: 'backend must set an explicit click action');
    final action = match!.group(1)!;

    final manifest = File(
      'android/app/src/main/AndroidManifest.xml',
    ).readAsStringSync();
    final activity = RegExp(
      r'<activity[^>]*android:name="\.MainActivity"[\s\S]*?</activity>',
    ).firstMatch(manifest)?.group(0);
    expect(activity, isNotNull);

    final filters = RegExp(r'<intent-filter>[\s\S]*?</intent-filter>')
        .allMatches(activity!)
        .map((m) => m.group(0)!)
        .where((f) => f.contains('<action android:name="$action"/>'))
        .toList();
    expect(filters, hasLength(1), reason: '$action must resolve to MainActivity');
    // An implicit intent only matches a filter that accepts DEFAULT.
    expect(filters.single, contains('android.intent.category.DEFAULT'));
  });
}
