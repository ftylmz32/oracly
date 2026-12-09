/// Privacy toggles that already live in settings storage.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../../app/providers/app_providers.dart';
import '../../../../core/copy/transparency_copy.dart';
import '../../../premium/models/personalization_models.dart';
import '../../../premium/presentation/widgets/settings_tiles.dart';
import '../../../ai/production/oracly_ai_providers.dart';
import '../../providers/privacy_control_providers.dart';
import '../../services/ai_consent_sync.dart';
import '../../services/third_party_ai_consent.dart';

class PrivacyPreferenceToggles extends ConsumerWidget {
  const PrivacyPreferenceToggles({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final settings = ref.watch(settingsProvider).valueOrNull ??
        const PersonalizationSettings();
    final aiAllowed = ref.watch(thirdPartyAiConsentProvider);
    return Column(
      children: [
        SettingsToggleTile(
          icon: Icons.insights_outlined,
          title: TransparencyCopy.analyticsTitle,
          subtitle: TransparencyCopy.analyticsSubtitle,
          value: settings.analyticsEnabled,
          onChanged: (enabled) async {
            await ref.read(settingsProvider.notifier).saveSettings(
                  settings.copyWith(analyticsEnabled: enabled),
                );
            ref.invalidate(privacyControlSnapshotProvider);
          },
        ),
        SettingsToggleTile(
          icon: Icons.hub_outlined,
          title: TransparencyCopy.aiShareTitle,
          subtitle: TransparencyCopy.aiShareSubtitle,
          value: aiAllowed,
          onChanged: (enabled) async {
            final storage = ref.read(localStorageProvider);
            final state = ref.read(thirdPartyAiConsentProvider.notifier);
            // D-225: withdrawal stops local sends at once, even offline; the
            // server record is then updated through the same route.
            if (!enabled) {
              await ThirdPartyAiConsent.save(storage, false);
              state.state = false;
            }
            final published = await publishAiConsent(
              allowed: enabled,
              endpoint: aiConsentEndpointFor(
                ref.read(aiRuntimeConfigProvider).resolvedProxyUrl,
              ),
              token: () => ref.read(tokenManagerProvider).getAccessToken(),
            );
            if (!enabled || !published) return;
            await ThirdPartyAiConsent.save(storage, true);
            state.state = true;
          },
        ),
      ],
    );
  }
}
