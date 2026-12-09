library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';

class EnergyBadge extends StatelessWidget {
  const EnergyBadge({super.key, required this.label, this.muted = false});

  final String label;
  final bool muted;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(
        color: muted ? AppColors.nearBlack.withValues(alpha: 0.6) : AppColors.goldLight,
        border: Border.all(color: AppColors.goldLight.withValues(alpha: 0.7)),
        borderRadius: BorderRadius.circular(AppSpacing.s20),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s12, vertical: AppSpacing.s4),
        child: Text(
          label,
          textAlign: TextAlign.center,
          style: ReadingTypography.label(color: muted ? AppColors.goldLight : AppColors.nearBlack),
        ),
      ),
    );
  }
}
