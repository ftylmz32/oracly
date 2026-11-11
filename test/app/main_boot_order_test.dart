/// Boot order — OraclyApp's first frame reads API endpoints through
/// AppConfig, so main() must initialize AppConfig before runApp. Without it
/// the root provider can stay errored and the app never leaves a blank root.
library;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';

void main() {
  test('main initializes AppConfig before the first runApp', () {
    final src = File('lib/main.dart')
        .readAsStringSync()
        .replaceAll('\r\n', '\n');
    final mainBody = src.substring(src.indexOf('void main()'));
    final init = mainBody.indexOf('AppConfig.initialize()');
    final firstRunApp = mainBody.indexOf('runApp(');
    expect(init, greaterThan(-1));
    expect(firstRunApp, greaterThan(-1));
    expect(init, lessThan(firstRunApp));
  });

  test('the boot-time config read is pure and never throws', () async {
    AppConfig.reset();
    addTearDown(AppConfig.reset);
    expect(() => AppConfig.instance, throwsStateError);
    expect(EnvironmentConfig.fromEnv, returnsNormally);
    await AppConfig.initialize();
    expect(AppConfig.isInitialized, isTrue);
  });
}
