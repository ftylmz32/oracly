/// Stops a new reading upload when third-party model consent is absent.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/user_local_data_isolation.dart';
import '../../../core/data/datasources/local_storage.dart';
import '../../../core/providers/backend_providers.dart';
import '../../privacy/services/third_party_ai_consent.dart';
import '../services/reading_create_rejection.dart';
import '../services/reading_operation_gateway.dart';

/// Same envelope the backend returns, so gateways read `error.code`.
const aiConsentRequiredWire = ReadingOperationWire(
  statusCode: 403,
  json: {
    'success': false,
    'error': {'code': aiConsentRequiredCode},
  },
);

/// POSTs that carry the person's text or images toward a third-party model.
/// Wallet, push and purchase routes share the sender and are never matched.
bool sharesWithThirdPartyAi(String method, String path) {
  if (method != 'POST') return false;
  if (path == '/v1/reading-operations' ||
      path == '/v1/reading-operations/paid') {
    return true;
  }
  return path.startsWith('/v1/reading-operations/') &&
      (path.endsWith('/staged-image') ||
          path.endsWith('/input') ||
          path.endsWith('/claim'));
}

/// Consent counts only for the local owner [ownerId] the sender is bound to.
bool ownerAllowsThirdPartyAi(LocalStorage storage, String? ownerId) {
  final local = storage.getString(UserLocalDataIsolation.ownerKey)?.trim();
  return ownerId != null &&
      local == ownerId &&
      ThirdPartyAiConsent.allows(storage);
}

ReadingOperationSender guardThirdPartyAiSend(
  Ref ref,
  ReadingOperationSender send,
) {
  return (method, path, body) async {
    if (sharesWithThirdPartyAi(method, path) &&
        !ThirdPartyAiConsent.allows(ref.read(localStorageProvider))) {
      return aiConsentRequiredWire;
    }
    return send(method, path, body);
  };
}
