/// Energy pack purchase through the existing pack flow and recovery. The
/// store result is never shown as energy; only the server credit is.
library;

import 'package:in_app_purchase/in_app_purchase.dart';

import '../entry/fortune_pack_entry_binding.dart';
import '../purchase/fortune_pack_purchase_flow.dart';
import '../purchase/fortune_pack_recovery.dart';
import '../purchase/fortune_pack_store_port.dart';
import 'energy_balance.dart';
import 'energy_pack_offer.dart';

class EnergyPurchases {
  EnergyPurchases({
    required this.store,
    required this.server,
    required this.recovery,
    required this.currentUid,
    required this.signedIn,
    required this.queryProducts,
  });

  final FortunePackStorePort store;
  final FortunePackServer server;
  final FortunePackRecovery recovery;
  final String? Function() currentUid;

  /// False for a guest (anonymous) account: no purchase starts.
  final bool Function() signedIn;
  final Future<ProductDetailsResponse> Function(Set<String> ids) queryProducts;

  Future<FortunePackStoreListing> loadStore() => EnergyPackOffer.loadStore(queryProducts);

  Future<FortunePackPurchaseOutcome> buy({
    required ProductDetails product,
    required String platform,
  }) async {
    if (!signedIn()) return const FortunePackPurchaseOutcome('account_required');
    if (!EnergyRules.packs.containsKey(product.id)) {
      return const FortunePackPurchaseOutcome('product_unavailable');
    }
    return FortunePackPurchaseFlow(
      enabled: true,
      waitForResult: recovery.buy,
      store: store,
      server: server,
      currentUid: currentUid,
    ).buy(product: product, platform: platform);
  }
}
