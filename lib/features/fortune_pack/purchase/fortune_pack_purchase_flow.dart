/// Starts a fortune-pack purchase and settles it only for the same account.
/// No screen lives here. The flow stays disabled unless constructed enabled.
library;

import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';

import '../../../core/config/commerce_policy.dart';
import '../account/fortune_account_tag.dart';
import 'fortune_pack_play_buy.dart';
import 'fortune_pack_purchase_param.dart';
import 'fortune_pack_store_port.dart';

class FortunePackPurchaseOutcome {
  const FortunePackPurchaseOutcome(this.status, {this.units = 0, this.reason});

  final String status;
  final int units;
  final String? reason;
}

class FortunePackPurchaseFlow {
  FortunePackPurchaseFlow({
    required this.enabled,
    required this.store,
    required this.server,
    required this.currentUid,
    this.waitForResult,
    bool Function()? allowsNewPurchase,
  }) : _allowsNewPurchase =
           allowsNewPurchase ?? (() => CommercePolicy.allowsNewPurchase);

  /// D-202 — [CommercePolicy]; gates [buy] only. [settle] (recovery of a
  /// purchase already made) is never blocked.
  final bool Function() _allowsNewPurchase;

  final Future<FortunePackPurchaseOutcome> Function(
    ProductDetails product,
    Future<bool> Function() start,
  )?
  waitForResult;
  final bool enabled;
  final FortunePackStorePort store;
  final FortunePackServer server;
  final String? Function() currentUid;

  Future<FortunePackPurchaseOutcome> buy({
    required ProductDetails product,
    required String platform,
  }) async {
    if (!enabled) return const FortunePackPurchaseOutcome('disabled');
    if (!_allowsNewPurchase()) {
      return const FortunePackPurchaseOutcome('disabled');
    }
    if (product.id.trim().isEmpty) {
      return const FortunePackPurchaseOutcome('product_unavailable');
    }
    if (platform == 'android' &&
        (product is! GooglePlayProductDetails ||
            fortunePlayBuyOption(product) == null)) {
      return const FortunePackPurchaseOutcome('product_unavailable');
    }
    final uid = currentUid()?.trim() ?? '';
    if (uid.isEmpty) return const FortunePackPurchaseOutcome('account_unbound');
    if (platform == 'ios' && !store.signsAppleAccountToken) {
      return const FortunePackPurchaseOutcome('storekit1_blocked');
    }
    final issued = await server.accountTag();
    final local = androidObfuscatedAccountId(uid);
    if (issued.androidTag == null ||
        local == null ||
        issued.androidTag != local ||
        !isAppleAccountToken(issued.appleAccountToken ?? '')) {
      return const FortunePackPurchaseOutcome('account_mismatch');
    }
    final param = fortunePackPurchaseParam(
      platform: platform,
      product: product,
      androidTag: issued.androidTag!,
      appleAccountToken: issued.appleAccountToken!,
    );
    if (param == null) {
      return const FortunePackPurchaseOutcome('account_unbound');
    }
    if (platform == 'ios' &&
        !fortuneIosPurchaseMayStart(
          storeKit2Enabled: store.signsAppleAccountToken,
          param: param,
        )) {
      return const FortunePackPurchaseOutcome('storekit1_blocked');
    }
    // Never auto-finish: Android server consumes; iOS finishes only after credit.
    Future<bool> start() => store.buyConsumable(
      purchaseParam: param,
      autoConsume: false,
    );
    if (currentUid()?.trim() != uid) {
      return const FortunePackPurchaseOutcome('account_changed');
    }
    if (waitForResult != null) return waitForResult!(product, start);
    final pending = store.purchaseStream
        .where((batch) => batch.any((p) => p.productID == product.id))
        .first;
    final started = await store.buyConsumable(
      purchaseParam: param,
      autoConsume: false,
    );
    if (!started) return const FortunePackPurchaseOutcome('failed');
    final purchases = await pending.timeout(
      const Duration(minutes: 2),
      onTimeout: () => <PurchaseDetails>[],
    );
    final match = purchases.where((item) => item.productID == product.id);
    if (match.isEmpty) return const FortunePackPurchaseOutcome('failed');
    return settle(match.first, uidAtStart: uid, platform: platform);
  }

  Future<FortunePackPurchaseOutcome> settle(
    PurchaseDetails purchase, {
    required String uidAtStart,
    required String platform,
  }) async {
    if (currentUid()?.trim() != uidAtStart) {
      return const FortunePackPurchaseOutcome('account_changed');
    }
    switch (purchase.status) {
      case PurchaseStatus.pending:
        return const FortunePackPurchaseOutcome('pending');
      case PurchaseStatus.canceled:
        return const FortunePackPurchaseOutcome('canceled');
      case PurchaseStatus.error:
        return const FortunePackPurchaseOutcome('failed');
      case PurchaseStatus.restored:
      case PurchaseStatus.purchased:
        return _verify(purchase, uidAtStart: uidAtStart, platform: platform);
    }
  }

  Future<FortunePackPurchaseOutcome> _verify(
    PurchaseDetails purchase, {
    required String uidAtStart,
    required String platform,
  }) async {
    final token = purchase.verificationData.serverVerificationData.trim();
    if (token.isEmpty) return const FortunePackPurchaseOutcome('failed');
    final FortunePackServerReceipt first;
    try {
      first = await server.verify(
        platform: platform,
        productId: purchase.productID,
        purchaseToken: token,
        transactionId: purchase.purchaseID,
      );
    } catch (_) {
      return const FortunePackPurchaseOutcome(
        'recoverable',
        reason: 'response_lost',
      );
    }
    if (!first.credited) {
      return FortunePackPurchaseOutcome(first.status, reason: first.reason);
    }
    if (currentUid()?.trim() != uidAtStart) {
      return const FortunePackPurchaseOutcome('account_changed');
    }
    if (platform == 'android' && first.storeFinish != 'finished') {
      return FortunePackPurchaseOutcome(
        'recoverable',
        units: first.units,
        reason: 'store_finish_pending',
      );
    }
    // iOS: finish only after successful delivery (mayFinishIos). Never close
    // a transient or permanent reject / undelivered purchase.
    if (platform == 'ios' && first.mayFinishIos && purchase.pendingCompletePurchase) {
      await store.finishTransaction(purchase);
      await server.verify(
        platform: platform,
        productId: purchase.productID,
        purchaseToken: token,
        transactionId: purchase.purchaseID,
        clientFinished: true,
      );
    } else if (platform != 'android' && platform != 'ios' && purchase.pendingCompletePurchase) {
      await store.finishTransaction(purchase);
    }
    return FortunePackPurchaseOutcome(first.status, units: first.units);
  }
}
