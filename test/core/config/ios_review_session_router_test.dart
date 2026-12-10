import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/core/api/api_endpoints.dart';
import 'package:oracly_new/core/api/local_api_base.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/app_environment.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/config/ios_review_session_router.dart';
import 'package:oracly_new/core/config/oracly_runtime_config.dart';
import 'package:oracly_new/core/config/oracly_runtime_keys.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/data/repositories/mock_premium_repository.dart';
import 'package:oracly_new/core/data/repositories/mock_user_repository.dart';
import 'package:oracly_new/core/data/repositories/review_access_repository.dart';
import 'package:oracly_new/core/services/premium_service.dart';
import 'package:oracly_new/core/storage/in_memory_secure_storage.dart';
import 'package:oracly_new/core/storage/secure_storage.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_pack_server.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_wallet_client.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_recovery.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';
import 'package:oracly_new/features/premium/services/http_billing_entitlement_verifier.dart';
import 'package:oracly_new/features/premium/services/premium_billing_config.dart';
import 'package:oracly_new/features/premium/services/review_access_config.dart';
import 'package:oracly_new/features/premium/services/review_access_service.dart';
import 'package:oracly_new/features/premium/services/unavailable_premium_purchase.dart';
import 'package:shared_preferences/shared_preferences.dart';

const _prodIosOrigin = 'https://ios---oracly-api-uya7zqzwra-ew.a.run.app';
const _reviewOrigin = 'https://oracly-api-ios-review-uya7zqzwra-ew.a.run.app';

class _MemSecureStorage implements SecureStorage {
  final Map<String, String> data = {};
  @override
  Future<String?> read(String key) async => data[key];
  @override
  Future<void> write(String key, String value) async => data[key] = value;
  @override
  Future<void> delete(String key) async => data.remove(key);
  @override
  Future<void> deleteAll() async => data.clear();
}

class _StubStore implements FortunePackStorePort {
  final _ctrl = StreamController<List<PurchaseDetails>>.broadcast();
  @override
  bool get signsAppleAccountToken => true;
  @override
  Stream<List<PurchaseDetails>> get purchaseStream => _ctrl.stream;
  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) async => true;
  @override
  Future<void> finishTransaction(PurchaseDetails purchase) async {}
}

class _RecordingPackServer implements FortunePackServer {
  final List<String> settledOrigins = [];
  final String Function() origin;
  _RecordingPackServer(this.origin);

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
    settledOrigins.add(origin());
    return const FortunePackServerReceipt(status: 'granted', units: 1);
  }
}

void main() {
  setUp(() async {
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = true;
    IosReviewSessionRouter.debugConfiguredOriginOverride = _reviewOrigin;
    IosReviewSessionRouter.clock = () => DateTime.utc(2026, 12, 10, 12, 0);
    await AppConfig.initialize(
      EnvironmentConfig(
        environment: AppEnvironment.production,
        apiBaseUrl: _prodIosOrigin,
        apiVersion: 'v1',
        enableLogging: false,
        enableCertificatePinning: false,
        syncIntervalSeconds: 60,
      ),
    );
    OraclyRuntimeConfig.testEnv = {
      OraclyRuntimeKeys.appEnv: 'production',
      OraclyRuntimeKeys.aiProxyUrl: '$_prodIosOrigin/v1/ai/complete',
      OraclyRuntimeKeys.billingVerifyUrl: '$_prodIosOrigin/v1/billing/verify',
    };
  });

  tearDown(() {
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = null;
    IosReviewSessionRouter.debugConfiguredOriginOverride = null;
    IosReviewSessionRouter.clock = DateTime.now;
    OraclyRuntimeConfig.testEnv = null;
  });

  test('1. Normal iOS account stays on production backend', () {
    expect(resolveOraclyApiBase(iosReleaseClient: true), _prodIosOrigin);
    expect(ApiEndpoints.energyBalance, '$_prodIosOrigin/v1/energy/balance');
    expect(
      PremiumBillingConfig.resolveVerifyUrl(releaseLocked: true),
      '$_prodIosOrigin/v1/billing/verify',
    );
    expect(
      OraclyRuntimeConfig.resolve(releaseLocked: true).aiProxyUrl,
      '$_prodIosOrigin/v1/ai/complete',
    );
  });

  test('2. Authorized Apple review session routes all API/billing/AI to isolated review origin while keeping ReviewAccessConfig on primary', () async {
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    final calls = <String>[];
    final mockClient = MockClient((req) async {
      calls.add('${req.method} ${req.url}');
      if (req.url.toString() == '$_prodIosOrigin/v1/review-access/activate') {
        return http.Response(
          jsonEncode({
            'granted': true,
            'expiresAtMs': futureMs,
            'reviewSessionOrigin': _reviewOrigin,
          }),
          200,
        );
      }
      if (req.url.toString() == '$_reviewOrigin/v1/review-access/activate') {
        return http.Response(
          jsonEncode({'granted': true, 'expiresAtMs': futureMs}),
          200,
        );
      }
      if (req.url.toString() == '$_reviewOrigin/v1/billing/verify') {
        return http.Response(jsonEncode({'status': 'active'}), 200);
      }
      return http.Response('{}', 404);
    });

    final service = HttpReviewAccessService(
      activateUrl: ReviewAccessConfig.resolveActivateUrl(releaseLocked: true),
      client: mockClient,
    );
    final res = await service.activate('APPLE-TEST-CODE');
    expect(res.granted, isTrue);
    expect(res.reviewSessionOrigin, _reviewOrigin);
    expect(calls, [
      'POST $_prodIosOrigin/v1/review-access/activate',
      'POST $_reviewOrigin/v1/review-access/activate',
    ]);

    expect(
      IosReviewSessionRouter.activate(
        origin: res.reviewSessionOrigin,
        expiresAtMs: res.expiresAtMs!,
      ),
      isTrue,
    );

    expect(resolveOraclyApiBase(iosReleaseClient: true), _reviewOrigin);
    expect(ApiEndpoints.energyPurchases, '$_reviewOrigin/v1/energy/purchases');
    expect(
      PremiumBillingConfig.resolveVerifyUrl(releaseLocked: true),
      '$_reviewOrigin/v1/billing/verify',
    );
    expect(
      OraclyRuntimeConfig.resolve(releaseLocked: true).aiProxyUrl,
      '$_reviewOrigin/v1/ai/complete',
    );
    // ReviewAccessConfig itself stays on primary authority (no loop).
    expect(
      ReviewAccessConfig.resolveActivateUrl(releaseLocked: true),
      '$_prodIosOrigin/v1/review-access/activate',
    );

    // Dynamic HttpBillingEntitlementVerifier routes live to isolated review origin.
    final verifier = HttpBillingEntitlementVerifier(
      verifyUrl: '$_prodIosOrigin/v1/billing/verify',
      verifyUrlResolver: () =>
          PremiumBillingConfig.resolveVerifyUrl(releaseLocked: true),
      client: mockClient,
    );
    final verifyResult = await verifier.verify(
      platform: 'ios',
      productId: 'oracly_premium_monthly',
      purchaseToken: 'sandbox-jws',
    );
    expect(verifyResult.isActive, isTrue);
    expect(calls.last, 'POST $_reviewOrigin/v1/billing/verify');
  });

  test('3. Unauthorized account & spoofed/arbitrary origins are rejected fail-closed', () async {
    expect(IosReviewSessionRouter.validateOrigin('http://oracly-api-ios-review-uya7zqzwra-ew.a.run.app'), isNull);
    expect(IosReviewSessionRouter.validateOrigin('https://evil.example.com'), isNull);
    expect(IosReviewSessionRouter.validateOrigin(_prodIosOrigin), isNull);
    expect(IosReviewSessionRouter.validateOrigin('$_reviewOrigin/extra'), isNull);
    expect(IosReviewSessionRouter.validateOrigin('$_reviewOrigin?x=1'), isNull);

    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    expect(
      IosReviewSessionRouter.activate(
        origin: 'https://evil.example.com',
        expiresAtMs: futureMs,
      ),
      isFalse,
    );
    expect(IosReviewSessionRouter.activeOrigin, isNull);

    // Server returns spoofed origin -> HttpReviewAccessService fails closed.
    final spoofClient = MockClient((req) async {
      return http.Response(
        jsonEncode({
          'granted': true,
          'expiresAtMs': futureMs,
          'reviewSessionOrigin': 'https://attacker.run.app',
        }),
        200,
      );
    });
    final spoofService = HttpReviewAccessService(
      activateUrl: '$_prodIosOrigin/v1/review-access/activate',
      client: spoofClient,
    );
    final spoofRes = await spoofService.activate('CODE');
    expect(spoofRes.granted, isFalse);
    expect(spoofRes.reason, 'invalid_review_origin');

    // Isolated review service returns 403 (not allowlisted) -> fails closed, no prod fallback.
    final forbidClient = MockClient((req) async {
      if (req.url.toString() == '$_prodIosOrigin/v1/review-access/activate') {
        return http.Response(
          jsonEncode({
            'granted': true,
            'expiresAtMs': futureMs,
            'reviewSessionOrigin': _reviewOrigin,
          }),
          200,
        );
      }
      return http.Response(jsonEncode({'error': 'forbidden'}), 403);
    });
    final forbidService = HttpReviewAccessService(
      activateUrl: '$_prodIosOrigin/v1/review-access/activate',
      client: forbidClient,
    );
    final forbidRes = await forbidService.activate('CODE');
    expect(forbidRes.granted, isFalse);
    expect(forbidRes.reason, 'review_isolation_forbidden');
  });

  test('4. Account change, expiry, and revocation cleanly clear isolated session', () {
    final futureMs = DateTime.utc(2026, 12, 10, 13, 0).millisecondsSinceEpoch;
    expect(
      IosReviewSessionRouter.activate(
        origin: _reviewOrigin,
        expiresAtMs: futureMs,
      ),
      isTrue,
    );
    expect(IosReviewSessionRouter.activeOrigin, _reviewOrigin);

    // Account switch / sign-out bumps accountSwitchEpoch -> immediately clears.
    UserLocalDataIsolation.accountSwitchEpoch.value++;
    expect(IosReviewSessionRouter.activeOrigin, isNull);
    expect(resolveOraclyApiBase(iosReleaseClient: true), _prodIosOrigin);

    // Re-activate then expire clock -> automatically clears.
    expect(
      IosReviewSessionRouter.activate(
        origin: _reviewOrigin,
        expiresAtMs: futureMs,
      ),
      isTrue,
    );
    IosReviewSessionRouter.clock = () => DateTime.utc(2026, 12, 10, 13, 1);
    expect(IosReviewSessionRouter.activeOrigin, isNull);
    expect(resolveOraclyApiBase(iosReleaseClient: true), _prodIosOrigin);
  });

  test('5. Pending Sandbox StoreKit purchase cannot reach production ledger after session ends', () async {
    final storage = _MemSecureStorage();
    final store = _StubStore();
    var currentUid = 'apple_reviewer_uid_12345';
    final server = _RecordingPackServer(
      () => resolveOraclyApiBase(iosReleaseClient: true),
    );

    // Seed a pending Sandbox proof captured under the isolated review origin.
    await storage.write(
      'energy_pack_unfinished_v1.$currentUid',
      jsonEncode([
        {
          'product': 'oracly_energy_pack_1',
          'token': 'sandbox-jws-proof-1',
          'id': 'tx-sandbox-1',
          'origin': _reviewOrigin,
        },
      ]),
    );

    // Now review session is NOT active (client is on production origin).
    IosReviewSessionRouter.clear();
    final recovery = FortunePackRecovery(
      store: store,
      server: server,
      storage: storage,
      currentUid: () => currentUid,
      currentOrigin: () => resolveOraclyApiBase(iosReleaseClient: true),
      platform: 'ios',
      onChanged: () {},
      productIds: const {'oracly_energy_pack_1'},
      storageKey: 'energy_pack_unfinished_v1',
    );
    recovery.retry();
    await Future<void>.delayed(const Duration(milliseconds: 50));

    // Must NOT have been sent to production!
    expect(server.settledOrigins, isEmpty);

    // Once isolated review session is legitimately active again, it settles on review origin ONLY.
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    IosReviewSessionRouter.activate(origin: _reviewOrigin, expiresAtMs: futureMs);
    recovery.retry();
    await Future<void>.delayed(const Duration(milliseconds: 50));
    expect(server.settledOrigins, [_reviewOrigin]);

    recovery.dispose();
  });

  test('6. Android behavior is completely unchanged (ignores iOS review origin)', () async {
    IosReviewSessionRouter.debugIsIosOverride = false;
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    expect(
      IosReviewSessionRouter.activate(
        origin: _reviewOrigin,
        expiresAtMs: futureMs,
      ),
      isFalse,
    );
    expect(IosReviewSessionRouter.activeOrigin, isNull);
    expect(resolveOraclyApiBase(iosReleaseClient: false), _prodIosOrigin);

    // Google Play reviewer activation ignores reviewSessionOrigin and stays on primary.
    final playClient = MockClient((req) async {
      return http.Response(
        jsonEncode({
          'granted': true,
          'expiresAtMs': futureMs,
          'reviewSessionOrigin': _reviewOrigin,
        }),
        200,
      );
    });
    final playService = HttpReviewAccessService(
      activateUrl: 'https://oracly-api-uya7zqzwra-ew.a.run.app/v1/review-access/activate',
      client: playClient,
    );
    final playRes = await playService.activate('PLAY-CODE');
    expect(playRes.granted, isTrue);
    expect(playRes.reviewSessionOrigin, isNull);
  });

  test('7. Exact configured origin match only: unconfigured or sibling Cloud Run host is rejected', () {
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    // Different Cloud Run hash that matches generic regex must STILL be rejected!
    const siblingReviewHost =
        'https://oracly-api-ios-review-other99999-ew.a.run.app';
    expect(IosReviewSessionRouter.validateOrigin(siblingReviewHost), isNull);
    expect(
      IosReviewSessionRouter.activate(
        origin: siblingReviewHost,
        expiresAtMs: futureMs,
      ),
      isFalse,
    );

    // Unconfigured trusted origin -> routing stays completely closed.
    IosReviewSessionRouter.debugConfiguredOriginOverride = '';
    expect(IosReviewSessionRouter.trustedOrigin, isNull);
    expect(IosReviewSessionRouter.validateOrigin(_reviewOrigin), isNull);
    expect(
      IosReviewSessionRouter.activate(
        origin: _reviewOrigin,
        expiresAtMs: futureMs,
      ),
      isFalse,
    );
  });

  test('8. Cold-start re-verifies persisted review grant and re-binds isolated session', () async {
    SharedPreferences.setMockInitialValues({});
    final storage = LocalStorage(await SharedPreferences.getInstance());
    final secure = InMemorySecureStorage();
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    final reviewRepo = ReviewAccessRepository(storage, secureStorage: secure);
    await reviewRepo.markGranted(expiresAtMs: futureMs);
    // Simulate cold start: in-memory router is empty.
    IosReviewSessionRouter.clear();
    expect(IosReviewSessionRouter.activeOrigin, isNull);

    final calls = <String>[];
    final client = MockClient((req) async {
      calls.add('${req.method} ${req.url}');
      if (req.url.toString() == '$_prodIosOrigin/v1/review-access/status') {
        return http.Response(
          jsonEncode({
            'active': true,
            'expiresAtMs': futureMs,
            'reviewSessionOrigin': _reviewOrigin,
          }),
          200,
        );
      }
      if (req.url.toString() == '$_reviewOrigin/v1/review-access/status') {
        return http.Response(
          jsonEncode({'active': true, 'expiresAtMs': futureMs}),
          200,
        );
      }
      return http.Response('{}', 404);
    });

    final service = PremiumService(
      MockPremiumRepository(storage, secureStorage: secure),
      MockUserRepository(storage),
      const UnavailablePremiumPurchase(),
      null,
      reviewRepo,
      HttpReviewAccessService(
        activateUrl: '$_prodIosOrigin/v1/review-access/activate',
        client: client,
      ),
    )..reviewClock = () => DateTime.utc(2026, 12, 10, 12, 0);

    expect(await service.reviewAccessActive(), isTrue);
    expect(calls, [
      'GET $_prodIosOrigin/v1/review-access/status',
      'GET $_reviewOrigin/v1/review-access/status',
    ]);
    expect(IosReviewSessionRouter.activeOrigin, _reviewOrigin);
    expect(resolveOraclyApiBase(iosReleaseClient: true), _reviewOrigin);
  });

  test('9. Pre-constructed API clients follow live session and never route to wrong server on switch', () async {
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    final hitUrls = <String>[];
    final client = MockClient((req) async {
      hitUrls.add(req.url.toString());
      if (req.url.path.endsWith('/energy/balance')) {
        return http.Response(
          jsonEncode({'data': {'available': 10, 'adRewardStatus': 'available'}}),
          200,
        );
      }
      if (req.url.path.endsWith('/energy/purchase-binding')) {
        return http.Response(
          jsonEncode({'data': {'appleAppAccountToken': 'tok-1'}}),
          200,
        );
      }
      return http.Response(jsonEncode({'status': 'active'}), 200);
    });

    // Construct clients BEFORE review session is activated.
    final wallet = EnergyWalletClient(
      accessToken: () async => 'jwt',
      appCheckToken: () async => 'ac',
      client: client,
    );
    final packServer = HttpEnergyPackServer(
      accessToken: () async => 'jwt',
      appCheckToken: () async => 'ac',
      client: client,
    );

    await wallet.balance();
    expect(hitUrls.last, '$_prodIosOrigin/v1/energy/balance');

    // Activate isolated review session -> same pre-constructed clients route to review origin.
    IosReviewSessionRouter.activate(origin: _reviewOrigin, expiresAtMs: futureMs);
    await wallet.balance();
    await packServer.accountTag();
    expect(hitUrls[1], '$_reviewOrigin/v1/energy/balance');
    expect(hitUrls[2], '$_reviewOrigin/v1/energy/purchase-binding');

    // Account switch -> same pre-constructed clients immediately return to production.
    UserLocalDataIsolation.accountSwitchEpoch.value++;
    await wallet.balance();
    expect(hitUrls.last, '$_prodIosOrigin/v1/energy/balance');
  });

  test('10. Unreachable review server blocks financial fallback to production (fail-closed)', () async {
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    final prodFinancialHits = <String>[];
    final client = MockClient((req) async {
      final url = req.url.toString();
      if (url == '$_prodIosOrigin/v1/review-access/status') {
        return http.Response(
          jsonEncode({
            'active': true,
            'expiresAtMs': futureMs,
            'reviewSessionOrigin': _reviewOrigin,
          }),
          200,
        );
      }
      if (url == '$_reviewOrigin/v1/review-access/status') {
        return http.Response('service unavailable', 503);
      }
      if (url.startsWith(_prodIosOrigin)) {
        prodFinancialHits.add(url);
      }
      return http.Response('{}', 200);
    });

    final reviewService = HttpReviewAccessService(
      activateUrl: '$_prodIosOrigin/v1/review-access/activate',
      client: client,
    );
    final st = await reviewService.status();
    expect(st.active, isFalse);
    expect(IosReviewSessionRouter.isFinancialRoutingBlocked, isTrue);

    final wallet = EnergyWalletClient(
      accessToken: () async => 'jwt',
      appCheckToken: () async => 'ac',
      client: client,
    );
    final packServer = HttpEnergyPackServer(
      accessToken: () async => 'jwt',
      appCheckToken: () async => 'ac',
      client: client,
    );
    final billing = HttpBillingEntitlementVerifier(
      verifyUrl: '$_prodIosOrigin/v1/billing/verify',
      verifyUrlResolver: () =>
          PremiumBillingConfig.resolveVerifyUrl(releaseLocked: true),
      client: client,
    );

    expect(await wallet.balance(), isNull);
    expect((await packServer.accountTag()).status, 'error');
    expect(
      (await packServer.verify(
        platform: 'ios',
        productId: 'oracly_energy_pack_1',
        purchaseToken: 'sandbox-jws',
      )).status,
      'error',
    );
    expect(
      (await billing.verify(
        platform: 'ios',
        productId: 'oracly_premium_monthly',
        purchaseToken: 'sandbox-jws',
      )).isActive,
      isFalse,
    );
    // Zero financial HTTP requests ever reached production!
    expect(prodFinancialHits, isEmpty);
  });

  test('11. IOS-REL-04C: invalid_review_origin marks isolation unavailable', () async {
    final futureMs = DateTime.utc(2026, 12, 11).millisecondsSinceEpoch;
    final spoof = MockClient((req) async {
      final body = req.url.path.endsWith('/status')
          ? {'active': true, 'expiresAtMs': futureMs}
          : {'granted': true, 'expiresAtMs': futureMs};
      body['reviewSessionOrigin'] = 'https://attacker.run.app';
      return http.Response(jsonEncode(body), 200);
    });
    final service = HttpReviewAccessService(
      activateUrl: '$_prodIosOrigin/v1/review-access/activate',
      client: spoof,
    );

    final activated = await service.activate('CODE');
    expect(activated.reason, 'invalid_review_origin');
    expect(IosReviewSessionRouter.isFinancialRoutingBlocked, isTrue);

    IosReviewSessionRouter.clear();
    expect(IosReviewSessionRouter.isFinancialRoutingBlocked, isFalse);
    final status = await service.status();
    expect(status.reason, 'invalid_review_origin');
    expect(IosReviewSessionRouter.isFinancialRoutingBlocked, isTrue);
    expect(resolveOraclyApiBase(iosReleaseClient: true), _prodIosOrigin);

    // Android/Play ignores the origin entirely: nothing is marked.
    IosReviewSessionRouter.clear();
    IosReviewSessionRouter.debugIsIosOverride = false;
    await service.status();
    expect(IosReviewSessionRouter.isFinancialRoutingBlocked, isFalse);
  });
}
