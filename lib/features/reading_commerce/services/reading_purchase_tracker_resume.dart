part of 'reading_purchase_tracker.dart';

const _order = [
  ReadingBuyKind.ownershipUnverified,
  ReadingBuyKind.unverifiable,
  ReadingBuyKind.failed,
  ReadingBuyKind.rejected,
  ReadingBuyKind.finishPending,
  ReadingBuyKind.pending,
  ReadingBuyKind.awaitingStore,
  ReadingBuyKind.granted,
  ReadingBuyKind.unattributed,
  ReadingBuyKind.held,
];

extension _ReadingPurchaseResume on ReadingPurchaseTracker {
  /// D-209 (Android): [uid] when the event's Play account tag equals this
  /// account's server-confirmed tag. Another account's tag, no tag, or no
  /// confirmed tag: null, so the event stays unattributed.
  Future<String?> _tagged(String uid, ReadingPurchaseUpdate update) async {
    final tag = update.accountTag?.trim() ?? '';
    final confirm = accountTag;
    if (uid.isEmpty || tag.isEmpty || confirm == null) return null;
    try {
      return await confirm() == tag && _uid == uid ? uid : null;
    } catch (_) {
      return null;
    }
  }

  /// D-208: a store cancel clears only an unpaid record (pending) of this
  /// token. A paid (purchased / delivered) record stays and is shown as it
  /// is: not verified yet, or granted with the store finish still owed.
  Future<ReadingBuyKind> _canceled(
    String uid,
    String token,
    ReadingPurchaseUpdate? saved,
  ) async {
    switch (saved?.status) {
      case ReadingPurchaseStatus.purchased:
        return ReadingBuyKind.failed;
      case ReadingPurchaseStatus.delivered:
        return ReadingBuyKind.finishPending;
      default:
        if (token.isNotEmpty) await memory.remove(uid, token);
        return ReadingBuyKind.canceled;
    }
  }

  Future<ReadingBuyKind?> _resumeNow() async {
    final uid = _uid;
    if (uid.isEmpty) return null;
    final kinds = <ReadingBuyKind?>[];
    final seen = <String>{};
    // Parked events carry the store object, so they can also finish.
    for (final (parked, arrivedAt) in List.of(_parked.values)) {
      if (_uid != uid) return null;
      kinds.add(await _accept(parked, arrivedAt));
      if (!_parked.containsKey(parked.token.trim())) seen.add(parked.token.trim());
    }
    // D-207: unattributed events of an earlier run; only a fitting intent
    // of this account may claim one, else it stays unattributed.
    for (final (orphan, arrivedAt) in await orphans.all()) {
      if (_uid != uid) return null;
      if (_parked.containsKey(orphan.token) || !seen.add(orphan.token)) continue;
      kinds.add(await _accept(orphan, arrivedAt));
    }
    // D-210: a review record is re-asked only after a user-led check.
    final review = _settler.takeReview(uid);
    for (final saved in await memory.load(uid)) {
      if (_uid != uid) return null;
      final ask = saved.status == ReadingPurchaseStatus.purchased ||
          (review && saved.status == ReadingPurchaseStatus.ownershipReview);
      if (ask && !seen.contains(saved.token)) kinds.add(await _settler.settle(uid, saved));
    }
    final left = (await memory.load(uid)).map((item) => item.status).toSet();
    if (left.contains(ReadingPurchaseStatus.ownershipReview)) {
      kinds.add(ReadingBuyKind.ownershipUnverified);
    }
    final waiting = await _intents.waiting(uid);
    if (left.contains(ReadingPurchaseStatus.delivered)) kinds.add(ReadingBuyKind.finishPending);
    if (left.contains(ReadingPurchaseStatus.pending)) kinds.add(ReadingBuyKind.pending);
    if (waiting) kinds.add(ReadingBuyKind.awaitingStore);
    if ((left.isNotEmpty || waiting) && restore != null && _restoredUid != uid) {
      _restoredUid = uid;
      try {
        await restore!();
      } catch (_) {}
    }
    if ((await orphans.all()).isNotEmpty) kinds.add(ReadingBuyKind.unattributed);
    if (await memory.ownerless() > 0) kinds.add(ReadingBuyKind.held);
    return _order.where(kinds.contains).firstOrNull;
  }
}
