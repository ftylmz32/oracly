/// Explicit permission before personal text or images leave the device
/// for a third-party model. Missing means not allowed.
library;

import '../../../core/auth/user_local_data_isolation.dart';
import '../../../core/data/datasources/local_storage.dart';

abstract final class ThirdPartyAiConsent {
  ThirdPartyAiConsent._();

  static const header = 'x-oracly-ai-consent';

  static String keyFor(String ownerUid) => 'settings_third_party_ai_$ownerUid';

  static String? _owner(LocalStorage storage) {
    final owner = storage.getString(UserLocalDataIsolation.ownerKey)?.trim();
    if (owner == null || owner.isEmpty) return null;
    return owner;
  }

  static bool allows(LocalStorage storage) {
    final owner = _owner(storage);
    if (owner == null) return false;
    return storage.getBool(keyFor(owner)) ?? false;
  }

  static Future<bool> save(LocalStorage storage, bool allowed) {
    final owner = _owner(storage);
    if (owner == null) return Future<bool>.value(false);
    return storage.setBool(keyFor(owner), allowed);
  }
}
