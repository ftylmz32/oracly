import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_providers.dart';

void main() {
  tearDown(() {
    debugDefaultTargetPlatformOverride = null;
    AppConfig.reset();
  });

  test('production is default-off and opens only with explicit flag', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.iOS;
    await AppConfig.initialize(
      EnvironmentConfig.fromEnv({'APP_ENV': 'production'}),
    );

    expect(energyLiveBuild(), isFalse);
    expect(energyLiveBuild(productionEnergyEnabled: false), isFalse);
    expect(energyLiveBuild(productionEnergyEnabled: true), isTrue);
  });

  test('Play QA remains enabled without production flag', () async {
    debugDefaultTargetPlatformOverride = TargetPlatform.android;
    await AppConfig.initialize(
      EnvironmentConfig.fromEnv({'APP_ENV': 'qa'}),
    );

    expect(energyLiveBuild(), isTrue);
    expect(energyLiveBuild(productionEnergyEnabled: false), isTrue);
  });
}
