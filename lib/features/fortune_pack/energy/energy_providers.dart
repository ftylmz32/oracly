/// Energy is live only in a Play QA build on a phone; the server routes exist
/// only on the Play QA service. Tests override these providers.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/api/local_api_base.dart';
import '../../../core/auth/firebase/firebase_app_check_token.dart';
import '../../../core/config/app_config.dart';
import '../../../core/config/app_environment.dart';
import '../../../core/providers/backend_providers.dart' as backend;
import '../../../core/storage/platform_secure_storage.dart';
import '../entry/fortune_pack_plugin_store.dart';
import '../purchase/fortune_pack_recovery.dart';
import 'energy_balance.dart';
import 'energy_pack_server.dart';
import 'energy_purchases.dart';
import 'energy_wallet_client.dart';

const _productionEnergyEnabled = bool.fromEnvironment(
  'ORACLY_ENERGY_PRODUCTION_ENABLED',
  defaultValue: false,
);

bool energyLiveBuild({bool? productionEnergyEnabled}) {
  if (!AppConfig.isInitialized || kIsWeb) return false;
  if (defaultTargetPlatform != TargetPlatform.android &&
      defaultTargetPlatform != TargetPlatform.iOS) {
    return false;
  }
  final env = AppConfig.instance.environment;
  if (env.isPlayQa) return true;
  final prodAllowed = productionEnergyEnabled ?? _productionEnergyEnabled;
  return env == AppEnvironment.production && prodAllowed;
}

final energyWalletProvider = Provider<EnergyWalletClient?>((ref) {
  if (!energyLiveBuild()) return null;
  return EnergyWalletClient(
    accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    appCheckToken: FirebaseAppCheckToken.current,
  );
});

/// Server balance of the signed-in account; unavailable until it answers.
final energyBalanceProvider = FutureProvider<EnergyBalance>((ref) async {
  final wallet = ref.watch(energyWalletProvider);
  if (wallet == null) return const EnergyBalance.unavailable();
  ref.watch(
    backend.firebaseAuthUserProvider
        .select((u) => (u.valueOrNull?.uid, u.valueOrNull?.isAnonymous)),
  );
  return await wallet.balance() ?? const EnergyBalance.unavailable();
});

/// Guest (anonymous) accounts neither earn nor buy energy.
final energySignedInProvider = Provider<bool Function()>((ref) {
  ref.watch(backend.firebaseAuthUserProvider);
  return () => !ref.read(authServiceProvider).isCurrentUserAnonymous;
});

/// Watched from the app root, so unfinished energy purchases are settled at
/// launch. The store re-send (restore) is issued once per account by the
/// fortune pack recovery on the same purchase stream.
final energyPurchasesProvider = Provider<EnergyPurchases?>((ref) {
  if (!energyLiveBuild()) return null;
  final store = InAppPurchase.instance;
  final plugin = PluginFortunePackStore(store);
  final server = HttpEnergyPackServer(
    accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    appCheckToken: FirebaseAppCheckToken.current,
  );
  // Guest (anonymous) sessions must not settle or recover store purchases.
  String? uid() {
    final auth = ref.read(authServiceProvider);
    if (auth.isCurrentUserAnonymous) return null;
    return auth.currentUserId;
  }
  final recovery = FortunePackRecovery(
    store: plugin,
    server: server,
    storage: PlatformSecureStorage(),
    currentUid: uid,
    currentOrigin: resolveOraclyApiBase,
    platform: defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
    onChanged: () => ref.invalidate(energyBalanceProvider),
    productIds: EnergyRules.packs.keys.toSet(),
    storageKey: 'energy_pack_unfinished_v1',
  );
  recovery.start();
  ref.onDispose(recovery.dispose);
  return EnergyPurchases(
    store: plugin,
    server: server,
    recovery: recovery,
    currentUid: uid,
    signedIn: ref.read(energySignedInProvider),
    queryProducts: store.queryProductDetails,
  );
});
