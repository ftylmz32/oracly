import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/core/storage/secure_storage.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_recovery.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';

class Disk implements SecureStorage {
  final data = <String, String>{};
  @override
  Future<String?> read(String key) async => data[key];
  @override
  Future<void> write(String key, String value) async {
    data[key] = value;
  }

  @override
  Future<void> delete(String key) async {
    data.remove(key);
  }

  @override
  Future<void> deleteAll() async => data.clear();
}

class Store implements FortunePackStorePort {
  final events = StreamController<List<PurchaseDetails>>.broadcast();
  int finished = 0;
  @override
  bool get signsAppleAccountToken => false;
  @override
  Stream<List<PurchaseDetails>> get purchaseStream => events.stream;
  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) async => true;
  @override
  Future<void> finishTransaction(PurchaseDetails p) async {
    finished++;
  }
}

class Server implements FortunePackServer {
  bool offline = false;
  bool consumed = true;
  int grants = 0;
  final seen = <String>{};
  @override
  Future<FortunePackServerReceipt> accountTag() async =>
      throw UnimplementedError();
  @override
  Future<FortunePackServerReceipt> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
    bool clientFinished = false,
  }) async {
    final first = seen.add(purchaseToken);
    if (first) grants++;
    if (offline) throw StateError('reply lost after server commit');
    return FortunePackServerReceipt(
      status: first ? 'granted' : 'replayed',
      units: 1,
      storeFinish: consumed ? 'finished' : 'pending',
    );
  }
}

PurchaseDetails purchase(
  PurchaseStatus status, {
  String product = FortunePackOfferCatalog.singleId,
}) {
  final p = PurchaseDetails(
    productID: product,
    purchaseID: 'order',
    transactionDate: null,
    verificationData: PurchaseVerificationData(
      localVerificationData: '',
      serverVerificationData: 'test-token',
      source: 'google_play',
    ),
    status: status,
  );
  p.pendingCompletePurchase = true;
  return p;
}

Future<void> flush() async {
  for (var i = 0; i < 25; i++) {
    await Future<void>.delayed(Duration.zero);
  }
}

void main() {
  late Store store;
  late Server server;
  late Disk disk;
  late FortunePackRecovery recovery;
  String? uid;
  var changes = 0;
  FortunePackRecovery build() => FortunePackRecovery(
    store: store,
    server: server,
    storage: disk,
    currentUid: () => uid,
    platform: 'android',
    onChanged: () => changes++,
  );
  setUp(() {
    store = Store();
    server = Server();
    disk = Disk();
    uid = 'alice';
    changes = 0;
    recovery = build();
    recovery.start();
  });
  tearDown(() async {
    recovery.dispose();
    await store.events.close();
  });
  test(
    'pending then purchased is fulfilled after the original tap ends',
    () async {
      store.events.add([purchase(PurchaseStatus.pending)]);
      await flush();
      expect(server.grants, 0);
      expect(store.finished, 0);
      store.events.add([purchase(PurchaseStatus.purchased)]);
      await flush();
      expect(server.grants, 1);
      expect(store.finished, 0); // Server consume already acknowledges Android.
      expect(changes, 1);
    },
  );
  test('canceled and unrelated purchases never verify or finish', () async {
    store.events.add([
      purchase(PurchaseStatus.canceled),
      purchase(PurchaseStatus.purchased, product: 'premium'),
    ]);
    await flush();
    expect(server.grants, 0);
    expect(store.finished, 0);
  });
  test(
    'lost response after consume survives restart without a second grant',
    () async {
      server.offline = true;
      store.events.add([purchase(PurchaseStatus.purchased)]);
      await flush();
      expect(server.grants, 1);
      expect(store.finished, 0);
      expect(disk.data.values.single, contains('test-token'));
      recovery.dispose();
      server.offline = false;
      recovery = build();
      recovery.start();
      await flush();
      expect(server.grants, 1);
      expect(changes, 1);
      expect(disk.data.values.single, '[]');
    },
  );
  test('unfinished server consume retains the recovery proof', () async {
    server.consumed = false;
    store.events.add([purchase(PurchaseStatus.purchased)]);
    await flush();
    expect(store.finished, 0);
    expect(disk.data.values.single, contains('test-token'));
    server.consumed = true;
    recovery.retry();
    await flush();
    expect(server.grants, 1);
    expect(disk.data.values.single, '[]');
  });
  test('proofs from another account are not replayed', () async {
    server.offline = true;
    store.events.add([purchase(PurchaseStatus.purchased)]);
    await flush();
    uid = 'bob';
    server.offline = false;
    recovery.retry();
    await flush();
    expect(changes, 0);
    expect(disk.data.values.single, contains('test-token'));
    uid = 'alice';
    recovery.retry();
    await flush();
    expect(changes, 1);
  });
  test('duplicate delivery relies on backend idempotency', () async {
    store.events.add([
      purchase(PurchaseStatus.purchased),
      purchase(PurchaseStatus.restored),
    ]);
    await flush();
    expect(server.grants, 1);
    expect(disk.data.values.single, '[]');
  });
  test('startup/login restoration is retried until an account is available', () async {
    recovery.dispose(); uid = null;
    var restores = 0;
    recovery = FortunePackRecovery(store: store, server: server, storage: disk,
      currentUid: () => uid, platform: 'android', onChanged: () => changes++,
      restore: () async { restores++; store.events.add([purchase(PurchaseStatus.restored)]); });
    recovery.start(); await flush(); expect(restores, 0);
    uid = 'alice'; recovery.retry(); await flush();
    expect(restores, 1); expect(server.grants, 1); expect(store.finished, 0);
    recovery.retry(); await flush(); expect(restores, 1);
  });

}
