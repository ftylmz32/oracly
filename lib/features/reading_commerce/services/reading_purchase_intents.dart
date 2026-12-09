/// D-206 — purchase intents: written before the store opens, removed only
/// by a store result (canceled / refused / turned into a purchase record).
/// Never removed for age alone; never proof of payment.
library;

import 'reading_purchase_models.dart';

class ReadingIntentMatch {
  const ReadingIntentMatch(this.owner, this.intentId);

  final String owner;
  final String intentId;
}

class ReadingIntentBook {
  ReadingIntentBook({required this.memory, DateTime Function()? clock})
      : clock = clock ?? DateTime.now;

  final ReadingPurchaseMemory memory;
  final DateTime Function() clock;

  /// Started in this process, by product: (owner uid, intent).
  final Map<String, (String, ReadingPurchaseIntent)> _live = {};
  int _seq = 0;

  DateTime now() => clock().toUtc();

  /// Null: the store may open for [uid]. Otherwise why it must not:
  /// [ReadingBuyKind.awaitingStore] an earlier start of this product has no
  /// store result yet; [ReadingBuyKind.notStarted] no account or no disk.
  /// D-209: [ReadingBuyKind.pending] this account has a pending store
  /// payment of this product; the record is left as it is (neither paid nor
  /// canceled) until the store reports a final result. D-210:
  /// [ReadingBuyKind.ownershipUnverified] a paid purchase of this product
  /// awaits an ownership review; no second payment before support.
  Future<ReadingBuyKind?> begin(String uid, String productId) async {
    if (uid.isEmpty) return ReadingBuyKind.notStarted;
    final mine = (await memory.load(uid)).where((item) => item.productId == productId);
    bool has(ReadingPurchaseStatus status) => mine.any((item) => item.status == status);
    if (has(ReadingPurchaseStatus.ownershipReview)) return ReadingBuyKind.ownershipUnverified;
    if (has(ReadingPurchaseStatus.pending)) return ReadingBuyKind.pending;
    final open = _live.containsKey(productId) ||
        (await memory.intents(uid))
            .any((item) => item.productId == productId && !item.released);
    if (open) return ReadingBuyKind.awaitingStore;
    final at = now();
    final intent = ReadingPurchaseIntent(
      productId: productId,
      intentId: '${at.microsecondsSinceEpoch}-${_seq++}',
      createdAt: at,
    );
    if (!await memory.saveIntent(uid, intent)) return ReadingBuyKind.notStarted;
    _live[productId] = (uid, intent);
    return null;
  }

  /// The store did not open: nothing was started, the intent goes.
  Future<void> abandon(String productId) async {
    final live = _live.remove(productId);
    if (live != null) await memory.removeIntent(live.$1, live.$2.intentId);
  }

  /// The start [update] belongs to: one made in this process (by any
  /// account), else one saved under [uid]. Never another uid's saved intent.
  Future<ReadingIntentMatch?> match(
    String uid,
    ReadingPurchaseUpdate update,
    DateTime arrivedAt,
  ) async {
    bool fits(ReadingPurchaseIntent intent) => intent.admits(
          productId: update.productId,
          at: update.at,
          restored: update.restored,
          arrivedAt: arrivedAt,
        );
    final live = _live[update.productId];
    if (live != null && fits(live.$2)) {
      _live.remove(update.productId);
      return ReadingIntentMatch(live.$1, live.$2.intentId);
    }
    if (uid.isEmpty) return null;
    // Newest fitting start first: a released older start keeps only the
    // events dated before the newer start could have been made.
    final fitting = (await memory.intents(uid)).where(fits).toList()
      ..sort((a, b) => b.createdAt.compareTo(a.createdAt));
    return fitting.isEmpty ? null : ReadingIntentMatch(uid, fitting.first.intentId);
  }

  Future<void> close(ReadingIntentMatch match) =>
      memory.removeIntent(match.owner, match.intentId);

  Future<bool> waiting(String uid) async =>
      uid.isNotEmpty && (await memory.intents(uid)).any((item) => !item.released);

  /// D-207: the user lets this account's open starts go. A start whose
  /// product has a pending record or an unattributed store event is kept:
  /// the store may still charge it. Removes no purchase record. Null: all
  /// let go; otherwise why one was kept.
  Future<ReadingBuyKind?> release(String uid, Set<String> unattributed) async {
    final pending = {
      for (final item in await memory.load(uid))
        if (item.status == ReadingPurchaseStatus.pending) item.productId,
    };
    ReadingBuyKind? kept;
    for (final intent in await memory.intents(uid)) {
      final product = intent.productId;
      if (intent.released) continue;
      if (pending.contains(product)) {
        kept ??= ReadingBuyKind.pending;
      } else if (unattributed.contains(product)) {
        kept ??= ReadingBuyKind.unattributed;
      } else if (!await memory.saveIntent(uid, intent.release())) {
        kept ??= ReadingBuyKind.failed; // nothing changed
      } else {
        // Released copy first: a stop in between leaves the start open.
        await memory.removeIntent(uid, intent.intentId);
        if (_live[product]?.$1 == uid) _live.remove(product);
      }
    }
    return kept;
  }
}
