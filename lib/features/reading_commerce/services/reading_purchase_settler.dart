/// Turns one owned store purchase into a server grant, then a store finish.
/// No store finish before the server grants; a delivered record stays on
/// disk until the store finish succeeds (D-205).
library;

import 'reading_purchase_models.dart';

class ReadingPurchaseSettler {
  ReadingPurchaseSettler({
    required this.verify,
    required this.complete,
    required this.memory,
  });

  final Future<ReadingVerifyOutcome> Function(ReadingPurchaseUpdate update) verify;

  /// Store finish (Play ack / StoreKit finish). Throws when this process has
  /// no store object for the purchase yet.
  final Future<void> Function(ReadingPurchaseUpdate update) complete;
  final ReadingPurchaseMemory memory;

  /// Tokens already reported as granted / finishPending in this process.
  final Set<String> _reported = {};

  bool reported(String token) => _reported.contains(token);

  /// D-210: set only by a user-led check; lets ONE resume of this uid re-ask
  /// the server about its [ReadingPurchaseStatus.ownershipReview] records.
  String? review;

  bool takeReview(String uid) {
    final ok = review == uid;
    review = null;
    return ok;
  }

  /// A store event of this account, given its saved record (if any).
  Future<ReadingBuyKind?> resolve(
    String uid,
    ReadingPurchaseUpdate update,
    ReadingPurchaseUpdate? saved,
  ) async {
    if (saved?.status == ReadingPurchaseStatus.delivered) return finish(uid, update);
    if (reported(update.token.trim())) return null;
    return settle(uid, update);
  }

  /// Saved, then verified for [uid]. Null: nothing new to tell.
  Future<ReadingBuyKind?> settle(String uid, ReadingPurchaseUpdate update) async {
    final token = update.token.trim();
    final inReview = update.status == ReadingPurchaseStatus.ownershipReview;
    // Persist before verify: the server may grant even if its reply is lost.
    // A review record stays one until the server answers otherwise.
    await memory.save(uid, update.withStatus(
        inReview ? ReadingPurchaseStatus.ownershipReview : ReadingPurchaseStatus.purchased));
    final ReadingVerifyOutcome outcome;
    try {
      outcome = await verify(update);
    } catch (_) {
      return ReadingBuyKind.failed;
    }
    switch (outcome) {
      case ReadingVerifyOutcome.unavailable:
        return ReadingBuyKind.failed;
      case ReadingVerifyOutcome.unverifiable:
        return ReadingBuyKind.unverifiable;
      case ReadingVerifyOutcome.ownershipUnverified:
        // D-210: kept, never removed, never finished at the store.
        await memory.save(uid, update.withStatus(ReadingPurchaseStatus.ownershipReview));
        return ReadingBuyKind.ownershipUnverified;
      case ReadingVerifyOutcome.rejected:
        await memory.remove(uid, token);
        return ReadingBuyKind.rejected;
      case ReadingVerifyOutcome.grantedStoreFinished:
        try {
          await complete(update); // best effort; the server already finished it
        } catch (_) {}
        await memory.remove(uid, token);
        return _reported.add(token) ? ReadingBuyKind.granted : null;
      case ReadingVerifyOutcome.granted:
        await memory.save(uid, update.withStatus(ReadingPurchaseStatus.delivered));
        return finish(uid, update);
    }
  }

  /// Store finish of a granted purchase. Never re-verifies.
  Future<ReadingBuyKind?> finish(String uid, ReadingPurchaseUpdate update) async {
    final token = update.token.trim();
    final first = _reported.add(token);
    try {
      await complete(update);
    } catch (_) {
      return first ? ReadingBuyKind.finishPending : null;
    }
    await memory.remove(uid, token);
    return ReadingBuyKind.granted;
  }
}
