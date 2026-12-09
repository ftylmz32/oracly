import 'package:in_app_purchase/in_app_purchase.dart';

import '../purchase/fortune_pack_purchase_flow.dart';
import 'fortune_pack_access.dart';
import 'fortune_pack_held.dart';

class FortunePackStoreListing {
  const FortunePackStoreListing({this.products = const [], this.notFoundIds = const []});

  final List<ProductDetails> products;
  final List<String> notFoundIds;
}

/// Store query for [ids]; a store error yields an empty listing.
Future<FortunePackStoreListing> queryStoreListing(
  Future<ProductDetailsResponse> Function(Set<String> ids) query,
  Set<String> ids,
) async {
  final response = await query(ids);
  if (response.error != null) return const FortunePackStoreListing();
  return FortunePackStoreListing(
    products: response.productDetails,
    notFoundIds: response.notFoundIDs,
  );
}

/// Loads access and buys a pack. A missing binding must not start a reading.
abstract class FortunePackEntryBinding {
  String get accountId => '';

  Future<FortunePackAccess> loadAccess();

  Future<FortunePackHeldCheck> recover(FortunePackHeldOperation operation) async {
    return const FortunePackHeldCheck('unavailable');
  }

  Future<FortunePackStoreListing> loadStore();

  Future<FortunePackPurchaseOutcome> buy({
    required ProductDetails product,
    required String platform,
  });
}

class ClosedFortunePackEntryBinding implements FortunePackEntryBinding {
  const ClosedFortunePackEntryBinding();

  @override
  String get accountId => '';

  @override
  Future<FortunePackHeldCheck> recover(FortunePackHeldOperation operation) async {
    return const FortunePackHeldCheck('unavailable');
  }

  @override
  Future<FortunePackAccess> loadAccess() async => FortunePackAccess.blocked;

  @override
  Future<FortunePackStoreListing> loadStore() async => const FortunePackStoreListing();

  @override
  Future<FortunePackPurchaseOutcome> buy({
    required ProductDetails product,
    required String platform,
  }) async {
    return const FortunePackPurchaseOutcome('product_unavailable');
  }
}
