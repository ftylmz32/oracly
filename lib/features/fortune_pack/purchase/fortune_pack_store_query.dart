/// Selects a fortune pack only when the store query returned it.
/// The store price is never read.
library;

import 'package:in_app_purchase/in_app_purchase.dart';

import 'fortune_pack_purchase_flow.dart';

ProductDetails? fortunePackListedProduct({
  required String productId,
  required Iterable<ProductDetails> products,
  Iterable<String> notFoundIds = const [],
}) {
  final id = productId.trim();
  if (id.isEmpty || notFoundIds.contains(id)) return null;
  for (final product in products) {
    if (product.id == id) return product;
  }
  return null;
}

Future<FortunePackPurchaseOutcome> buyListedFortunePack({
  required FortunePackPurchaseFlow flow,
  required String productId,
  required String platform,
  required Iterable<ProductDetails> products,
  Iterable<String> notFoundIds = const [],
}) {
  final product = fortunePackListedProduct(
    productId: productId,
    products: products,
    notFoundIds: notFoundIds,
  );
  if (product == null) {
    return Future.value(const FortunePackPurchaseOutcome('product_unavailable'));
  }
  return flow.buy(product: product, platform: platform);
}
