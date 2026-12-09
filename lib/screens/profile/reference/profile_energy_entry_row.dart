/// Direct entry to the approved Energy screen on Profile (Play QA only).
/// Production builds return SizedBox.shrink — production guard stays closed.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/app_text_styles.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../features/fortune_pack/energy/energy_copy.dart';
import '../../../features/fortune_pack/energy/energy_providers.dart';
import '../../../features/fortune_pack/energy/energy_ritual_entry.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'profile_reference_card_shell.dart';
import 'profile_reference_tokens.dart';
import 'profile_surface_weight.dart';

class ProfileEnergyEntryRow extends ConsumerWidget {
  const ProfileEnergyEntryRow({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!energyLiveBuild()) return const SizedBox.shrink();
    final balance = ref.watch(energyBalanceProvider).valueOrNull;
    final subtitle = balance != null && balance.verified != null
        ? EnergyCopy.have(balance.verified!)
        : EnergyCopy.unknown;
    return Padding(
      padding: EdgeInsets.only(bottom: ProfileReferenceTokens.afterHighlight),
      child: ProfileReferenceCardShell(
        weight: ProfileSurfaceWeight.story,
        padding: EdgeInsets.zero,
        child: OraclyPressable(
          onTap: () => EnergyRitualEntry.open(context),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
            child: Row(
              children: [
                Icon(
                  Icons.auto_awesome_rounded,
                  size: 20,
                  color: OraclyChrome.goldLight.withValues(alpha: 0.92),
                ),
                SizedBox(width: AppSpacing.s12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        EnergyCopy.open,
                        style: AppTextStyles.labelLarge.copyWith(
                          fontWeight: FontWeight.w600,
                          color: OraclyChrome.goldLight.withValues(alpha: 0.94),
                        ),
                      ),
                      SizedBox(height: AppSpacing.s4),
                      Text(
                        subtitle,
                        softWrap: true,
                        style: ReadingTypography.bodyCore(
                          color: OraclyChrome.cream.withValues(alpha: 0.76),
                        ),
                      ),
                    ],
                  ),
                ),
                Icon(
                  Icons.chevron_right_rounded,
                  size: 20,
                  color: OraclyChrome.gold.withValues(alpha: 0.45),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
