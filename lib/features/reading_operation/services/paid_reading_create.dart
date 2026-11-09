/// Chooses the create URL. Paid mode never falls back to a free reading.
library;

import '../models/reading_operation_snapshot.dart';
import '../models/reading_operation_status.dart';
import '../../fortune_pack/entry/paid_fortune_create_mode.dart';
import 'reading_operation_gateway.dart';

class PaidReadingCreate {
  const PaidReadingCreate();

  Future<ReadingOperationChannelResult> start({
    required ReadingOperationGateway operations,
    required PaidFortuneCreateMode mode,
    required ReadingType readingType,
    required String sourceRequestId,
    required String language,
    String? executionMode,
    String? intention,
    String? coffeeInputContract,
    String? coffeeCaptureContract,
  }) {
    final personal = readingType == ReadingType.coffee || readingType == ReadingType.palm;
    if (!personal || mode == PaidFortuneCreateMode.off) {
      return operations.create(
        readingType: readingType,
        sourceRequestId: sourceRequestId,
        language: language,
        executionMode: executionMode,
        intention: intention,
        coffeeInputContract: coffeeInputContract,
        coffeeCaptureContract: coffeeCaptureContract,
      );
    }
    if (mode != PaidFortuneCreateMode.required) {
      return Future.value(ReadingOperationChannelResult.transport(
        mode == PaidFortuneCreateMode.held ? 'fortune_held' : 'fortune_access_unverified',
      ));
    }
    return operations.createPaid(
      readingType: readingType,
      sourceRequestId: sourceRequestId,
      language: language,
      intention: intention,
      coffeeInputContract: coffeeInputContract,
      coffeeCaptureContract: coffeeCaptureContract,
    );
  }
}
