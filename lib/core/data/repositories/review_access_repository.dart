/// Local cache for Google Play / App Store reviewer access — never proves
/// entitlement by itself. The server grant is authoritative and is re-checked
/// through `GET /v1/review-access/status` (no code is kept or re-sent).
///
/// What is stored, and why:
/// * [grantedKey] — the UX flag (non-secret);
/// * expiry (secure storage) — so review access stops on time even offline;
/// * [ownerKey] — the account the grant belongs to; another signed-in account
///   never inherits it (account-switch wipes all three as well).
///
/// Deliberately separate from [PremiumRepository]: never touches purchase
/// credentials, the active-plan flag, or the authoritative-verification flag
/// real paid entitlement relies on.
library;

import '../../auth/user_local_data_isolation.dart';
import '../../storage/premium_credential_keys.dart';
import '../../storage/secure_storage.dart';
import '../datasources/local_storage.dart';

class ReviewAccessRepository {
  ReviewAccessRepository(this._storage, {required SecureStorage secureStorage})
      : _secure = secureStorage;

  final LocalStorage _storage;
  final SecureStorage _secure;

  /// Non-secret local flag — never treated as authoritative on its own.
  static const grantedKey = 'or_review_access_granted';

  /// Owner (local-data owner uid) the grant was activated for.
  static const ownerKey = 'or_review_access_owner';

  bool get isGrantedLocally => _storage.getBool(grantedKey) ?? false;

  String? get _currentOwner {
    final owner = _storage.getString(UserLocalDataIsolation.ownerKey)?.trim();
    return owner == null || owner.isEmpty ? null : owner;
  }

  /// False when the grant was recorded for a different account than the one
  /// now signed in. A legacy grant without an owner is decided by the server.
  bool get belongsToCurrentOwner {
    final recorded = _storage.getString(ownerKey);
    if (recorded == null || recorded.isEmpty) return true;
    return recorded == _currentOwner;
  }

  Future<int?> readExpiresAtMs() async {
    final raw = await _secure.read(PremiumCredentialKeys.reviewAccessExpiresAtMs);
    final value = int.tryParse(raw ?? '');
    return value != null && value > 0 ? value : null;
  }

  /// Called only after the server granted access WITH a known expiry. The
  /// expiry is written first and verified to round-trip before the flag is
  /// set — a failed secure write never leaves the flag true without an end.
  /// Returns whether persistence genuinely succeeded.
  Future<bool> markGranted({required int expiresAtMs}) async {
    await _secure.write(
      PremiumCredentialKeys.reviewAccessExpiresAtMs,
      '$expiresAtMs',
    );
    if (await readExpiresAtMs() != expiresAtMs) return false;
    await _secure.delete(PremiumCredentialKeys.reviewAccessCode);
    final owner = _currentOwner;
    if (owner != null) await _storage.setString(ownerKey, owner);
    await _storage.setBool(grantedKey, true);
    return _storage.getBool(grantedKey) ?? false;
  }

  /// Server confirmed the grant again: refresh expiry, bind owner if missing.
  Future<void> confirmActive({required int expiresAtMs}) async {
    await _secure.write(
      PremiumCredentialKeys.reviewAccessExpiresAtMs,
      '$expiresAtMs',
    );
    final recorded = _storage.getString(ownerKey);
    final owner = _currentOwner;
    if ((recorded == null || recorded.isEmpty) && owner != null) {
      await _storage.setString(ownerKey, owner);
    }
  }

  /// Older builds kept the raw code to re-activate; current builds never do.
  Future<void> forgetLegacyCode() =>
      _secure.delete(PremiumCredentialKeys.reviewAccessCode);

  /// Server no longer grants (expired, revoked, disabled, none) or the local
  /// expiry passed — self-healing, no client update. Never touches purchases.
  Future<void> clear() async {
    await _storage.setBool(grantedKey, false);
    await _storage.remove(ownerKey);
    await _secure.delete(PremiumCredentialKeys.reviewAccessExpiresAtMs);
    await _secure.delete(PremiumCredentialKeys.reviewAccessCode);
  }
}
