// IOS-REL-04C B2: fortune/ad/ritual senders resolve the API origin per
// request through IosReviewSessionRouter; unavailable isolation fails closed.
import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/core/api/api_endpoints.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/app_environment.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/ios_review_session_router.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_wallet_client.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_access.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_held.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_http_server.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_live_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/free_reading_reward_confirm.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_reward_client.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';

const _prod = 'https://ios---oracly-api-uya7zqzwra-ew.a.run.app';
const _review = 'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app';
const _op = FortunePackHeldOperation(operationId: 'op', readingType: 'coffee');
final _future = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;

class _Store implements FortunePackStorePort {
  @override
  bool get signsAppleAccountToken => true;
  @override
  Stream<List<PurchaseDetails>> get purchaseStream => const Stream.empty();
  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) async => true;
  @override
  Future<void> finishTransaction(PurchaseDetails purchase) async {}
}

void main() {
  final hits = <String>[];
  final client = MockClient((req) async {
    hits.add(req.url.toString());
    return http.Response('{"status":"ok"}', 200);
  });
  late HttpFortunePackServer server;
  late LiveFortunePackEntryBinding binding;

  setUp(() async {
    hits.clear();
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = true;
    IosReviewSessionRouter.debugConfiguredOriginOverride = _review;
    IosReviewSessionRouter.clock = () => DateTime.utc(2026, 12, 10, 12);
    await AppConfig.initialize(
      EnvironmentConfig(
        environment: AppEnvironment.production,
        apiBaseUrl: _prod,
        apiVersion: 'v1',
        enableLogging: false,
        enableCertificatePinning: false,
        syncIntervalSeconds: 60,
      ),
    );
    // Built at "startup", exactly as fortunePackEntryBindingProvider does.
    server = HttpFortunePackServer(
      verifyUrl: ApiEndpoints.fortunePackVerify,
      accountTagUrl: ApiEndpoints.fortunePackAccountTag,
      accessToken: () async => 'jwt',
      verifyUrlResolver: () => ApiEndpoints.fortunePackVerify,
      accountTagUrlResolver: () => ApiEndpoints.fortunePackAccountTag,
      client: client,
    );
    binding = LiveFortunePackEntryBinding(
      accessUrl: ApiEndpoints.fortunePackAccess,
      recoverUrl: ApiEndpoints.fortunePackRecover,
      accessUrlResolver: () => ApiEndpoints.fortunePackAccess,
      recoverUrlResolver: () => ApiEndpoints.fortunePackRecover,
      server: server,
      store: _Store(),
      currentUid: () => 'uid-1',
      queryProducts: (_) => Completer<ProductDetailsResponse>().future,
      client: client,
    );
  });

  tearDown(() {
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = null;
    IosReviewSessionRouter.debugConfiguredOriginOverride = null;
    IosReviewSessionRouter.clock = DateTime.now;
  });

  Future<void> exerciseFortune() async {
    await server.accountTag();
    await server.verify(platform: 'ios', productId: 'p', purchaseToken: 't');
    await binding.loadAccess();
    await binding.recover(_op);
  }

  final paths = [
    for (final p in ['account-tag', 'verify', 'access', 'recover'])
      '/v1/billing/fortune-packs/$p',
  ];

  test('no session: fortune pack senders stay on production', () async {
    await exerciseFortune();
    expect(hits, [for (final p in paths) '$_prod$p']);
  });

  test('active session: startup-built fortune senders hit review', () async {
    IosReviewSessionRouter.activate(origin: _review, expiresAtMs: _future);
    await exerciseFortune();
    expect(hits, [for (final p in paths) '$_review$p']);
  });

  test('isolation unavailable: fortune, ad and ritual paths block', () async {
    IosReviewSessionRouter.markIsolationUnavailable();
    expect(IosReviewSessionRouter.isFinancialRoutingBlocked, isTrue);
    expect((await server.accountTag()).status, 'error');
    final v = await server.verify(platform: 'i', productId: 'p', purchaseToken: 't');
    expect(v.status, 'error');
    expect(await binding.loadAccess(), same(FortunePackAccess.blocked));
    expect((await binding.recover(_op)).disposition, 'network');
    final wallet = EnergyWalletClient(
      accessToken: () async => 'jwt',
      appCheckToken: () async => 'ac',
      client: client,
    );
    expect((await wallet.issueAdAttempt('unit')).issued, isFalse);
    expect(await wallet.startAdAttempt('a1'), isFalse);
    expect(await wallet.cancelAdAttempt('a1'), isFalse);
    final ritual = await confirmFreeReadingReward(
      accessToken: () async => 'jwt',
      client: client,
    );
    expect(ritual, isFalse);
    final attempt = await issueFreeFortuneAttempt(
      kind: 'coffee',
      accessToken: () async => 'jwt',
      appCheckToken: () async => 'ac',
      client: client,
    );
    expect(attempt, isNull);
    expect(hits, isEmpty);
  });
}
