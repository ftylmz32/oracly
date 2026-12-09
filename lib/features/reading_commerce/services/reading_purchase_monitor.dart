/// Keeps unfinished store purchases until the server grants them.
library;

import 'dart:async';

import 'reading_purchase_tracker.dart';

class ReadingPurchaseMonitor {
  ReadingPurchaseMonitor({
    required this.tracker,
    required this.updates,
    required this.buyProduct,
    required this.storePrices,
    this.buyTimeout = const Duration(seconds: 120),
  });

  final ReadingPurchaseTracker tracker;
  final Future<bool> Function(String productId) buyProduct;
  final Future<Map<String, String>> Function() storePrices;
  final Duration buyTimeout;
  final Stream<List<ReadingPurchaseUpdate>> updates;
  final List<void Function(ReadingBuyKind kind, String productId)> _listeners = [];
  final List<void Function(ReadingBuyKind kind, String productId)> _waiters = [];
  StreamSubscription<List<ReadingPurchaseUpdate>>? _subscription;

  void addListener(void Function(ReadingBuyKind kind, String productId) listener) {
    _listeners.add(listener);
  }

  void removeListener(void Function(ReadingBuyKind kind, String productId) listener) {
    _listeners.remove(listener);
  }

  /// Subscribes BEFORE resuming (D-205): a purchase the store re-sends while
  /// saved records are retried must reach the tracker, not be dropped.
  Future<void> start() async {
    _subscription ??= updates.listen(
      (purchases) async {
        for (final purchase in purchases) {
          try {
            final kind = await tracker.accept(purchase);
            if (kind != null) _emit(kind, purchase.productId);
          } catch (_) {}
        }
      },
      onError: (Object _) {},
    );
    await retry();
  }

  /// Retries this account's saved purchases. Null: nothing to admit.
  Future<ReadingBuyKind?> retry() async {
    try {
      return await tracker.resume();
    } catch (_) {
      return ReadingBuyKind.failed;
    }
  }

  /// D-207: user-led "check again": asks the store once more, lets the
  /// events it re-sends reach the tracker, then retries. An empty answer
  /// removes nothing. D-208: a store that could not be asked is reported
  /// as such while anything still waits; it never allows a let-go.
  Future<ReadingBuyKind?> recheck() async {
    try {
      final reached = await tracker.recheck();
      await Future<void>.delayed(Duration.zero);
      final kind = await tracker.resume();
      return reached || kind == null ? kind : ReadingBuyKind.storeUnreachable;
    } catch (_) {
      return ReadingBuyKind.failed;
    }
  }

  /// D-207: user-confirmed let-go of stuck starts. Null: let go.
  Future<ReadingBuyKind?> release() async {
    try {
      return await tracker.release();
    } catch (_) {
      return ReadingBuyKind.failed;
    }
  }

  /// D-206: the intent is on disk before the store opens; an earlier start
  /// of the same product with no store result blocks a second one.
  Future<ReadingBuyKind> buy(String productId) async {
    final pending = Completer<ReadingBuyKind>();
    void wait(ReadingBuyKind kind, String id) {
      if (id != productId || pending.isCompleted) return;
      pending.complete(kind);
    }

    final ReadingBuyKind? blocked;
    try {
      blocked = await tracker.begin(productId);
    } catch (_) {
      return ReadingBuyKind.notStarted;
    }
    if (blocked != null) return blocked;
    _waiters.add(wait);
    var abandon = true;
    try {
      final bool started;
      try {
        started = await buyProduct(productId);
      } catch (_) {
        // Unknown whether the store opened: the intent stays (D-206) and
        // no payment state is claimed.
        abandon = false;
        return ReadingBuyKind.awaitingStore;
      }
      // D-210: the store never opened (no tag, no product, policy closed,
      // store refused the launch): this attempt charged nothing.
      if (!started) return ReadingBuyKind.notStarted;
      abandon = false;
      return await pending.future.timeout(
        buyTimeout,
        onTimeout: () => ReadingBuyKind.pending,
      );
    } finally {
      if (abandon) await tracker.abandon(productId);
      _waiters.remove(wait);
    }
  }

  Future<void> dispose() async {
    await _subscription?.cancel();
    _subscription = null;
  }

  void _emit(ReadingBuyKind kind, String productId) {
    for (final listener in [..._listeners, ..._waiters]) {
      listener(kind, productId);
    }
  }
}
