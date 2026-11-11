/// Deep Tarot passes (preserved value of retired Gems, 2026-11-11): a
/// non-member may open Deep Tarot while the SERVER holds a pass for them.
/// The client only reads its own count (`GET /v1/deep-tarot/passes`) to
/// decide whether to offer Deep Tarot; the server reserves the pass on every
/// reading and refuses without one. A count is never sent, never invented.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import '../../premium/services/premium_billing_config.dart';
import '../../premium/services/premium_denial_signal.dart';

abstract class DeepTarotPassService {
  /// Server count for the signed-in account; null when unknown (offline,
  /// 401/503, older backend without the route).
  Future<int?> fetchAvailable();
}

class HttpDeepTarotPassService implements DeepTarotPassService {
  HttpDeepTarotPassService({
    required this.url,
    this.accessTokenProvider,
    this.appCheckTokenProvider,
    http.Client? client,
  }) : _client = client ?? http.Client();

  static const appCheckHeader = 'X-Firebase-AppCheck';

  /// Same backend host as billing verification.
  static String? resolveUrl({bool? releaseLocked}) {
    final verify = PremiumBillingConfig.resolveVerifyUrl(releaseLocked: releaseLocked);
    final uri = Uri.tryParse(verify ?? '');
    if (uri == null || !uri.hasScheme) return null;
    return uri.replace(path: '/v1/deep-tarot/passes', query: null).toString();
  }

  final String? url;
  final Future<String?> Function()? accessTokenProvider;
  final Future<String?> Function()? appCheckTokenProvider;
  final http.Client _client;

  @override
  Future<int?> fetchAvailable() async {
    final target = url;
    if (target == null || target.isEmpty) return null;
    try {
      final headers = <String, String>{};
      final token = (await accessTokenProvider?.call())?.trim();
      if (token != null && token.isNotEmpty && !token.startsWith('sk-')) {
        headers['Authorization'] = 'Bearer $token';
      }
      String? appCheck;
      try {
        appCheck = (await appCheckTokenProvider?.call())?.trim();
      } catch (_) {
        appCheck = null;
      }
      if (appCheck != null && appCheck.isNotEmpty) headers[appCheckHeader] = appCheck;
      final response = await _client
          .get(Uri.parse(target), headers: headers)
          .timeout(const Duration(seconds: 15));
      if (response.statusCode != 200) return null;
      final body = jsonDecode(response.body);
      if (body is! Map) return null;
      final available = body['available'];
      if (available is int && available >= 0) return available;
      return null;
    } catch (_) {
      return null;
    }
  }
}

/// In-memory, per-session view of the server count. Never persisted, so an
/// account switch can never carry another account's passes; the server is
/// asked again at every Deep Tarot entry.
class DeepTarotPassStatus extends ChangeNotifier {
  DeepTarotPassStatus(this._service) {
    _denials = PremiumDenialSignal.stream.listen((_) => unawaited(refresh()));
  }

  final DeepTarotPassService _service;
  late final StreamSubscription<void> _denials;
  int? _available;
  bool _disposed = false;

  /// Last server answer; null = unknown (treated as no pass).
  int? get available => _available;
  bool get hasPass => (_available ?? 0) > 0;

  /// Asks the server. On failure keeps "unknown" (never assumes a pass).
  Future<int?> refresh() async {
    final value = await _service.fetchAvailable();
    if (_disposed) return value;
    _available = value;
    notifyListeners();
    return value;
  }

  @override
  void dispose() {
    _disposed = true;
    unawaited(_denials.cancel());
    super.dispose();
  }
}
