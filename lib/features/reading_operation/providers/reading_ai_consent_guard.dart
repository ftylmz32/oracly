/// Stops a new reading upload when third-party model consent is absent.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/providers/backend_providers.dart';
import '../../privacy/services/third_party_ai_consent.dart';
import '../services/reading_operation_gateway.dart';

ReadingOperationSender guardThirdPartyAiSend(
  Ref ref,
  ReadingOperationSender send,
) {
  return (method, path, body) async {
    final shares = method == 'POST' &&
        (path == '/v1/reading-operations' ||
            path == '/v1/reading-operations/paid' ||
            path.endsWith('/staged-image') ||
            path.endsWith('/input'));
    if (shares &&
        !ThirdPartyAiConsent.allows(ref.read(localStorageProvider))) {
      return const ReadingOperationWire(
        statusCode: 403,
        json: {'reason': 'ai_consent_required'},
      );
    }
    return send(method, path, body);
  };
}
