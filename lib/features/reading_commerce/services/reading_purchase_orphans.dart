/// D-207 — store events whose owner nothing on this device proves (no intent
/// of the signed-in account, no record under any uid). Kept on disk with no
/// account id: never verified, never finished at the store, never linked to
/// whoever is signed in. Only a fitting intent of an account may claim one.
library;

import 'package:shared_preferences/shared_preferences.dart';

import 'reading_purchase_disk.dart';
import 'reading_purchase_models.dart';

/// The store event and when this app received it.
typedef ReadingOrphan = (ReadingPurchaseUpdate, DateTime);

abstract class ReadingOrphanStore {
  Future<List<ReadingOrphan>> all();

  /// [update] has no provable owner. Paid / pending: kept, unless a list on
  /// this device already holds its token. A store refusal drops the token
  /// only while it is unpaid (D-208: a cancel never removes a paid one).
  Future<void> note(ReadingPurchaseUpdate update, DateTime arrivedAt);

  /// Claimed by a proven owner.
  Future<void> remove(String token);

  static bool keeps(ReadingPurchaseUpdate update) =>
      update.token.trim().isNotEmpty &&
      (update.status == ReadingPurchaseStatus.pending ||
          update.status == ReadingPurchaseStatus.purchased);

  /// [kept]: the event already held for this token, if any.
  static bool drops(ReadingPurchaseUpdate update, ReadingPurchaseUpdate? kept) =>
      update.token.trim().isNotEmpty &&
      kept?.status != ReadingPurchaseStatus.purchased &&
      (update.status == ReadingPurchaseStatus.canceled ||
          (update.status == ReadingPurchaseStatus.failed && !update.transient));
}

class MemoryReadingOrphans implements ReadingOrphanStore {
  MemoryReadingOrphans([this.records]);

  /// Lists that already hold a token (tests); null: none known.
  final MemoryReadingPurchases? records;
  final Map<String, ReadingOrphan> byToken = {};

  @override
  Future<List<ReadingOrphan>> all() async => byToken.values.toList();

  @override
  Future<void> note(ReadingPurchaseUpdate update, DateTime arrivedAt) async {
    final token = update.token.trim();
    if (ReadingOrphanStore.drops(update, byToken[token]?.$1)) byToken.remove(token);
    if (!ReadingOrphanStore.keeps(update)) return;
    final held = records?.byUid.values.any((list) => list.any((i) => i.token == token));
    if (held != true) byToken[token] = (update, arrivedAt);
  }

  @override
  Future<void> remove(String token) async => byToken.remove(token.trim());
}

class DiskReadingOrphans implements ReadingOrphanStore {
  static const key = 'reading_commerce_unattributed_v1';

  @override
  Future<List<ReadingOrphan>> all() async {
    final prefs = await _prefs();
    if (prefs == null) return const [];
    return (prefs.getStringList(key) ?? const [])
        .map(_decode)
        .whereType<ReadingOrphan>()
        .toList();
  }

  @override
  Future<void> note(ReadingPurchaseUpdate update, DateTime arrivedAt) async {
    final prefs = await _prefs();
    if (prefs == null) return;
    final token = update.token.trim();
    final kept = (prefs.getStringList(key) ?? const <String>[])
        .map(_decode)
        .where((item) => item?.$1.token == token)
        .firstOrNull;
    if (ReadingOrphanStore.drops(update, kept?.$1)) await _write(prefs, token, null);
    if (!ReadingOrphanStore.keeps(update)) return;
    if (DiskReadingPurchases.holds(prefs, token)) return;
    await _write(prefs, token, (update, arrivedAt));
  }

  @override
  Future<void> remove(String token) async {
    final prefs = await _prefs();
    if (prefs != null) await _write(prefs, token.trim(), null);
  }

  static Future<void> _write(SharedPreferences prefs, String token, ReadingOrphan? next) async {
    final raw = prefs.getStringList(key) ?? const <String>[];
    final kept = raw.where((item) => _decode(item)?.$1.token != token).toList();
    if (next == null && kept.length == raw.length) return;
    await prefs.setStringList(key, [...kept, if (next != null) _encode(next)]);
  }

  static String _encode(ReadingOrphan orphan) {
    final (update, arrivedAt) = orphan;
    return [
      update.status.name,
      update.productId,
      update.purchaseId,
      update.token.trim(),
      update.at?.toUtc().millisecondsSinceEpoch ?? '',
      update.restored ? '1' : '0',
      arrivedAt.toUtc().millisecondsSinceEpoch,
    ].join('\u0000');
  }

  static ReadingOrphan? _decode(String raw) {
    final parts = raw.split('\u0000');
    if (parts.length != 7 || parts[3].isEmpty) return null;
    final status = ReadingPurchaseStatus.values.where((item) => item.name == parts[0]);
    final at = int.tryParse(parts[4]);
    final arrived = int.tryParse(parts[6]);
    if (status.isEmpty || arrived == null) return null;
    DateTime utc(int millis) => DateTime.fromMillisecondsSinceEpoch(millis, isUtc: true);
    return (
      ReadingPurchaseUpdate(
        status: status.first,
        productId: parts[1],
        purchaseId: parts[2],
        token: parts[3],
        at: at == null ? null : utc(at),
        restored: parts[5] == '1',
      ),
      utc(arrived),
    );
  }

  Future<SharedPreferences?> _prefs() async {
    try {
      return await SharedPreferences.getInstance();
    } catch (_) {
      return null;
    }
  }
}
