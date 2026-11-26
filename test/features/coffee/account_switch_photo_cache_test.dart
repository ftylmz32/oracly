import 'dart:io';

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/app/providers/app_providers.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/coffee/providers/coffee_providers.dart';
import 'package:oracly_new/features/coffee/services/coffee_image_validator.dart';
import 'package:oracly_new/features/palm/providers/palm_providers.dart';
import 'package:oracly_new/features/palm/services/palm_image_validator.dart';

void main() {
  test('an account switch drops the previous photo decision', () async {
    final epoch = UserLocalDataIsolation.accountSwitchEpoch;
    final started = epoch.value;
    final dir = await Directory.systemTemp.createTemp('oracly-switch-');
    final container = ProviderContainer(
      overrides: [
        localStorageProvider.overrideWithValue(LocalStorage.ephemeral()),
      ],
    );
    try {
      final coffee = File('${dir.path}/cup.bin');
      final palm = File('${dir.path}/hand.bin');
      final bytes = List<int>.filled(20 * 1024, 7);
      await coffee.writeAsBytes(bytes);
      await palm.writeAsBytes(bytes);
      CoffeeImageValidator.debugDecodeCount = 0;
      PalmImageValidator.debugDecodeCount = 0;
      await CoffeeImageValidator.validate(coffee.path);
      await PalmImageValidator.validate(palm.path);

      container.read(coffeeReadingStoreProvider);
      container.read(palmReadingStoreProvider);
      await CoffeeImageValidator.validate(coffee.path);
      await PalmImageValidator.validate(palm.path);
      expect(CoffeeImageValidator.debugDecodeCount, 2);
      expect(PalmImageValidator.debugDecodeCount, 2);

      epoch.value = started + 1;
      container.read(coffeeReadingStoreProvider);
      container.read(palmReadingStoreProvider);
      await CoffeeImageValidator.validate(coffee.path);
      await PalmImageValidator.validate(palm.path);
      expect(CoffeeImageValidator.debugDecodeCount, 3);
      expect(PalmImageValidator.debugDecodeCount, 3);
    } finally {
      epoch.value = started;
      container.dispose();
      await dir.delete(recursive: true);
    }
  });
}
