/// Selects the Play Console purchase option named `buy`.
///
/// Billing Library 8 rejects a one-time purchase that has no offer token.
/// A discount, preorder, or rent option is not this purchase.
library;

import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/billing_client_wrappers.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';

const fortunePlayBuyOptionId = 'buy';

class FortunePlayBuyOption {
  const FortunePlayBuyOption({
    required this.offerToken,
    required this.formattedPrice,
  });

  final String offerToken;
  final String formattedPrice;
}

FortunePlayBuyOption? fortunePlayBuyOption(ProductDetails product) {
  if (product is! GooglePlayProductDetails) return null;
  final matches = [
    for (final offer in _offers(product))
      if (_isBaseBuy(offer)) offer,
  ];
  if (matches.length != 1) return null;
  final token = matches.single.offerToken?.trim() ?? '';
  final price = matches.single.formattedPrice.trim();
  if (token.isEmpty || price.isEmpty) return null;
  return FortunePlayBuyOption(offerToken: token, formattedPrice: price);
}

/// Play price comes only from the `buy` option. Other stores use their price.
String? fortunePackStorePrice(ProductDetails? product) {
  if (product == null) return null;
  if (product is GooglePlayProductDetails) {
    return fortunePlayBuyOption(product)?.formattedPrice;
  }
  final price = product.price.trim();
  return price.isEmpty ? null : price;
}

bool _isBaseBuy(OneTimePurchaseOfferDetailsWrapper offer) {
  if (offer.purchaseOptionId?.trim() != fortunePlayBuyOptionId) return false;
  return (offer.offerId?.trim() ?? '').isEmpty;
}

List<OneTimePurchaseOfferDetailsWrapper> _offers(GooglePlayProductDetails product) {
  final listed = product.productDetails.oneTimePurchaseOfferDetailsList;
  if (listed != null && listed.isNotEmpty) return listed;
  final single = product.productDetails.oneTimePurchaseOfferDetails;
  if (single == null) return const [];
  return [single];
}
