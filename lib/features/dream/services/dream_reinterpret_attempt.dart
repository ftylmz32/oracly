/// D-226 — one request identity per user "Interpret again" attempt.
///
/// Without a bound attempt the Dream Idempotency-Key is content-only
/// (`dream-<digest>`), so a second reinterpret of an unchanged dream claims
/// the server replay slot of the previous answer instead of a new reading.
/// A fresh attempt id is minted for each new reinterpret; retrying a FAILED
/// reinterpret reuses it, and transport retries inside one attempt reuse it
/// too, so a lost response is replayed rather than generated twice.
/// No Gem operation is created here: it only scopes the request key.
library;

import '../../gems/services/paid_ai_operation_binder.dart';
import '../../gems/services/paid_ai_operation_id.dart';

class DreamReinterpretAttempt {
  String? _id;

  /// The attempt id currently in use (null before the first reinterpret).
  String? get currentId => _id;

  Future<T> run<T>(Future<T> Function() body, {required bool retry}) {
    final existing = _id;
    final id = retry && existing != null
        ? existing
        : _id = PaidAiOperationId.create('dream');
    return PaidAiOperationBinder.runWithKey(id, body);
  }
}
