/// Production transport — Flutter → ORACLY proxy. Never sends OpenAI keys.
library;

// ignore_for_file: prefer_initializing_formals

import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;

import '../../../../core/auth/auth_service.dart';
import '../../../../core/auth/firebase/firebase_auth_gateway.dart';
import '../../../premium/services/premium_denial_signal.dart';
import '../../../privacy/services/third_party_ai_consent.dart';
import '../ai_failure.dart';
import '../soulmate_client_timeout.dart';
import '../ai_outcome.dart';
import '../ai_proxy_readiness.dart';
import '../ai_runtime_config.dart';
import 'ai_error_mapper.dart';
import 'ai_operation.dart';
import 'ai_proxy_request.dart';
import 'ai_proxy_response_parser.dart';
import 'ai_transport.dart';
import 'ai_token_reader.dart';
import 'proxy_ai_headers.dart';
import 'proxy_ai_transport_log.dart';

/// Coffee/Palm analysis chains a vision "observer" call and a text
/// "writer" call server-side — genuinely 60-90s+ under real load, the
/// same order of magnitude as Soulmate's image generation, not the
/// single-call chat/dream-analysis operations `configTimeout` (45s
/// default) is sized for. Real-device evidence: a Palm analysis that
/// completed successfully server-side at ~62.5s was still marked
/// `failed` client-side because the old 45s HTTP timeout fired first —
/// the backend result arrived, but the operation had already been
/// closed out as failed, so the client never observed a genuine
/// success. Giving these operations the same longer client wait
/// Soulmate already uses (still bounded well under Cloud Run's ceiling)
/// fixes that without touching the pipeline's own latency.
@visibleForTesting
Duration proxyAiClientTimeoutFor(
  AiOperation operation, {
  required Duration imageTimeout,
  required Duration configTimeout,
}) {
  return switch (operation) {
    // D-224: server Dream route allows 135s; client waits 135 + 15 margin
    // (under the 175s Cloud Run ceiling) so it never closes first.
    AiOperation.dreamAnalysis => const Duration(seconds: 150),
    AiOperation.soulmateDraw ||
    AiOperation.coffeeAnalysis ||
    AiOperation.palmAnalysis =>
      SoulmateClientTimeout.wait(imageTimeout),
    _ => configTimeout,
  };
}

class ProxyAiTransport implements AiTransport {
  ProxyAiTransport({
    required AiRuntimeConfig config,
    AuthService? auth,
    AiTokenReader? accessToken,
    AiTokenReader? appCheckToken,
    FirebaseAuthGateway? liveGateway,
    http.Client? client,
    bool Function()? consentGranted,
  })  : _config = config,
        _auth = auth,
        _client = client ?? http.Client(),
        _accessToken = accessToken,
        _appCheckToken = appCheckToken,
        _liveGateway = liveGateway,
        _consentGranted = consentGranted;

  final AiRuntimeConfig _config;
  final AuthService? _auth;
  final http.Client _client;
  final AiTokenReader? _accessToken;
  final AiTokenReader? _appCheckToken;
  final FirebaseAuthGateway? _liveGateway;
  final bool Function()? _consentGranted;

  @override
  Future<AiOutcome<Map<String, dynamic>>> execute(
    AiProxyRequest request,
  ) async {
    final proxy = _config.resolvedProxyUrl;
    if (proxy == null || proxy.isEmpty) {
      return AiOutcome.failure(AiFailure.noConfiguration());
    }
    final blocked = await AiProxyReadiness.ensure(
      config: _config,
      auth: _auth,
      accessToken: _accessToken,
      appCheckToken: _appCheckToken,
      liveGateway: _liveGateway,
    ).timeout(AiProxyReadiness.preflightLimit, onTimeout: AiFailure.authPending);
    if (blocked != null) {
      ProxyAiTransportLog.preflight(request.operation, blocked.kind.name);
      return AiOutcome.failure(blocked);
    }
    final headers = await ProxyAiHeaders.build(
      config: _config,
      request: request,
      accessToken: _accessToken,
      appCheckToken: _appCheckToken,
      liveGateway: _liveGateway,
    );
    if (headers == null) {
      ProxyAiTransportLog.preflight(request.operation, 'appCheck');
      return AiOutcome.failure(AiFailure.appCheck());
    }
    final consent = _consentGranted;
    if (consent != null && !consent()) {
      return AiOutcome.failure(AiFailure.thirdPartyConsent());
    }
    if (consent != null) headers[ThirdPartyAiConsent.header] = '1';
    final started = DateTime.now();
    try {
      ProxyAiTransportLog.send(
        operation: request.operation,
        headers: headers,
        endpoint: proxy,
      );
      final response = await _client
          .post(
            Uri.parse(proxy),
            headers: headers,
            body: jsonEncode(request.toJson()),
          )
          .timeout(
            proxyAiClientTimeoutFor(
              request.operation,
              imageTimeout: _config.imageTimeout,
              configTimeout: _config.timeout,
            ),
          );
      final image = request.payload['imageBase64'];
      if (response.statusCode != 200) {
        final failure = _failureFromHttpResponse(response);
        ProxyAiTransportLog.httpStatus(
          operation: request.operation,
          status: response.statusCode,
          started: started,
          imagePresent: image is String && image.isNotEmpty,
          errorCode: _errorCodeFromBody(response.body),
          responseBody: response.body,
        );
        ProxyAiTransportLog.resultError(
          operation: request.operation,
          kind: failure.kind.name,
          errorCode: _errorCodeFromBody(response.body),
        );
        return AiOutcome.failure(failure);
      }
      ProxyAiTransportLog.httpStatus(
        operation: request.operation,
        status: response.statusCode,
        started: started,
        imagePresent: image is String && image.isNotEmpty,
      );
      final parsed = AiProxyResponseParser.parse(response.body);
      parsed.when(
        success: (_) {},
        error: (failure) {
          ProxyAiTransportLog.resultError(
            operation: request.operation,
            kind: failure.kind.name,
            errorCode: _errorCodeFromBody(response.body),
          );
          ProxyAiTransportLog.parseError(
            operation: request.operation,
            reason: 'envelope_error kind=${failure.kind.name}',
            responseBody: response.body,
          );
        },
      );
      return parsed;
    } on TimeoutException {
      return _caught(request, 'timeout', AiFailure.timeout());
    } on SocketException {
      return _caught(request, 'network', AiFailure.network());
    } on http.ClientException {
      return _caught(request, 'network', AiFailure.network());
    } on FormatException catch (error, stackTrace) {
      ProxyAiTransportLog.parseError(
        operation: request.operation,
        reason: 'invalid_json exception=${error.runtimeType}',
      );
      ProxyAiTransportLog.caught(
        request.operation,
        'invalid_json',
        error: error,
        stackTrace: stackTrace,
      );
      return AiOutcome.failure(AiFailure.invalidResponse());
    } catch (error, stackTrace) {
      return _caught(
        request,
        'providerError',
        AiFailure.providerError(),
        error: error,
        stackTrace: stackTrace,
      );
    }
  }

  static AiFailure _failureFromHttpResponse(http.Response response) {
    try {
      final decoded = jsonDecode(response.body);
      final envelope = AiProxyResponseParser.asStringMap(decoded);
      if (envelope != null && envelope['success'] == false) {
        final error = AiProxyResponseParser.asStringMap(envelope['error']);
        final code = error?['code'] as String?;
        // Server Premium gate refused (Deep Tarot / Soulmate / Luna): let the
        // Premium status re-verify so a stale "Premium" UI heals itself.
        if (PremiumDenialSignal.isPremiumDenial(response.statusCode, code)) {
          PremiumDenialSignal.notify();
        }
        return AiErrorMapper.fromCode(code);
      }
    } catch (_) {}
    return AiErrorMapper.fromStatus(response.statusCode);
  }

  static String? _errorCodeFromBody(String body) {
    try {
      final decoded = jsonDecode(body);
      final envelope = AiProxyResponseParser.asStringMap(decoded);
      if (envelope == null || envelope['success'] != false) return null;
      final error = AiProxyResponseParser.asStringMap(envelope['error']);
      final code = error?['code'];
      return code is String && code.isNotEmpty ? code : null;
    } catch (_) {
      return null;
    }
  }

  AiOutcome<Map<String, dynamic>> _caught(
    AiProxyRequest request,
    String tag,
    AiFailure failure, {
    Object? error,
    StackTrace? stackTrace,
  }) {
    ProxyAiTransportLog.caught(
      request.operation,
      tag,
      error: error,
      stackTrace: stackTrace,
    );
    return AiOutcome.failure(failure);
  }
}
