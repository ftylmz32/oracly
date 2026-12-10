/// Billing port provider - real store on mobile when products load.
library;

import 'dart:async';

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/auth/user_local_data_isolation.dart';
import '../../../core/config/ios_review_session_router.dart';
import '../../../core/domain/repositories/premium_repository.dart';
import '../models/premium_purchase_credentials.dart';
import '../services/premium_purchase_port.dart';
import '../services/store_iap_client.dart';
import '../services/premium_store_test_env_io.dart'
    if (dart.library.html) '../services/premium_store_test_env_stub.dart';
import '../services/premium_account_tag_client.dart';
import '../services/premium_billing_config.dart';
import '../services/store_premium_purchase.dart';
import '../services/unavailable_premium_purchase.dart';

/// Mobile: [StorePremiumPurchase] (purchase needs catalogue; restore needs store).
/// Desktop/web/tests: closed store - honest unavailable UI.
final premiumPurchasePortProvider = Provider<PremiumPurchasePort>((ref) {
  if (premiumStoreUnderFlutterTest ||
      !StorePremiumPurchase.supportedPlatform) {
    return const UnavailablePremiumPurchase();
  }
  final verifyUrl = PremiumBillingConfig.resolveVerifyUrl();
  final port = createStorePremiumPurchase(
    () => ref.read(premiumRepositoryProvider),
    playAccountTag: verifyUrl == null
        ? null
        : () {
            final liveUrl = PremiumBillingConfig.resolveVerifyUrl() ?? verifyUrl;
            return requestPremiumAccountTag(
              verifyUrl: liveUrl,
              token: () => ref.read(tokenManagerProvider).getAccessToken(),
            );
          },
    // iOS always gets a token source: no verify URL -> null -> no purchase.
    appleAccountToken: () async {
      if (IosReviewSessionRouter.isFinancialRoutingBlocked) return null;
      final liveUrl = PremiumBillingConfig.resolveVerifyUrl() ?? verifyUrl;
      if (liveUrl == null) return null;
      return (await requestPremiumAccountTags(
        verifyUrl: liveUrl,
        token: () => ref.read(tokenManagerProvider).getAccessToken(),
      ))?.appleAccountToken;
    },
  );
  ref.onDispose(() => unawaited(port.dispose()));
  return port;
});

/// The production store port: always wired with durable recovery
/// persistence, so no terminal store event is finished before its proof is
/// saved for the current owner.
StorePremiumPurchase createStorePremiumPurchase(
  PremiumRepository Function() currentRepository, {
  StoreIapClient? client,
  Future<String?> Function()? playAccountTag,
  Future<String?> Function()? appleAccountToken,
}) {
  return StorePremiumPurchase(
    client: client,
    playAccountTag: playAccountTag,
    appleAccountToken: appleAccountToken,
    persistRetryCredentials: (credentials) =>
        persistPurchaseRecovery(currentRepository, credentials),
  );
}

/// Saves store-acknowledged purchase proof as UNVERIFIED recovery material
/// for the CURRENT owner. The repository is resolved at call time because
/// [premiumRepositoryProvider] is rebuilt per owner while this port lives
/// for the whole session. Runs inside the owner-scoped mutation gate so it
/// cannot interleave with an account-switch wipe. Throws when the owner is
/// not isolated: nothing durable was written, so the caller must not finish
/// the store transaction (and never writes into another owner's storage).
Future<void> persistPurchaseRecovery(
  PremiumRepository Function() currentRepository,
  PremiumPurchaseCredentials credentials,
) {
  return UserLocalDataIsolation.runOwnerScopedMutation(() async {
    final repository = currentRepository();
    if (repository is PremiumOwnerBoundary &&
        !(repository as PremiumOwnerBoundary).ownerAccessReady) {
      throw StateError('premium owner boundary not isolated');
    }
    await repository.savePurchaseCredentials(credentials);
  });
}
