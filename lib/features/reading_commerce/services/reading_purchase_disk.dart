import 'package:shared_preferences/shared_preferences.dart';

import 'reading_purchase_models.dart';

/// One list per account uid. The pre-D-205 list had no owner: it is only
/// counted ([ownerless]), never verified for anyone and never deleted.
class DiskReadingPurchases implements ReadingPurchaseMemory {
  static const legacyKey = 'reading_commerce_unfinished_v1';

  static String keyFor(String uid) => '$legacyKey.$uid';

  @override
  Future<List<ReadingPurchaseUpdate>> load(String uid) async {
    final prefs = await _prefs();
    if (prefs == null || uid.trim().isEmpty) return const [];
    return _read(prefs, keyFor(uid.trim()));
  }

  @override
  Future<void> save(String uid, ReadingPurchaseUpdate purchase) async {
    final prefs = await _prefs();
    if (prefs == null || uid.trim().isEmpty) return;
    final key = keyFor(uid.trim());
    final next = [
      ..._read(prefs, key).where((item) => item.token != purchase.token),
      purchase,
    ];
    await prefs.setStringList(key, next.map(_encode).toList());
  }

  @override
  Future<void> remove(String uid, String token) async {
    final prefs = await _prefs();
    if (prefs == null || uid.trim().isEmpty) return;
    final key = keyFor(uid.trim());
    final next = _read(prefs, key).where((item) => item.token != token);
    await prefs.setStringList(key, next.map(_encode).toList());
  }

  @override
  Future<int> ownerless() async {
    final prefs = await _prefs();
    if (prefs == null) return 0;
    return _read(prefs, legacyKey).length;
  }

  /// D-206 intents, one list per uid. Removed only by a store result.
  static const intentKey = 'reading_commerce_intent_v1';

  static String intentKeyFor(String uid) => '$intentKey.$uid';

  @override
  Future<List<ReadingPurchaseIntent>> intents(String uid) async {
    final prefs = await _prefs();
    if (prefs == null || uid.trim().isEmpty) return const [];
    return _readIntents(prefs, intentKeyFor(uid.trim()));
  }

  @override
  Future<bool> saveIntent(String uid, ReadingPurchaseIntent intent) async {
    final prefs = await _prefs();
    if (prefs == null || uid.trim().isEmpty) return false;
    final key = intentKeyFor(uid.trim());
    final next = [..._readIntents(prefs, key), intent];
    try {
      return await prefs.setStringList(key, next.map((i) => i.encode()).toList());
    } catch (_) {
      return false;
    }
  }

  @override
  Future<void> removeIntent(String uid, String intentId) async {
    final prefs = await _prefs();
    if (prefs == null || uid.trim().isEmpty) return;
    final key = intentKeyFor(uid.trim());
    final next = _readIntents(prefs, key).where((i) => i.intentId != intentId);
    await prefs.setStringList(key, next.map((i) => i.encode()).toList());
  }

  /// D-207: is [token] already kept by some list on this device (any uid,
  /// or the ownerless legacy list)? Such an event already has a place.
  static bool holds(SharedPreferences prefs, String token) => prefs
      .getKeys()
      .where((key) => key == legacyKey || key.startsWith('$legacyKey.'))
      .any((key) => _read(prefs, key).any((item) => item.token == token));

  static List<ReadingPurchaseIntent> _readIntents(SharedPreferences prefs, String key) =>
      (prefs.getStringList(key) ?? const [])
          .map(ReadingPurchaseIntent.decode)
          .whereType<ReadingPurchaseIntent>()
          .toList();

  Future<SharedPreferences?> _prefs() async {
    try {
      return await SharedPreferences.getInstance();
    } catch (_) {
      return null;
    }
  }

  static List<ReadingPurchaseUpdate> _read(SharedPreferences prefs, String key) {
    return (prefs.getStringList(key) ?? const [])
        .map(_decode)
        .whereType<ReadingPurchaseUpdate>()
        .toList();
  }

  static String _encode(ReadingPurchaseUpdate purchase) =>
      '${purchase.status.name}\u0000${purchase.productId}\u0000${purchase.purchaseId}\u0000${purchase.token}';

  static ReadingPurchaseUpdate? _decode(String raw) {
    final parts = raw.split('\u0000');
    if (parts.length != 4) return null;
    final status = ReadingPurchaseStatus.values.where((item) => item.name == parts[0]);
    if (status.isEmpty) return null;
    return ReadingPurchaseUpdate(
      status: status.first,
      productId: parts[1],
      purchaseId: parts[2],
      token: parts[3],
    );
  }
}
