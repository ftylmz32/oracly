/// v13 — asks the server for a one-time account deletion code.
///
/// The code lets the person delete this anonymous account on the web after
/// uninstalling the app. It is shown once and never stored on the device or
/// sent anywhere else by the app.
library;

import '../../reading_operation/services/reading_operation_gateway.dart';

enum DeletionCodeFailure { unavailable, busy, rateLimited }

class DeletionCodeResult {
  const DeletionCodeResult.issued(String this.code) : failure = null;
  const DeletionCodeResult.failed(DeletionCodeFailure this.failure)
      : code = null;

  final String? code;
  final DeletionCodeFailure? failure;
}

class AccountDeletionCodeService {
  const AccountDeletionCodeService({
    required this.send,
    required this.deletionAllowed,
  });

  final ReadingOperationSender? send;

  /// D-201 — the same environment decision as in-app deletion
  /// (AccountDeletionServerScope): a code is the first step of a web
  /// deletion on this build's backend, so a build that may not delete there
  /// (internal / staging / unknown) never asks for one. Required: no
  /// fail-open default.
  final bool Function() deletionAllowed;

  static final _shape = RegExp(r'^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){5}$');

  Future<DeletionCodeResult> issue() async {
    final send = this.send;
    if (send == null || !deletionAllowed()) {
      return const DeletionCodeResult.failed(DeletionCodeFailure.unavailable);
    }
    try {
      final response = await send('POST', '/v1/account/deletion-code', {});
      final status = response?.statusCode;
      if (status == 409) {
        return const DeletionCodeResult.failed(DeletionCodeFailure.busy);
      }
      if (status == 429) {
        return const DeletionCodeResult.failed(DeletionCodeFailure.rateLimited);
      }
      final data = response?.json?['data'];
      final code = data is Map ? data['code'] : null;
      if (status == 201 && code is String && _shape.hasMatch(code)) {
        return DeletionCodeResult.issued(code);
      }
    } catch (_) {
      // Falls through to the generic failure; the code is never logged.
    }
    return const DeletionCodeResult.failed(DeletionCodeFailure.unavailable);
  }
}
