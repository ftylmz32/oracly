import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_purchase_flow.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';

class Store implements FortunePackStorePort {
  int finished = 0;
  @override
  bool get signsAppleAccountToken => true;
  @override
  Stream<List<PurchaseDetails>> get purchaseStream => const Stream.empty();
  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) async => false;
  @override
  Future<void> finishTransaction(PurchaseDetails purchase) async {
    finished++;
    purchase.pendingCompletePurchase = false;
  }
}

class Server implements FortunePackServer {
  int grants = 0;
  final seen = <String>{};
  final finishedFlags = <bool>[];
  FortunePackServerReceipt next = const FortunePackServerReceipt(
    status: 'rejected',
    reason: 'unknown_product',
  );
  @override
  Future<FortunePackServerReceipt> accountTag() async =>
      const FortunePackServerReceipt(status: 'ready');
  @override
  Future<FortunePackServerReceipt> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
    bool clientFinished = false,
  }) async {
    finishedFlags.add(clientFinished);
    if (next.status == 'granted' && seen.add(purchaseToken)) grants++;
    return next;
  }
}

PurchaseDetails threePack() {
  final purchase = PurchaseDetails(
    productID: FortunePackOfferCatalog.threeId,
    purchaseID: 'sandbox-three',
    transactionDate: null,
    verificationData: PurchaseVerificationData(
      localVerificationData: '',
      serverVerificationData: 'signed-transaction',
      source: 'app_store',
    ),
    status: PurchaseStatus.purchased,
  );
  purchase.pendingCompletePurchase = true;
  return purchase;
}

void main() {
  test('a rejected iOS pack is not finished and grants nothing', () async {
    final store = Store();
    final server = Server();
    final flow = FortunePackPurchaseFlow(
      enabled: true,
      store: store,
      server: server,
      currentUid: () => 'reader',
    );
    final outcome = await flow.settle(
      threePack(),
      uidAtStart: 'reader',
      platform: 'ios',
    );
    expect(outcome.status, 'rejected');
    expect(store.finished, 0);
    expect(server.grants, 0);
    expect(server.finishedFlags, [false]);
  });

  test('three credits are written once, then StoreKit may finish', () async {
    final store = Store();
    final server = Server();
    final flow = FortunePackPurchaseFlow(
      enabled: true,
      store: store,
      server: server,
      currentUid: () => 'reader',
    );
    server.next = const FortunePackServerReceipt(
      status: 'granted',
      units: 3,
      storeFinish: 'pending',
    );
    final granted = await flow.settle(
      threePack(),
      uidAtStart: 'reader',
      platform: 'ios',
    );
    expect(granted.units, 3);
    expect(store.finished, 1);
    expect(server.grants, 1);
    expect(server.finishedFlags, [false, true]);

    server.next = const FortunePackServerReceipt(
      status: 'replayed',
      units: 3,
      storeFinish: 'finished',
    );
    final replay = await flow.settle(
      threePack(),
      uidAtStart: 'reader',
      platform: 'ios',
    );
    expect(replay.status, 'replayed');
    expect(replay.units, 3);
    expect(server.grants, 1);
  });
}
