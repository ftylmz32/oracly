// IOS-REL-04C B2: AI/gem/deletion/upload origin is read per request, and a
// cold-start store re-delivery of a review Sandbox proof never hits production.
import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/core/config/app_environment.dart';
import 'package:oracly_new/core/config/ios_review_session_router.dart';
import 'package:oracly_new/core/storage/in_memory_secure_storage.dart';
import 'package:oracly_new/features/ai/production/ai_runtime_config.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_recovery.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';
import 'package:oracly_new/features/reading_operation/providers/reading_live_provider.dart';

const _prod = 'https://ios---oracly-api-uya7zqzwra-ew.a.run.app';
const _review = 'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app';
const _pack = 'oracly_energy_pack_1';
final _future = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;

class _Store implements FortunePackStorePort {
  final ctrl = StreamController<List<PurchaseDetails>>.broadcast();
  @override
  bool get signsAppleAccountToken => true;
  @override
  Stream<List<PurchaseDetails>> get purchaseStream => ctrl.stream;
  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) async => true;
  @override
  Future<void> finishTransaction(PurchaseDetails purchase) async {}
}

class _Server implements FortunePackServer {
  final settled = <String>[];
  @override
  Future<FortunePackServerReceipt> accountTag() async =>
      const FortunePackServerReceipt(status: 'ok');
  @override
  Future<FortunePackServerReceipt> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
    bool clientFinished = false,
  }) async {
    settled.add(IosReviewSessionRouter.activeOrigin ?? _prod);
    return const FortunePackServerReceipt(status: 'granted', units: 1);
  }
}

PurchaseDetails _redelivered(String token) => PurchaseDetails(
  productID: _pack,
  purchaseID: 'tx-1',
  transactionDate: null,
  verificationData: PurchaseVerificationData(
    localVerificationData: '',
    serverVerificationData: token,
    source: 'ios',
  ),
  status: PurchaseStatus.purchased,
);

Future<List<String>> _coldStart(String? storedOrigin) async {
  final storage = InMemorySecureStorage();
  await storage.write('energy_pack_unfinished_v1.uid-1', jsonEncode([
    {'product': _pack, 'token': 'proof-1', 'id': 'tx-1', 'origin': ?storedOrigin},
  ]));
  final store = _Store();
  final server = _Server();
  final recovery = FortunePackRecovery(
    store: store,
    server: server,
    storage: storage,
    currentUid: () => 'uid-1',
    currentOrigin: () => IosReviewSessionRouter.activeOrigin ?? _prod,
    platform: 'ios',
    onChanged: () {},
    productIds: const {_pack},
    storageKey: 'energy_pack_unfinished_v1',
  )..start();
  // StoreKit re-delivers the unfinished transaction before review status.
  store.ctrl.add([_redelivered('proof-1')]);
  await Future<void>.delayed(const Duration(milliseconds: 50));
  recovery.dispose();
  return server.settled;
}

void main() {
  setUp(() {
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = true;
    IosReviewSessionRouter.debugConfiguredOriginOverride = _review;
    IosReviewSessionRouter.clock = () => DateTime.utc(2026, 12, 10, 12);
  });

  tearDown(() {
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = null;
    IosReviewSessionRouter.debugConfiguredOriginOverride = null;
    IosReviewSessionRouter.clock = DateTime.now;
  });

  test('cold start: review-pinned proof is not sent to production', () async {
    expect(await _coldStart(_review), isEmpty);
  });

  test('cold start: production proof still settles on production', () async {
    // start() also retries the stored row, so one or two verifies may run.
    for (final origin in [_prod, null]) {
      final settled = await _coldStart(origin);
      expect(settled, isNotEmpty);
      expect(settled.toSet(), {_prod});
    }
  });

  group('AI / gem / deletion / upload sender origin', () {
    const config = AiRuntimeConfig(
      environment: AppEnvironment.production,
      proxyUrl: '$_prod/v1/ai/complete',
    );

    test('no session: production proxy unchanged', () {
      expect(config.resolvedProxyUrl, '$_prod/v1/ai/complete');
      expect(readingOperationBackendOrigin(config.resolvedProxyUrl!), _prod);
    });

    test('active session: same config object routes to review', () {
      IosReviewSessionRouter.activate(origin: _review, expiresAtMs: _future);
      expect(readingOperationBackendOrigin(config.resolvedProxyUrl!), _review);
      expect(config.usesProxy, isTrue);
    });

    test('isolation unavailable: no origin (fail closed)', () {
      IosReviewSessionRouter.markIsolationUnavailable();
      expect(config.resolvedProxyUrl, isNull);
      expect(config.baseProxyUrl, '$_prod/v1/ai/complete');
    });

    test('non-iOS: review state is ignored', () {
      IosReviewSessionRouter.debugIsIosOverride = false;
      IosReviewSessionRouter.markIsolationUnavailable();
      expect(config.resolvedProxyUrl, '$_prod/v1/ai/complete');
    });
  });
}
