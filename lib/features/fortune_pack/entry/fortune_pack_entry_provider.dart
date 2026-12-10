/// Live binding. Tests override this so the store plugin is never touched.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../../core/storage/platform_secure_storage.dart';
import '../purchase/fortune_pack_recovery.dart';
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/api/api_endpoints.dart';
import '../../../core/api/local_api_base.dart';
import '../../../core/config/app_config.dart';
import 'fortune_pack_entry_binding.dart';
import 'fortune_pack_http_server.dart';
import 'fortune_pack_live_binding.dart';
import 'fortune_pack_plugin_store.dart';

final fortunePackBalanceEpochProvider = StateProvider<int>((ref) => 0);

final fortunePackEntryBindingProvider = Provider<FortunePackEntryBinding>((
  ref,
) {
  // A screen must not crash, and must not open a store, before config exists.
  if (!AppConfig.isInitialized) {
    return const ClosedFortunePackEntryBinding();
  }
  final store = InAppPurchase.instance;
  final plugin = PluginFortunePackStore(store);
  final server = HttpFortunePackServer(
    verifyUrl: ApiEndpoints.fortunePackVerify,
    accountTagUrl: ApiEndpoints.fortunePackAccountTag,
    accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    // IOS-REL-04C: resolved per request (iOS review session aware).
    verifyUrlResolver: () => ApiEndpoints.fortunePackVerify,
    accountTagUrlResolver: () => ApiEndpoints.fortunePackAccountTag,
  );
  final recovery = FortunePackRecovery(
    store: plugin,
    server: server,
    storage: PlatformSecureStorage(),
    restore: store.restorePurchases,
    currentUid: () => ref.read(authServiceProvider).currentUserId,
    currentOrigin: resolveOraclyApiBase,
    platform: defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
    onChanged: () => ref.read(fortunePackBalanceEpochProvider.notifier).state++,
  );
  if (!kIsWeb &&
      (defaultTargetPlatform == TargetPlatform.android ||
          defaultTargetPlatform == TargetPlatform.iOS)) {
    recovery.start();
  }
  ref.onDispose(recovery.dispose);
  return LiveFortunePackEntryBinding(
    recovery: recovery,
    accessUrl: ApiEndpoints.fortunePackAccess,
    recoverUrl: ApiEndpoints.fortunePackRecover,
    accessUrlResolver: () => ApiEndpoints.fortunePackAccess,
    recoverUrlResolver: () => ApiEndpoints.fortunePackRecover,
    accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    currentUid: () => ref.read(authServiceProvider).currentUserId,
    server: server,
    store: plugin,
    queryProducts: store.queryProductDetails,
  );
});
