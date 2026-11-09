/// Live store port. Android leaves consume to the server write.
library;

import 'package:in_app_purchase/in_app_purchase.dart';

import '../purchase/fortune_pack_purchase_param.dart';
import '../purchase/fortune_pack_store_port.dart';

class PluginFortunePackStore implements FortunePackStorePort {
  PluginFortunePackStore(this._store);

  final InAppPurchase _store;

  @override
  bool get signsAppleAccountToken {
    try {
      return fortunePluginSignsAppleAccountToken();
    } catch (_) {
      return false;
    }
  }

  @override
  Stream<List<PurchaseDetails>> get purchaseStream => _store.purchaseStream;

  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) {
    return _store.buyConsumable(purchaseParam: purchaseParam, autoConsume: autoConsume);
  }

  @override
  Future<void> finishTransaction(PurchaseDetails purchase) {
    return _store.completePurchase(purchase);
  }
}
