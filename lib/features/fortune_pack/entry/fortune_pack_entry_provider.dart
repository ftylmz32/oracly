/// Live binding. Tests override this so the store plugin is never touched.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/api/api_endpoints.dart';
import 'fortune_pack_entry_binding.dart';
import 'fortune_pack_http_server.dart';
import 'fortune_pack_live_binding.dart';
import 'fortune_pack_plugin_store.dart';

final fortunePackEntryBindingProvider = Provider<FortunePackEntryBinding>((ref) {
  final store = InAppPurchase.instance;
  return LiveFortunePackEntryBinding(
    accessUrl: ApiEndpoints.fortunePackAccess,
    recoverUrl: ApiEndpoints.fortunePackRecover,
    accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    currentUid: () => ref.read(authServiceProvider).currentUserId,
    server: HttpFortunePackServer(
      verifyUrl: ApiEndpoints.fortunePackVerify,
      accountTagUrl: ApiEndpoints.fortunePackAccountTag,
      accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    ),
    store: PluginFortunePackStore(store),
    queryProducts: store.queryProductDetails,
  );
});
