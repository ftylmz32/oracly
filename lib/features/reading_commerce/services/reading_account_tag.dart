/// D-209 — server-issued account tag for a reading-credit purchase.
/// Same contract as Premium and the fortune pack: the server derives the
/// tag from the authenticated uid (SHA-256 of the uid); the client
/// sends no uid and cannot ask for another account's tag. A tag is accepted
/// only when it equals this device's derivation of the signed-in uid; a
/// locally derived tag alone is never a source. A tag is not proof of
/// payment: the server still checks ownership and catalog on verify.
library;

import '../../fortune_pack/account/fortune_account_tag.dart';
import '../../reading_operation/services/reading_operation_gateway.dart';

/// Where the server-issued tag comes from; kept behind this seam so only the
/// endpoint changes if the server moves it.
abstract class ReadingAccountTagIssuer {
  /// The Android tag the server issued for the caller; null: none.
  Future<String?> androidTag();
}

class ServerReadingAccountTag implements ReadingAccountTagIssuer {
  ServerReadingAccountTag(this.send, {this.path = defaultPath});

  /// The reading-credit endpoint (same auth and App Check as the other
  /// reading-entitlements calls). No uid is sent; the server reads it from
  /// the ID token.
  static const defaultPath = '/v1/reading-entitlements/account-tag';

  final ReadingOperationSender? Function() send;
  final String path;

  @override
  Future<String?> androidTag() async {
    final tag = (await _ready())?['androidTag'];
    return tag is String && isAndroidAccountTag(tag) ? tag.trim() : null;
  }

  /// D-211 — the server-issued StoreKit 2 appAccountToken (UUID) for the
  /// caller; same reply as [androidTag]. Null: none or not a UUID.
  Future<String?> appleAccountToken() async {
    final token = (await _ready())?['appleAccountToken'];
    return token is String && isAppleAccountToken(token) ? token.trim() : null;
  }

  Future<Map<dynamic, dynamic>?> _ready() async {
    final sender = send();
    if (sender == null) return null;
    final wire = await sender('GET', path, null);
    if (wire == null || wire.statusCode != 200) return null;
    final body = wire.json?['data'];
    // rejected (commerce_closed / account_unbound) or a bad reply: no tag.
    return body is Map && body['status'] == 'ready' ? body : null;
  }
}

/// D-211 — backend-first gate for new iOS reading purchases. A code
/// constant, not remote config: it opens only by a reviewed code change
/// after the server's appAccountToken check (iOS verify:
/// account_mismatch / account_unverified) is confirmed live. Closed: no
/// Apple token is given to the buyer, so no iOS store opens.
const bool kReadingIosOwnershipServerReady = false;

/// The Apple token source for the buyer; null while the gate is closed.
Future<String?> Function()? readingAppleTokenSource(
  ReadingAppleAccountTokens tokens, {
  bool serverReady = kReadingIosOwnershipServerReady,
}) => serverReady ? tokens.confirmed : null;

/// The server-issued Apple token of the signed-in account. Unlike the
/// Android tag it cannot be derived on the device, so only the server's
/// UUID is used; cached per uid and never handed to another account.
class ReadingAppleAccountTokens {
  ReadingAppleAccountTokens({required this.issue, required this.currentUid});

  final Future<String?> Function() issue;
  final String? Function() currentUid;
  final Map<String, String> _confirmed = {};

  Future<String?> confirmed() async {
    final uid = currentUid()?.trim() ?? '';
    if (uid.isEmpty) return null;
    final known = _confirmed[uid];
    if (known != null) return known;
    final String? issued;
    try {
      issued = await issue();
    } catch (_) {
      return null;
    }
    // The account may have changed while the server answered.
    if (issued == null || !isAppleAccountToken(issued)) return null;
    if ((currentUid()?.trim() ?? '') != uid) return null;
    return _confirmed[uid] = issued.trim();
  }
}

/// The tag of the signed-in account, confirmed by server and device.
class ReadingAccountTags {
  ReadingAccountTags({required this.issuer, required this.currentUid});

  final ReadingAccountTagIssuer issuer;
  final String? Function() currentUid;
  final Map<String, String> _confirmed = {};

  /// Null: no confirmed tag (no account, server gave none, or a mismatch);
  /// then no purchase may start and no event is linked by tag.
  Future<String?> confirmed() async {
    final uid = currentUid()?.trim() ?? '';
    final local = androidObfuscatedAccountId(uid);
    if (local == null) return null;
    final known = _confirmed[uid];
    if (known != null) return known;
    final String? issued;
    try {
      issued = await issuer.androidTag();
    } catch (_) {
      return null;
    }
    // The account may have changed while the server answered.
    if (issued != local || (currentUid()?.trim() ?? '') != uid) return null;
    return _confirmed[uid] = local;
  }
}
