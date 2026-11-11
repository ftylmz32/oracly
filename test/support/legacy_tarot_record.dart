/// A Tarot reading an OLDER build already paid for (20 Gems, settled).
/// Since 2026-11-10 new readings never create such a record, but existing
/// devices still carry them — their recovery / emergency-fallback semantics
/// must keep working without any new debit.
library;

import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/features/gems/data/paid_ai_operation_store.dart';
import 'package:oracly_new/features/gems/models/paid_ai_operation.dart';
import 'package:oracly_new/features/gems/services/paid_ai_operation_id.dart';

Future<void> seedLegacySettledTarot(
  LocalStorage storage,
  String sessionId, {
  PaidAiOperationStatus status = PaidAiOperationStatus.settled,
}) {
  return PaidAiOperationStore(storage).upsert(
    PaidAiOperation(
      id: PaidAiOperationId.fromExisting('tarot', sessionId),
      feature: PaidAiFeature.tarot,
      ledgerKey: 'tarot_gem_charged_sessions',
      reason: 'tarot',
      cost: 20,
      status: status,
      createdAtMs: DateTime.utc(2026, 11, 1).millisecondsSinceEpoch,
    ),
  );
}
