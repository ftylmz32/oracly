/// Play Billing / StoreKit consumable purchase. Completes only after verify.
/// The client never consumes (autoConsume: false); see the D-205 report.
library;

import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';
import 'package:in_app_purchase_storekit/in_app_purchase_storekit.dart';

import '../../../core/config/commerce_policy.dart';
import '../../fortune_pack/account/fortune_account_tag.dart';
import '../../fortune_pack/purchase/fortune_pack_purchase_param.dart';
import '../models/reading_commerce_view.dart';
import 'reading_purchase_tracker.dart';

class ReadingCommerceBuyer {
  ReadingCommerceBuyer({
    InAppPurchase? iap,
    bool Function()? allowsNewPurchase,
    Future<String?> Function()? accountTag,
    this.appleAccountToken,
    bool Function()? signsAppleToken,
    this.android = false,
  }) : _iap = iap ?? InAppPurchase.instance,
       _allowsNewPurchase =
           allowsNewPurchase ?? (() => CommercePolicy.allowsNewPurchase),
       _accountTag = accountTag ?? (() async => null),
       _signsAppleToken = signsAppleToken ?? fortunePluginSignsAppleAccountToken;

  final InAppPurchase _iap;

  /// D-202 — [CommercePolicy]; gates [buy] only (completion of an already
  /// made purchase is never blocked).
  final bool Function() _allowsNewPurchase;

  /// D-209 — the server-confirmed tag of the signed-in account
  /// (ReadingAccountTags.confirmed). Null: the store is not opened.
  final Future<String?> Function() _accountTag;

  /// D-210 (iOS): the server-issued StoreKit 2 appAccountToken (UUID), the
  /// fortune-pack Apple contract. Null (not wired): no iOS store opens.
  final Future<String?> Function()? appleAccountToken;
  final bool Function() _signsAppleToken;

  /// Play: tag as obfuscatedAccountId. iOS: only the Apple token, never the tag.
  final bool android;
  final Map<String, PurchaseDetails> _open = {};

  static const _ids = {
    ReadingCommerceView.coffeeId,
    ReadingCommerceView.palmId,
    ReadingCommerceView.packId,
  };

  Stream<List<ReadingPurchaseUpdate>> get updates => _iap.purchaseStream.map(
    (purchases) => [
      for (final purchase in purchases)
        if (_ids.contains(purchase.productID)) _update(purchase),
    ],
  );

  Future<Map<String, String>> storePrices() async {
    if (!await _iap.isAvailable()) return const {};
    final response = await _iap.queryProductDetails(_ids);
    return {
      for (final product in response.productDetails) product.id: product.price,
    };
  }

  Future<bool> buy(String productId) async {
    if (!_allowsNewPurchase()) return false;
    final String? tag, apple;
    try {
      tag = await _accountTag();
      apple = android ? null : await appleAccountToken?.call();
    } catch (_) {
      return false;
    }
    if (tag == null || tag.isEmpty) return false;
    // iOS: only a signed StoreKit 2 appAccountToken ties it to this account.
    if (!android && (!storeKit2AttachesAccountToken(apple) || !_signsAppleToken())) {
      return false;
    }
    final response = await _iap.queryProductDetails({productId});
    final matches = response.productDetails.where(
      (item) => item.id == productId,
    );
    if (matches.isEmpty) return false;
    return _iap.buyConsumable(
      purchaseParam: android
          ? PurchaseParam(productDetails: matches.first, applicationUserName: tag)
          : Sk2PurchaseParam(productDetails: matches.first, applicationUserName: apple!.toLowerCase()),
      autoConsume: false,
    );
  }

  /// Store finish. Throws while the store has not re-sent this purchase to
  /// this process; the caller keeps its record and waits (D-205).
  Future<void> complete(String purchaseId) async {
    final purchase = _open[purchaseId];
    if (purchase == null) throw StateError('purchase_not_open');
    await _iap.completePurchase(purchase);
    _open.remove(purchaseId);
  }

  /// Asks the store to re-send owned purchases. Never starts a purchase, so
  /// [CommercePolicy] does not gate it.
  Future<void> restore() => _iap.restorePurchases();

  ReadingPurchaseUpdate _update(PurchaseDetails purchase) {
    final token = purchase.verificationData.serverVerificationData.trim();
    final purchaseId = (purchase.purchaseID ?? token).trim();
    if (purchaseId.isNotEmpty) _open[purchaseId] = purchase;
    final millis = int.tryParse(purchase.transactionDate?.trim() ?? '');
    return ReadingPurchaseUpdate(
      restored: purchase.status == PurchaseStatus.restored,
      productId: purchase.productID,
      token: token,
      purchaseId: purchaseId,
      at: millis == null ? null : DateTime.fromMillisecondsSinceEpoch(millis, isUtc: true),
      transient: purchase.status == PurchaseStatus.error &&
          isTransientStoreError(purchase.error?.message),
      accountTag: purchase is GooglePlayPurchaseDetails
          ? purchase.billingClientPurchase.obfuscatedAccountId
          : null,
      status: switch (purchase.status) {
        PurchaseStatus.pending => ReadingPurchaseStatus.pending,
        PurchaseStatus.purchased ||
        PurchaseStatus.restored => ReadingPurchaseStatus.purchased,
        PurchaseStatus.canceled => ReadingPurchaseStatus.canceled,
        PurchaseStatus.error => ReadingPurchaseStatus.failed,
      },
    );
  }

  /// D-206: a store error that says "could not reach / service down", not
  /// "refused". Play reports `BillingResponse.<code>`; StoreKit reports the
  /// error domain (NSURLErrorDomain = network). Unknown: a refusal.
  static bool isTransientStoreError(String? message) {
    final text = message ?? '';
    return const [
      'networkError',
      'serviceUnavailable',
      'serviceDisconnected',
      'serviceTimeout',
      'NSURLErrorDomain',
    ].any(text.contains);
  }
}
