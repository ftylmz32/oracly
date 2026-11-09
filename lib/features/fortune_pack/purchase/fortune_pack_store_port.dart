/// Store and server seams for a fortune-pack purchase.
/// Premium keeps its own [StoreIapClient]. This port buys a consumable
/// with auto-consume left off until the server has written the credit.
library;

import 'package:in_app_purchase/in_app_purchase.dart';

class FortunePackServerReceipt {
  const FortunePackServerReceipt({
    required this.status,
    this.units = 0,
    this.storeFinish,
    this.reason,
    this.androidTag,
    this.appleAccountToken,
  });

  final String status;
  final int units;
  final String? storeFinish;
  final String? reason;
  final String? androidTag;
  final String? appleAccountToken;

  bool get credited => status == 'granted' || status == 'replayed';
}

abstract class FortunePackServer {
  Future<FortunePackServerReceipt> accountTag();

  Future<FortunePackServerReceipt> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
    bool clientFinished = false,
  });
}

abstract class FortunePackStorePort {
  /// False when iOS would use StoreKit 1. Android ignores this.
  bool get signsAppleAccountToken;

  Stream<List<PurchaseDetails>> get purchaseStream;

  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  });

  Future<void> finishTransaction(PurchaseDetails purchase);
}
