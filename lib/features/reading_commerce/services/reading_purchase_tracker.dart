/// Decides when a store event may become a credit, and for whose account.
/// An event is processed only with a known owner: a purchase intent this
/// account wrote before opening the store (D-206), or a record saved under
/// this account's uid, or (D-209, Android) a Play account tag equal to this
/// account's server-confirmed tag. Any other paid event is kept as
/// unattributed (D-207).
library;

import 'reading_purchase_intents.dart';
import 'reading_purchase_models.dart';
import 'reading_purchase_orphans.dart';
import 'reading_purchase_settler.dart';

export 'reading_purchase_models.dart';

part 'reading_purchase_tracker_resume.dart';

class ReadingPurchaseTracker {
  ReadingPurchaseTracker({
    required Future<ReadingVerifyOutcome> Function(ReadingPurchaseUpdate) verify,
    required Future<void> Function(ReadingPurchaseUpdate) complete,
    required this.memory,
    required this.currentUid,
    this.restore,
    this.accountTag,
    DateTime Function()? clock,
    ReadingOrphanStore? orphans,
  })  : _settler = ReadingPurchaseSettler(verify: verify, complete: complete, memory: memory),
        _intents = ReadingIntentBook(memory: memory, clock: clock),
        orphans = orphans ??
            MemoryReadingOrphans(memory is MemoryReadingPurchases ? memory : null);

  final ReadingPurchaseMemory memory;
  final ReadingOrphanStore orphans;
  final String? Function() currentUid;

  /// Asks the store to re-send owned purchases; once per account by itself,
  /// again on every user-led [recheck].
  final Future<void> Function()? restore;

  /// D-209: this account's server-confirmed tag (ReadingAccountTags).
  final Future<String?> Function()? accountTag;
  final ReadingPurchaseSettler _settler;
  final ReadingIntentBook _intents;
  final Map<String, (ReadingPurchaseUpdate, DateTime)> _parked = {};
  String? _restoredUid, _recheckedUid;
  Future<void> _queue = Future<void>.value();

  String get _uid => currentUid()?.trim() ?? '';

  /// Writes this account's intent for [productId] BEFORE the store opens.
  /// Null: the store may open; otherwise the line the screen must show.
  /// D-208: a new start voids an earlier check (it did not cover this one).
  Future<ReadingBuyKind?> begin(String productId) => _serial(() async {
    final blocked = await _intents.begin(_uid, productId);
    if (blocked == null) _recheckedUid = null;
    return blocked;
  });

  /// The store did not open (buy refused): the intent is removed.
  Future<void> abandon(String productId) => _serial(() => _intents.abandon(productId));

  /// Null: nothing new to tell (unknown owner, other account, duplicate).
  Future<ReadingBuyKind?> accept(ReadingPurchaseUpdate update) =>
      _serial(() => _accept(update, _intents.now()));

  /// D-207: user-led. Asks the store again; an empty answer removes nothing.
  /// D-208: false when the store could not be asked; then no let-go is
  /// allowed. A check that answered allows ONE [release] of this account.
  Future<bool> recheck() => _serial(() async {
    final uid = _uid;
    _recheckedUid = null;
    if (uid.isEmpty) return false;
    _settler.review = uid; // D-210: user-led, so ownership is re-asked once
    _restoredUid = uid;
    try {
      await restore?.call();
    } catch (_) {
      return false;
    }
    _recheckedUid = uid;
    return true;
  });

  /// D-207: user-confirmed, only after a [recheck] of this account.
  /// Null: every open start was let go; records are never removed.
  /// D-208: the check is used up by this call, whatever it lets go.
  Future<ReadingBuyKind?> release() => _serial(() async {
    final uid = _uid;
    if (uid.isEmpty) return ReadingBuyKind.failed;
    if (_recheckedUid != uid) return ReadingBuyKind.awaitingStore;
    _recheckedUid = null;
    final unattributed = {for (final (o, _) in await orphans.all()) o.productId};
    return _intents.release(uid, unattributed);
  });

  /// Retries this account's saved purchases; returns what the screen must admit.
  Future<ReadingBuyKind?> resume() => _serial(_resumeNow);

  Future<T> _serial<T>(Future<T> Function() work) {
    final run = _queue.then((_) => work());
    _queue = run.then((_) {}, onError: (_) {});
    return run;
  }

  Future<ReadingBuyKind?> _accept(ReadingPurchaseUpdate update, DateTime arrivedAt) async {
    final uid = _uid;
    final token = update.token.trim();
    final status = update.status;
    final saved = uid.isEmpty ? null
        : (await memory.load(uid)).where((item) => item.token == token).firstOrNull;
    final match = saved == null ? await _intents.match(uid, update, arrivedAt) : null;
    final owner = saved == null ? (match?.owner ?? await _tagged(uid, update)) : uid;
    if (owner == null) {
      if (token.isNotEmpty) _parked[token] = (update, arrivedAt);
      // Kept on disk, linked to no one; a re-send of a token this run
      // already granted is not a new unknown payment.
      if (!_settler.reported(token)) await orphans.note(update, arrivedAt);
      return null;
    }
    _parked.remove(token);
    if (token.isNotEmpty) await orphans.remove(token);
    // Store outage, not a refusal: the intent stays, the purchase may land.
    if (status == ReadingPurchaseStatus.failed && update.transient) {
      return owner == uid ? ReadingBuyKind.awaitingStore : null;
    }
    final recorded = token.isNotEmpty &&
        (status == ReadingPurchaseStatus.pending || status == ReadingPurchaseStatus.purchased);
    // The intent turns into a purchase record (saved first), or the store refused.
    if (recorded && match != null) await memory.save(owner, update.withStatus(status));
    if (match != null && (recorded || status == ReadingPurchaseStatus.canceled ||
        status == ReadingPurchaseStatus.failed)) {
      await _intents.close(match);
    }
    if (owner != uid) return null; // kept for the account that started it
    // D-210: no store event re-verifies, cancels, downgrades or finishes it.
    if (saved?.status == ReadingPurchaseStatus.ownershipReview) return ReadingBuyKind.ownershipUnverified;
    if (status == ReadingPurchaseStatus.canceled) return _canceled(uid, token, saved);
    // A store refusal of this start: nothing was bought, nothing is kept.
    if (status == ReadingPurchaseStatus.failed) {
      return match != null ? ReadingBuyKind.canceled : ReadingBuyKind.failed;
    }
    if (token.isEmpty) return ReadingBuyKind.failed;
    if (status == ReadingPurchaseStatus.pending) {
      await memory.save(uid, update.withStatus(status));
      return ReadingBuyKind.pending;
    }
    return _settler.resolve(uid, update, saved);
  }
}
