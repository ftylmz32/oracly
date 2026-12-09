/// Real Play Billing / StoreKit purchase port via in_app_purchase.
library;

import 'package:flutter/foundation.dart';
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../../core/config/commerce_policy.dart';
import '../../../core/domain/models/premium_plan.dart';
import '../../fortune_pack/purchase/fortune_pack_purchase_param.dart'
    show fortunePluginSignsAppleAccountToken;
import '../models/premium_purchase_credentials.dart';
import '../models/premium_purchase_result.dart';
import '../models/store_catalog_snapshot.dart';
import 'premium_plan_availability.dart';
import 'premium_purchase_param.dart';
import 'premium_purchase_port.dart';
import 'premium_store_catalog.dart';
import 'store_catalog_query.dart';
import 'store_iap_client.dart';
import 'store_premium_purchase_session.dart';

class StorePremiumPurchase
    implements PremiumPurchasePort, StoreCatalogDiagnosticsSource {
  StorePremiumPurchase({
    InAppPurchase? iap,
    StoreIapClient? client,
    PersistRetryCredentials? persistRetryCredentials,
    this.playAccountTag,
    this.appleAccountToken,
    bool Function()? signsAppleAccountToken,
    bool Function()? allowsNewPurchase,
  }) : _allowsNewPurchase =
           allowsNewPurchase ?? (() => CommercePolicy.allowsNewPurchase),
       _iap = client ?? PluginStoreIapClient(iap),
       _signsAppleAccountToken =
           signsAppleAccountToken ?? fortunePluginSignsAppleAccountToken,
       // ignore: prefer_initializing_formals
       _persistRetryCredentials = persistRetryCredentials;

  /// Asks the server to remember this account before the Play sheet opens.
  /// Null keeps the previous purchase request for older call sites.
  final Future<String?> Function()? playAccountTag;

  /// iOS: server-issued UUID signed into the StoreKit 2 transaction.
  final Future<String?> Function()? appleAccountToken;
  final bool Function() _signsAppleAccountToken;

  /// D-202 — [CommercePolicy]; checked before any store purchase call.
  final bool Function() _allowsNewPurchase;

  final StoreIapClient _iap;

  /// Durable UNVERIFIED recovery store. Production always supplies it.
  final PersistRetryCredentials? _persistRetryCredentials;

  /// Whether terminal events are persisted before store completion.
  @visibleForTesting
  bool get persistsRecovery => _persistRetryCredentials != null;

  final StorePremiumPurchaseSession _session = StorePremiumPurchaseSession();

  /// True when the IAP plugin/store reports available (restore may proceed).
  bool _storeAvailable = false;

  /// True when at least one requested product loaded (purchase may proceed).
  bool _configured = false;
  final Map<String, ProductDetails> _products = {};
  StoreCatalogSnapshot? _catalogSnapshot;

  @override
  bool get isConfigured => _configured;

  /// Store/plugin ready independent of product catalogue success.
  @override
  bool get canAttemptRestore => _storeAvailable;

  @override
  StoreCatalogSnapshot? get catalogSnapshot => _catalogSnapshot;

  /// Non-null only for products the store actually returned.
  @override
  String? priceLabel(PremiumPlanKind plan) =>
      _products[PremiumStoreCatalog.idFor(plan)]?.price;

  Future<void> dispose() => _session.cancel();

  @override
  Future<void> prepare() async {
    try {
      final load = await StoreCatalogQuery.load(
        _iap,
        PremiumPlanAvailability.storeQueryIds(),
        onAvailable: _listen,
      );
      _storeAvailable = load.storeAvailable;
      _catalogSnapshot = load.snapshot;
      _products
        ..clear()
        ..addEntries(load.products.map((p) => MapEntry(p.id, p)));
    } catch (error) {
      _storeAvailable = false;
      _products.clear();
      _catalogSnapshot = StoreCatalogSnapshot(
        at: DateTime.now().toUtc(),
        storeAvailable: false,
        availabilityExceptionType: StoreCatalogSnapshot.exceptionType(error),
      );
    }
    _configured = _products.isNotEmpty;
  }

  @override
  Future<PremiumPurchaseResult> purchase(PremiumPlanKind plan) async {
    // D-202: no new purchase where the paid service cannot be delivered
    // (internal, AI off). Restore below is unaffected.
    if (!_allowsNewPurchase()) return PremiumPurchaseResult.unavailable();
    if (!_configured) return PremiumPurchaseResult.unavailable();
    if (!PremiumPlanAvailability.isPurchasable(plan)) {
      return PremiumPurchaseResult.unavailable();
    }
    final product = _products[PremiumStoreCatalog.idFor(plan)];
    if (product == null) return PremiumPurchaseResult.unavailable();
    if (!_session.begin(expected: plan, restore: false)) {
      return PremiumPurchaseResult.failed();
    }
    try {
      final param = await premiumPurchaseParam(
        product: product,
        ios: defaultTargetPlatform == TargetPlatform.iOS,
        signsAppleAccountToken: _signsAppleAccountToken,
        playAccountTag: playAccountTag,
        appleAccountToken: appleAccountToken,
      );
      if (param == null) return PremiumPurchaseResult.failed();
      final started = await _iap.buyNonConsumable(purchaseParam: param);
      if (!started) return PremiumPurchaseResult.failed();
      return await _session.wait(const Duration(seconds: 120));
    } catch (_) {
      return PremiumPurchaseResult.failed();
    } finally {
      _session.end();
    }
  }

  @override
  Future<PremiumPurchaseResult> restore() async {
    // Restore needs the store/plugin, not a successful product catalogue query.
    if (!_storeAvailable) return PremiumPurchaseResult.restoreUnavailable();
    _listen();
    if (!_session.begin(restore: true)) {
      return PremiumPurchaseResult.restoreFailed();
    }
    try {
      await _iap.restorePurchases();
      return await _session.wait(const Duration(seconds: 45));
    } catch (_) {
      return PremiumPurchaseResult.restoreFailed();
    } finally {
      _session.end();
    }
  }

  @override
  Future<PremiumPurchaseResult?> consumeUnsolicitedGrant() async {
    return _session.takeUnsolicitedGrant();
  }

  Future<void> finishVerifiedAndroid(PremiumPurchaseCredentials? credentials) async {
    final token = credentials?.purchaseToken ?? '';
    if (credentials?.platform != 'android' || token.isEmpty) return;
    await _session.androidHold.finish(token, _iap.completePurchase);
  }

  void _listen() => _session.listen(_iap, _persistRetryCredentials);

  static bool get supportedPlatform {
    if (kIsWeb) return false;
    return defaultTargetPlatform == TargetPlatform.android ||
        defaultTargetPlatform == TargetPlatform.iOS;
  }
}
