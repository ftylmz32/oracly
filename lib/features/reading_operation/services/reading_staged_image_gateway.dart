import 'dart:convert';

import 'reading_create_rejection.dart';
import 'reading_operation_gateway.dart';

enum ReadingStageOutcome { staged, aiConsentRequired, failed }

class ReadingStagedImageGateway {
  ReadingStagedImageGateway(this._send);

  final ReadingOperationSender _send;

  Future<bool> stage({
    required String operationId,
    required List<int> bytes,
    required String mimeType,
    String? handSide,
    String? slot,
  }) async =>
      await stageOutcome(
        operationId: operationId,
        bytes: bytes,
        mimeType: mimeType,
        handSide: handSide,
        slot: slot,
      ) ==
      ReadingStageOutcome.staged;

  /// Same call as [stage], telling a consent refusal apart from a failure.
  Future<ReadingStageOutcome> stageOutcome({
    required String operationId,
    required List<int> bytes,
    required String mimeType,
    String? handSide,
    String? slot,
  }) async {
    final wire = await _send(
      'POST',
      '/v1/reading-operations/$operationId/staged-image',
      <String, Object>{
        'mimeType': mimeType,
        'imageBase64': base64Encode(bytes),
        'handSide': ?handSide,
        'slot': ?slot,
      },
    );
    final data = wire?.json?['data'];
    if (wire?.statusCode == 200 && data is Map && data['staged'] == true) {
      return ReadingStageOutcome.staged;
    }
    final error = wire?.json?['error'];
    if (error is Map && error['code'] == aiConsentRequiredCode) {
      return ReadingStageOutcome.aiConsentRequired;
    }
    return ReadingStageOutcome.failed;
  }
}
