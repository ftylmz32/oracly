/// Vocabulary shared by the reading-credit tracker, its disk and the monitor.
library;

import 'reading_purchase_intent.dart';

export 'reading_purchase_intent.dart';

/// What a purchase attempt or a resume may honestly report.
/// [finishPending]: the server granted; the store finish (Play ack /
/// StoreKit finish) is still owed. [unverifiable]: this build cannot verify.
/// [held]: a record whose owner is unknown; never verified for anyone.
/// [awaitingStore]: this account opened the store, no store result yet.
/// [unattributed]: a store event no account on this device can prove as
/// its own (D-207); kept, never verified, never finished, never linked.
/// [storeUnreachable]: a user-led check could not ask the store (D-208);
/// nothing was removed and no let-go is allowed. D-210: [ownershipUnverified]
/// the server could not tie the purchase to this account (record kept, no
/// auto re-verify, no store finish); [notStarted] the store never opened.
enum ReadingBuyKind {
  granted,
  pending,
  canceled,
  failed,
  rejected,
  finishPending,
  unverifiable,
  held,
  awaitingStore,
  unattributed,
  storeUnreachable,
  ownershipUnverified,
  notStarted,
}

/// [grantedStoreFinished]: the server granted AND finished the store side
/// itself (Android server consume reported done). D-210 [ownershipUnverified]:
/// server `account_mismatch` / `account_unverified`.
enum ReadingVerifyOutcome {
  granted,
  grantedStoreFinished,
  rejected,
  unavailable,
  unverifiable,
  ownershipUnverified,
}

/// [delivered]: granted by the server; only the store finish is left.
/// D-210 [ownershipReview]: paid, refused for this account; kept, re-asked
/// only by a user-led check.
enum ReadingPurchaseStatus { pending, purchased, canceled, failed, delivered, ownershipReview }

class ReadingPurchaseUpdate {
  const ReadingPurchaseUpdate({
    required this.productId,
    required this.token,
    required this.purchaseId,
    required this.status,
    this.restored = false,
    this.at,
    this.transient = false,
    this.accountTag,
  });

  final String productId;
  final String token;
  final String purchaseId;
  final ReadingPurchaseStatus status;

  /// Re-sent by a store restore. Never proves which account bought it.
  final bool restored;

  /// Store transaction date; null when the store gave none.
  final DateTime? at;

  /// A [ReadingPurchaseStatus.failed] the store reported as a connection /
  /// service outage, not as a refusal: the purchase may still complete.
  final bool transient;

  /// D-209: Play obfuscatedAccountId (Android). Links the event to an
  /// account only when it equals that account's server-confirmed tag.
  final String? accountTag;

  ReadingPurchaseUpdate withStatus(ReadingPurchaseStatus next) =>
      ReadingPurchaseUpdate(
        productId: productId,
        token: token,
        purchaseId: purchaseId,
        status: next,
        at: at,
      );
}

/// Unfinished purchases and purchase intents, kept per account uid.
abstract class ReadingPurchaseMemory {
  Future<List<ReadingPurchaseUpdate>> load(String uid);
  Future<void> save(String uid, ReadingPurchaseUpdate purchase);
  Future<void> remove(String uid, String token);

  /// Records saved before D-205 without an owner. Never verified, never
  /// deleted: no account may claim them.
  Future<int> ownerless();

  Future<List<ReadingPurchaseIntent>> intents(String uid);

  /// False: not written; the store must not be opened.
  Future<bool> saveIntent(String uid, ReadingPurchaseIntent intent);
  Future<void> removeIntent(String uid, String intentId);
}

class MemoryReadingPurchases implements ReadingPurchaseMemory {
  final Map<String, List<ReadingPurchaseUpdate>> byUid = {};
  final Map<String, List<ReadingPurchaseIntent>> intentsByUid = {};
  int legacy = 0;
  bool intentWrites = true;

  @override
  Future<List<ReadingPurchaseIntent>> intents(String uid) async =>
      List.of(intentsByUid[uid] ?? const []);

  @override
  Future<bool> saveIntent(String uid, ReadingPurchaseIntent intent) async {
    if (intentWrites) intentsByUid.putIfAbsent(uid, () => []).add(intent);
    return intentWrites;
  }

  @override
  Future<void> removeIntent(String uid, String intentId) async {
    intentsByUid[uid]?.removeWhere((item) => item.intentId == intentId);
  }

  @override
  Future<List<ReadingPurchaseUpdate>> load(String uid) async =>
      List.of(byUid[uid] ?? const []);

  @override
  Future<void> save(String uid, ReadingPurchaseUpdate purchase) async {
    final items = byUid.putIfAbsent(uid, () => []);
    items.removeWhere((item) => item.token == purchase.token);
    items.add(purchase);
  }

  @override
  Future<void> remove(String uid, String token) async {
    byUid[uid]?.removeWhere((item) => item.token == token);
  }

  @override
  Future<int> ownerless() async => legacy;
}
