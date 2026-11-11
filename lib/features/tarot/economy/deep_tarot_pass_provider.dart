/// Riverpod wiring for the server-held Deep Tarot pass count.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/auth/firebase/firebase_app_check_token.dart';
import 'deep_tarot_pass_service.dart';

final deepTarotPassServiceProvider = Provider<DeepTarotPassService>((ref) {
  final tokenManager = ref.watch(tokenManagerProvider);
  return HttpDeepTarotPassService(
    url: HttpDeepTarotPassService.resolveUrl(),
    accessTokenProvider: tokenManager.getAccessToken,
    appCheckTokenProvider: () => FirebaseAppCheckToken.resolve(),
  );
});

final deepTarotPassStatusProvider = ChangeNotifierProvider<DeepTarotPassStatus>(
  (ref) => DeepTarotPassStatus(ref.watch(deepTarotPassServiceProvider)),
);
