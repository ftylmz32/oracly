/// Holds an Android purchase until the server entitlement write succeeds.
library;

import 'package:in_app_purchase/in_app_purchase.dart';

class StoreAndroidAckHold {
  final Map<String, PurchaseDetails> _held = {};

  void remember(PurchaseDetails purchase) {
    final token = purchase.verificationData.serverVerificationData.trim();
    if (token.isEmpty) return;
    _held[token] = purchase;
  }

  Future<void> finish(
    String token,
    Future<void> Function(PurchaseDetails purchase) complete,
  ) async {
    final purchase = _held.remove(token);
    if (purchase == null || !purchase.pendingCompletePurchase) return;
    await complete(purchase);
  }
}
