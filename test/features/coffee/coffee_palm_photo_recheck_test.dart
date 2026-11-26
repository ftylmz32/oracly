import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/coffee/services/coffee_image_validator.dart';
import 'package:oracly_new/features/palm/services/palm_image_validator.dart';

void main() {
  test('a same-size replacement is inspected again', () async {
    final dir = await Directory.systemTemp.createTemp('oracly-photo-');
    try {
      final coffee = File('${dir.path}/cup.bin');
      final palm = File('${dir.path}/hand.bin');
      final first = List<int>.filled(20 * 1024, 1);
      final second = List<int>.filled(20 * 1024, 2);
      await coffee.writeAsBytes(first);
      await palm.writeAsBytes(first);

      CoffeeImageValidator.debugDecodeCount = 0;
      PalmImageValidator.debugDecodeCount = 0;
      await CoffeeImageValidator.validate(coffee.path);
      await PalmImageValidator.validate(palm.path);
      expect(CoffeeImageValidator.debugDecodeCount, 1);
      expect(PalmImageValidator.debugDecodeCount, 1);

      await coffee.writeAsBytes(second);
      await palm.writeAsBytes(second);
      await coffee.setLastModified(
        DateTime.now().add(const Duration(seconds: 2)),
      );
      await palm.setLastModified(
        DateTime.now().add(const Duration(seconds: 2)),
      );
      await CoffeeImageValidator.validate(coffee.path);
      await PalmImageValidator.validate(palm.path);
      expect(CoffeeImageValidator.debugDecodeCount, 2);
      expect(PalmImageValidator.debugDecodeCount, 2);
    } finally {
      await dir.delete(recursive: true);
    }
  });
}
