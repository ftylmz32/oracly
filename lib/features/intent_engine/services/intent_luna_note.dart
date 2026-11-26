/// Optional Luna context. Read only when a chat turn is sent.
library;

import '../../../core/data/datasources/local_storage.dart';
import '../copy/intent_copy.dart';
import 'intent_store.dart';

abstract final class IntentLunaNote {
  IntentLunaNote._();

  /// Null unless the user has an active, shared intention.
  static String? forStorage(LocalStorage storage) {
    final snapshot = IntentStore(storage).load();
    final intent = snapshot.intent;
    if (!snapshot.isSelected || intent == null) return null;
    return IntentCopy.lunaNote(intent);
  }
}
