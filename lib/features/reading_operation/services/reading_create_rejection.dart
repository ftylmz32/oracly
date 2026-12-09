/// K10: sorts a refused create into the screens that already exist.
/// Unknown codes stay the general retry; nothing here offers a purchase.
library;

import '../models/reading_failure_code.dart';
import '../models/reading_operation_snapshot.dart';
import '../models/reading_operation_status.dart';

enum ReadingCreateRejection {
  /// No spend source or not enough energy: the existing credit route.
  creditRequired,

  /// Refused for now (budget ceiling, create contract, closed account, no
  /// server configuration, or a held operation so no create was sent): the
  /// existing "cannot start right now" line, no purchase prompt.
  unavailable,

  /// Transport failure or an unknown answer: the existing general retry.
  retryable,

  /// Third-party AI consent is off: nothing was sent or spent. The existing
  /// consent line and Privacy link; a new send needs the person's own tap.
  aiConsentRequired,
}

/// Backend (and client guard) refusal when third-party AI consent is off.
const aiConsentRequiredCode = 'ai_consent_required';

const _creditCodes = {'reading_entitlement_required', 'credit_required'};

const _unavailableCodes = {
  'spend_guard',
  'coffee_v3_required',
  'use_standard_create',
  'forbidden',
  // Route-level admission refusal (503): never a transport retry.
  'no_configuration',
  // Local: a held operation exists, so no create was sent at all.
  'fortune_held',
};

ReadingCreateRejection classifyReadingCreateRejection({
  int? httpStatus,
  String? backendCode,
}) {
  if (backendCode == aiConsentRequiredCode) {
    return ReadingCreateRejection.aiConsentRequired;
  }
  if (_creditCodes.contains(backendCode)) {
    return ReadingCreateRejection.creditRequired;
  }
  if (_unavailableCodes.contains(backendCode) || httpStatus == 400) {
    return ReadingCreateRejection.unavailable;
  }
  return ReadingCreateRejection.retryable;
}

/// The create answered with an operation that already failed for want of
/// credit: nothing is pending, nothing was spent.
bool readingCreatedWithoutCredit(ReadingOperationSnapshot snapshot) =>
    snapshot.status == ReadingOperationStatus.failed &&
    snapshot.failureCode.isEntitlementDenial;
