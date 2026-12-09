library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../free_access/free_fortune_frame.dart';
import 'energy_copy.dart';

class EnergyPremiumLink extends StatelessWidget {
  const EnergyPremiumLink({super.key, required this.onTap});

  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label: EnergyCopy.premiumTitle,
      child: OraclyPressable(
        onTap: onTap,
        borderRadius: BorderRadius.circular(AppSpacing.s20),
        child: FreeFortuneFrame(
          glass: true,
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s12),
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: AppSpacing.s48),
            child: Row(
              children: [
                const Icon(Icons.workspace_premium_rounded, size: AppSpacing.s32, color: AppColors.goldLight),
                const SizedBox(width: AppSpacing.s12),
                Expanded(
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        EnergyCopy.premiumTitle,
                        textAlign: TextAlign.center,
                        style: ReadingTypography.title(color: AppColors.ivory),
                      ),
                      Text(
                        EnergyCopy.premiumBody,
                        textAlign: TextAlign.center,
                        style: ReadingTypography.metadata(),
                      ),
                    ],
                  ),
                ),
                const SizedBox(width: AppSpacing.s8),
                const Icon(Icons.chevron_right_rounded, color: AppColors.ivory),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
