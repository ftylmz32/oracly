/// Resolves the review-access service and its local cache repository.
library;

import 'package:firebase_core/firebase_core.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/auth/firebase/firebase_app_check_token.dart';
import '../../../core/auth/firebase/firebase_auth_bootstrap.dart';
import '../../../core/auth/firebase/firebase_auth_gateway.dart';
import '../../../core/auth/firebase/live_firebase_auth_gateway.dart';
import '../../../core/data/repositories/review_access_repository.dart';
import '../../../core/providers/backend_providers.dart' as backend;
import '../services/review_access_auth_token.dart';
import '../services/review_access_config.dart';
import '../services/review_access_service.dart';

final reviewAccessRepositoryProvider = Provider<ReviewAccessRepository>((ref) {
  return ReviewAccessRepository(
    ref.watch(localStorageProvider),
    secureStorage: ref.watch(secureStorageProvider),
  );
});

final reviewAccessServiceProvider = Provider<ReviewAccessService>((ref) {
  final url = ReviewAccessConfig.resolveActivateUrl();
  final tokenManager = ref.watch(tokenManagerProvider);
  final watchedGateway = ref.watch(backend.firebaseAuthGatewayProvider);
  // The live Firebase session, resolved at CALL time (not when this provider
  // was first built, possibly before Firebase Auth was ready).
  FirebaseAuthGateway? liveGateway() {
    if (watchedGateway != null && watchedGateway.isInitialized) return watchedGateway;
    return FirebaseAuthBootstrap.isReady && Firebase.apps.isNotEmpty
        ? LiveFirebaseAuthGateway()
        : null;
  }

  return HttpReviewAccessService(
    activateUrl: url,
    accessTokenProvider: () => ReviewAccessAuthToken.resolve(
      liveGateway: liveGateway,
      stored: tokenManager.getAccessToken,
    ),
    appCheckTokenProvider: () => FirebaseAppCheckToken.resolve(),
  );
});
