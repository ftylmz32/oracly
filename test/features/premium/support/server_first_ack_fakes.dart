/// Fakes for the server-first Play acknowledgement tests.
library;

import 'dart:async';

import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/features/premium/models/premium_verify_result.dart';
import 'package:oracly_new/features/premium/services/premium_entitlement_verifier.dart';
import 'package:oracly_new/features/premium/services/premium_store_catalog.dart';
import 'package:oracly_new/features/premium/services/store_iap_client.dart';

class ScriptedAckVerifier implements PremiumEntitlementVerifier {
  ScriptedAckVerifier(this._results);
  final List<PremiumVerifyResult> _results;
  var _index = 0;

  @override
  bool get isRemoteVerifierConfigured => true;

  @override
  Future<PremiumVerifyResult> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
  }) async {
    final result = _results[_index.clamp(0, _results.length - 1)];
    _index++;
    return result;
  }
}

class AckIap implements StoreIapClient {
  final _events = StreamController<List<PurchaseDetails>>.broadcast();
  var completes = 0;

  void emit(PurchaseDetails purchase) => _events.add([purchase]);

  @override
  Future<bool> isAvailable() async => true;

  @override
  Future<ProductDetailsResponse> queryProductDetails(Set<String> ids) async {
    return ProductDetailsResponse(
      productDetails: [
        ProductDetails(
          id: PremiumStoreCatalog.monthlyId,
          title: 'Premium',
          description: 'Premium',
          price: 'TRY 100',
          rawPrice: 100,
          currencyCode: 'TRY',
        ),
      ],
      notFoundIDs: const [],
    );
  }

  @override
  Future<void> restorePurchases() async {}

  @override
  Future<bool> buyNonConsumable({required PurchaseParam purchaseParam}) async =>
      true;

  @override
  Stream<List<PurchaseDetails>> get purchaseStream => _events.stream;

  @override
  Future<void> completePurchase(PurchaseDetails purchase) async => completes++;
}

PurchaseDetails androidMonthlyPurchase() => PurchaseDetails(
  purchaseID: 'txn',
  productID: PremiumStoreCatalog.monthlyId,
  verificationData: PurchaseVerificationData(
    localVerificationData: 'local',
    serverVerificationData: 'tok',
    source: 'play',
  ),
  transactionDate: '1',
  status: PurchaseStatus.purchased,
)..pendingCompletePurchase = true;
