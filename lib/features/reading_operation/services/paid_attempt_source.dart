import 'reading_live_flow.dart';
import '../models/reading_operation_status.dart';

/// Reuses one source id for the same in-flight paid attempt.
class PaidAttemptSource {
  String? _key;
  String? _id;

  String resolve({
    required bool paid,
    required String attemptKey,
    required String fresh,
  }) {
    if (!paid) return fresh;
    if (_key == attemptKey && _id != null) return _id!;
    _key = attemptKey;
    _id = fresh;
    return fresh;
  }

  void note(ReadingLiveState state) {
    final failed = state.snapshot?.status == ReadingOperationStatus.failed;
    if (state.kind == ReadingLiveKind.ready || failed) {
      _key = null;
      _id = null;
    }
  }
}
