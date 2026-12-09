/// Builds the Premium store purchase request.
///
/// Mirrors `fortune_pack_purchase_param.dart`:
/// - iOS: only StoreKit 2 signs `appAccountToken`, and only for a UUID.
///   `Sk2PurchaseParam.applicationUserName` becomes
///   `Product.PurchaseOption.appAccountToken`. Anything else is dropped by
///   `UUID(uuidString:)`, so the purchase must not start without it.
/// - Android: unchanged Play `obfuscatedAccountId` request.
library;

import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_storekit/in_app_purchase_storekit.dart';

import '../../fortune_pack/account/fortune_account_tag.dart';

/// Null means: do not open the store sheet.
Future<PurchaseParam?> premiumPurchaseParam({
  required ProductDetails product,
  required bool ios,
  required bool Function() signsAppleAccountToken,
  Future<String?> Function()? playAccountTag,
  Future<String?> Function()? appleAccountToken,
}) async {
  if (ios) {
    if (!signsAppleAccountToken()) return null;
    // Older call sites without a token source (test seams only; the
    // production provider always wires one on iOS).
    if (appleAccountToken == null) {
      return PurchaseParam(productDetails: product);
    }
    final token = (await appleAccountToken())?.trim();
    if (!storeKit2AttachesAccountToken(token)) return null;
    return Sk2PurchaseParam(
      productDetails: product,
      applicationUserName: token!.toLowerCase(),
    );
  }
  final tag = (await playAccountTag?.call())?.trim();
  if (playAccountTag != null && (tag == null || tag.isEmpty)) return null;
  return PurchaseParam(
    productDetails: product,
    applicationUserName: tag == null || tag.isEmpty ? null : tag,
  );
}
