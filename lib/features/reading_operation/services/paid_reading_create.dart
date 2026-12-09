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
    if (mode == PaidFortuneCreateMode.held) {
      // A held operation is pending: no create is sent. The code lets the
      // caller show "cannot start right now" instead of a connection error.
      return Future.value(const ReadingOperationChannelResult.transport(
        'fortune_held',
        backendCode: 'fortune_held',
      ));
    }
    if (mode != PaidFortuneCreateMode.required) {
      return Future.value(const ReadingOperationChannelResult.transport(
        'fortune_access_unverified',
      ));
    }
    return operations
        .createPaid(
          readingType: readingType,
          sourceRequestId: sourceRequestId,
          language: language,
          intention: intention,
          coffeeInputContract: coffeeInputContract,
          coffeeCaptureContract: coffeeCaptureContract,
        )
        .then((paid) {
          if (!_movedToStandardCreate(readingType, paid)) return paid;
          // K10: coffee spend now lives on the standard create. The SAME
          // sourceRequestId (idempotent) goes there exactly once; any answer,
          // including another refusal, is final for this tap.
          return operations.create(
            readingType: readingType,
            sourceRequestId: sourceRequestId,
            language: language,
            intention: intention,
            coffeeInputContract: coffeeInputContract,
            coffeeCaptureContract: coffeeCaptureContract,
          );
        });
  }

  bool _movedToStandardCreate(
    ReadingType readingType,
    ReadingOperationChannelResult paid,
  ) =>
      readingType == ReadingType.coffee &&
      paid.httpStatus == 409 &&
      paid.backendCode == 'use_standard_create';
}
