/// Privacy Control Center — providers.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/providers/backend_providers.dart'
    show localDataOwnerEpochProvider;
import '../../../core/auth/account_deletion_server_scope.dart';
import '../../../core/auth/account_deletion_service.dart';
import '../../../core/domain/models/user_profile.dart';
import '../../discovery_journal/providers/discovery_journal_providers.dart';
import '../../favorite_moments/providers/favorite_moments_providers.dart';
import '../../premium/models/personalization_models.dart';
import '../models/privacy_control_snapshot.dart';
import '../services/account_deletion_code_service.dart';
import '../services/privacy_control_service.dart';
import '../services/privacy_control_snapshot_builder.dart';
import '../services/third_party_ai_consent.dart';
import '../../reading_operation/providers/reading_live_provider.dart';

final thirdPartyAiConsentProvider = StateProvider<bool>((ref) {
  ref.watch(localDataOwnerEpochProvider);
  return ThirdPartyAiConsent.allows(ref.watch(localStorageProvider));
});

final privacyControlServiceProvider = Provider<PrivacyControlService>((ref) {
  return PrivacyControlService(
    history: ref.watch(historyServiceProvider),
    favorites: ref.watch(favoriteMomentsServiceProvider),
    personalMemory: ref.watch(personalMemoryServiceProvider),
    birthCharts: ref.watch(birthChartRepositoryProvider),
    storage: ref.watch(localStorageProvider),
  );
});

/// D-200 / D-201 — one environment decision for every deletion entry point
/// (confirm flow before re-auth, in-app deletion, web deletion code).
final accountDeletionAllowedProvider = Provider<bool Function()>(
  (ref) => () => AccountDeletionServerScope.allowsServerDelete,
);

final accountDeletionServiceProvider = Provider<AccountDeletionService>((ref) {
  final send = ref.watch(readingOperationSenderProvider);
  return AccountDeletionService(
    auth: ref.watch(authServiceProvider),
    storage: ref.watch(localStorageProvider),
    secureStorage: ref.watch(secureStorageProvider),
    serverDeletionAllowed: ref.watch(accountDeletionAllowedProvider),
    deleteServerData: (expectedTargetUid) async {
      if (send == null) return false;
      // The backend independently re-derives whose data to delete from
      // the verified auth token alone — this field is only an anti-race
      // ASSERTION the backend rejects on if it doesn't match, never an
      // authorization mechanism.
      final response = await send('POST', '/v1/account/deletion', {
        'expectedTargetUid': expectedTargetUid,
      });
      final data = response?.json?['data'];
      return response?.statusCode == 202 &&
          data is Map &&
          data['status'] == 'accepted';
    },
  );
});

/// v13 — one-time web deletion code for this signed-in account.
final accountDeletionCodeServiceProvider = Provider<AccountDeletionCodeService>(
  (ref) => AccountDeletionCodeService(
    send: ref.watch(readingOperationSenderProvider),
    deletionAllowed: ref.watch(accountDeletionAllowedProvider),
  ),
);

final privacyControlSnapshotProvider = FutureProvider<PrivacyControlSnapshot>((
  ref,
) async {
  final profile =
      ref.watch(userProfileProvider).valueOrNull ?? const UserProfileModel();
  final settings =
      ref.watch(settingsProvider).valueOrNull ??
      const PersonalizationSettings();
  final journal = await ref.watch(discoveryJournalEntriesProvider.future);
  final languageCode = ref.watch(appLocaleProvider).languageCode;

  return PrivacyControlSnapshotBuilder.build(
    favorites: ref.watch(favoriteMomentsServiceProvider),
    personalMemory: ref.watch(personalMemoryServiceProvider),
    legacyMemory: ref.watch(memoryServiceProvider),
    profile: profile,
    settings: settings,
    discoveryCount: journal.length,
    languageCode: languageCode,
  );
});
