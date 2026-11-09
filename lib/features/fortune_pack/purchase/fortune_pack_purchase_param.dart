/// Builds the store purchase request for a fortune pack.
///
/// Play Billing  (in_app_purchase_android 0.5.2):
/// `GooglePlayPurchaseParam.applicationUserName` becomes
/// `BillingFlowParams.setObfuscatedAccountId`.
///
/// StoreKit 2 (in_app_purchase_storekit 0.4.11+1, `_useStoreKit2` defaults true):
/// `Sk2PurchaseParam.applicationUserName` becomes
/// `SK2ProductPurchaseOptions.appAccountToken`, then
/// `Product.PurchaseOption.appAccountToken` when `UUID(uuidString:)` succeeds.
/// The signed transaction returns that UUID as `appAccountToken`.
///
/// StoreKit 1 (`enableStoreKit1` sets `_useStoreKit2` false) copies the same
/// string into `SKMutablePayment.applicationUsername`. The signed JWS the
/// server reads has no `appAccountToken`, so a paid SK1 purchase cannot be bound.
library;

import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';
import 'package:in_app_purchase_storekit/in_app_purchase_storekit.dart';

import '../account/fortune_account_tag.dart';
import 'fortune_pack_play_buy.dart';

PurchaseParam? fortunePackPurchaseParam({
  required String platform,
  required ProductDetails product,
  required String androidTag,
  required String appleAccountToken,
}) {
  switch (platform) {
    case 'android':
      if (!isAndroidAccountTag(androidTag)) return null;
      final buy = fortunePlayBuyOption(product);
      if (product is GooglePlayProductDetails && buy == null) return null;
      return GooglePlayPurchaseParam(
        productDetails: product,
        applicationUserName: androidTag,
        offerToken: buy?.offerToken,
      );
    case 'ios':
      if (!storeKit2AttachesAccountToken(appleAccountToken)) return null;
      return Sk2PurchaseParam(
        productDetails: product,
        applicationUserName: appleAccountToken.toLowerCase(),
      );
    default:
      return null;
  }
}

/// StoreKit 2 is the only iOS path that signs the account UUID.
bool fortuneIosPurchaseMayStart({
  required bool storeKit2Enabled,
  required PurchaseParam? param,
}) {
  return storeKit2Enabled &&
      param is Sk2PurchaseParam &&
      storeKit2AttachesAccountToken(param.applicationUserName);
}

/// Live plugin flag. Default true. `enableStoreKit1()` can turn it false.
bool fortunePluginSignsAppleAccountToken() {
  return InAppPurchaseStoreKitPlatform.isStoreKit2Enabled;
}
