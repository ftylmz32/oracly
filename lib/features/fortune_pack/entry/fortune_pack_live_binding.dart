/// Reads access, store products, and the existing purchase flow.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../../core/config/ios_review_session_router.dart';
import '../offer/fortune_pack_offer.dart';
import '../purchase/fortune_pack_purchase_flow.dart';
import '../purchase/fortune_pack_recovery.dart';
import '../purchase/fortune_pack_store_port.dart';
import 'fortune_pack_access.dart';
import 'fortune_pack_entry_binding.dart';
import 'fortune_pack_held.dart';

class LiveFortunePackEntryBinding implements FortunePackEntryBinding {
  LiveFortunePackEntryBinding({
    required this.accessUrl,
    required this.recoverUrl,
    required this.server,
    required this.store,
    required this.currentUid,
    required this.queryProducts,
    http.Client? client,
    this.accessToken,
    this.recovery,
    this.accessUrlResolver,
    this.recoverUrlResolver,
  }) : _client = client ?? http.Client();

  /// The iOS release candidate sets this. A build without it stays closed.
  /// The store must still return a product before a purchase can start.
  static const checkoutReady = bool.fromEnvironment(
    'ORACLY_FORTUNE_PACK_CHECKOUT_READY',
  );
  final FortunePackRecovery? recovery;
  final String accessUrl;
  final String recoverUrl;

  /// IOS-REL-04C: read per request so a live iOS review session is honored.
  final String Function()? accessUrlResolver;
  final String Function()? recoverUrlResolver;
  final FortunePackServer server;
  final FortunePackStorePort store;
  final String? Function() currentUid;
  final Future<ProductDetailsResponse> Function(Set<String> ids) queryProducts;
  final Future<String?> Function()? accessToken;
  final http.Client _client;

  @override
  String get accountId => currentUid()?.trim() ?? '';

  @override
  Future<FortunePackAccess> loadAccess() async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) {
      return FortunePackAccess.blocked;
    }
    final headers = <String, String>{'content-type': 'application/json'};
    final token = (await accessToken?.call())?.trim() ?? '';
    if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
    final response = await _client
        .get(Uri.parse(accessUrlResolver?.call() ?? accessUrl), headers: headers)
        .timeout(const Duration(seconds: 20));
    final body = jsonDecode(response.body);
    if (response.statusCode < 200 ||
        response.statusCode >= 300 ||
        body is! Map) {
      return FortunePackAccess.blocked;
    }
    return FortunePackAccess(
      status: (body['status'] ?? 'blocked').toString(),
      creditsRequired: body['creditsRequired'] == true,
      listed: checkoutReady && body['listed'] == true,
      available: body['available'] is int ? body['available'] as int : 0,
      reserved: body['reserved'] is int ? body['reserved'] as int : 0,
      held: body['held'] is int ? body['held'] as int : 0,
      budgetOpen: body['budget'] == null || body['budget'] == 'open',
      heldOperations: fortunePackHeldOperations(body['heldOperations']),
    );
  }

  @override
  Future<FortunePackHeldCheck> recover(
    FortunePackHeldOperation operation,
  ) async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) {
      return const FortunePackHeldCheck('network');
    }
    try {
      final headers = await _headers();
      final response = await _client
          .post(
            Uri.parse(recoverUrlResolver?.call() ?? recoverUrl),
            headers: headers,
            body: jsonEncode({'operationId': operation.operationId}),
          )
          .timeout(const Duration(seconds: 20));
      final decoded = jsonDecode(response.body);
      if (response.statusCode < 200 || response.statusCode >= 300) {
        return const FortunePackHeldCheck('network');
      }
      return fortunePackHeldCheck(decoded);
    } catch (_) {
      return const FortunePackHeldCheck('network');
    }
  }

  Future<Map<String, String>> _headers() async {
    final headers = <String, String>{'content-type': 'application/json'};
    final token = (await accessToken?.call())?.trim() ?? '';
    if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
    return headers;
  }

  @override
  Future<FortunePackStoreListing> loadStore() {
    return queryStoreListing(queryProducts, {
      FortunePackOfferCatalog.singleId,
      FortunePackOfferCatalog.threeId,
      FortunePackOfferCatalog.tenId,
    });
  }

  @override
  Future<FortunePackPurchaseOutcome> buy({
    required ProductDetails product,
    required String platform,
  }) async {
    final access = await loadAccess();
    if (!checkoutReady || !access.purchaseOpen) {
      return const FortunePackPurchaseOutcome('product_unavailable');
    }
    return FortunePackPurchaseFlow(
      enabled: true,
      waitForResult: recovery?.buy,
      store: store,
      server: server,
      currentUid: currentUid,
    ).buy(product: product, platform: platform);
  }
}
