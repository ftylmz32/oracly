/// Explicit permission before personal text or images leave the device
/// for a third-party model. Missing means not allowed.
///
/// D-225: consent counts only for the consent text this binary shows
/// ([aiConsentTextVersion]). A legacy bool-only "true" (no stored version)
/// or a different version reads as "not allowed" — the person must turn the
/// toggle on again; nothing upgrades it silently.
library;

import '../../../core/auth/user_local_data_isolation.dart';
import '../../../core/data/datasources/local_storage.dart';
import 'ai_consent_sync.dart' show aiConsentTextVersion;

abstract final class ThirdPartyAiConsent {
  ThirdPartyAiConsent._();

  static const header = 'x-oracly-ai-consent';

  static String keyFor(String ownerUid) => 'settings_third_party_ai_$ownerUid';

  /// Text version the person accepted, stored only by a real toggle action.
  static String versionKeyFor(String ownerUid) =>
      'settings_third_party_ai_version_$ownerUid';

  static String? _owner(LocalStorage storage) {
    final owner = storage.getString(UserLocalDataIsolation.ownerKey)?.trim();
    if (owner == null || owner.isEmpty) return null;
    return owner;
  }

  static bool allows(LocalStorage storage) {
    final owner = _owner(storage);
    if (owner == null) return false;
    if (storage.getBool(keyFor(owner)) != true) return false;
    return storage.getString(versionKeyFor(owner)) == aiConsentTextVersion;
  }

  /// Call only from a real user action on the consent toggle.
  static Future<bool> save(LocalStorage storage, bool allowed) async {
    final owner = _owner(storage);
    if (owner == null) return false;
    if (!allowed) {
      await storage.remove(versionKeyFor(owner));
      return storage.setBool(keyFor(owner), false);
    }
    final versioned = await storage.setString(
      versionKeyFor(owner),
      aiConsentTextVersion,
    );
    return versioned && await storage.setBool(keyFor(owner), true);
  }
}
