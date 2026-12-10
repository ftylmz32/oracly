/// The existing pack purchase flow, pointed at the energy purchase routes.
/// Only `delivered` is credited. A lost reply, 5xx, 429 or 401 is `error`
/// (kept and retried), never a rejection; nothing here finishes a store
/// transaction. Android `storeFinish: pending` retries consume via recover.
library;

import 'dart:convert';

import 'package:http/http.dart' as http;

import '../../../core/api/api_endpoints.dart';
import '../../../core/config/ios_review_session_router.dart';
import '../purchase/fortune_pack_store_port.dart';
import 'energy_purchase_receipt.dart';
import 'energy_wallet_client.dart';

export 'energy_purchase_receipt.dart' show energyPurchaseReceipt;

class HttpEnergyPackServer implements FortunePackServer {
  HttpEnergyPackServer({
    required this.accessToken,
    required this.appCheckToken,
    http.Client? client,
  }) : _client = client ?? http.Client();

  final Future<String?> Function() accessToken;
  final Future<String?> Function() appCheckToken;
  final http.Client _client;

  static const _timeout = Duration(seconds: 20);
  static const _retry = FortunePackServerReceipt(status: 'error', reason: 'retry');

  Future<Map<String, String>> _headers() =>
      energyHeaders(accessToken: accessToken, appCheckToken: appCheckToken);

  @override
  Future<FortunePackServerReceipt> accountTag() async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) return _retry;
    try {
      final response = await _client
          .get(Uri.parse(ApiEndpoints.energyPurchaseBinding), headers: await _headers())
          .timeout(_timeout);
      final data = response.statusCode == 200 ? energyEnvelopeData(response.body) : null;
      if (data == null) return _retry;
      return FortunePackServerReceipt(
        status: 'ok',
        androidTag: data['androidAccountTag']?.toString(),
        appleAccountToken: data['appleAppAccountToken']?.toString(),
      );
    } catch (_) {
      return _retry;
    }
  }

  @override
  Future<FortunePackServerReceipt> verify({
    required String platform,
    required String productId,
    required String purchaseToken,
    String? transactionId,
    bool clientFinished = false,
  }) async {
    if (IosReviewSessionRouter.isFinancialRoutingBlocked) return _retry;
    if (clientFinished) return const FortunePackServerReceipt(status: 'finished');
    final body = <String, Object?>{
      'platform': platform,
      'productId': productId,
      if (platform == 'ios') 'signedTransaction': purchaseToken else 'purchaseToken': purchaseToken,
    };
    try {
      final response = await _client
          .post(
            Uri.parse(ApiEndpoints.energyPurchases),
            headers: await _headers(),
            body: jsonEncode(body),
          )
          .timeout(_timeout);
      if (response.statusCode != 200) {
        return FortunePackServerReceipt(
          status: 'error',
          reason: response.statusCode == 400 ? 'invalid_request' : 'retry',
        );
      }
      final data = energyEnvelopeData(response.body);
      if (data == null) return _retry;
      final receipt = energyPurchaseReceipt(data);
      if (platform == 'android' && receipt.credited && receipt.storeFinish == 'pending') {
        return await _finishPending(receipt, productId: productId, purchaseToken: purchaseToken);
      }
      return receipt;
    } catch (_) {
      return _retry;
    }
  }

  Future<FortunePackServerReceipt> _finishPending(
    FortunePackServerReceipt credited, {
    required String productId,
    required String purchaseToken,
  }) async {
    try {
      final response = await _client
          .post(
            Uri.parse(ApiEndpoints.energyPurchasesRecover),
            headers: await _headers(),
            body: jsonEncode({
              'platform': 'android',
              'productId': productId,
              'purchaseToken': purchaseToken,
            }),
          )
          .timeout(_timeout);
      if (response.statusCode != 200) return credited;
      final data = energyEnvelopeData(response.body);
      if (data == null) return credited;
      final finish = data['storeFinish']?.toString();
      if (data['status'] == 'recovered' && (finish == 'done' || finish == 'store_gone')) {
        return FortunePackServerReceipt(
          status: credited.status,
          units: credited.units,
          storeFinish: 'finished',
        );
      }
      return credited;
    } catch (_) {
      return credited;
    }
  }
}
