/// Gold frame from the approved layer. The label stays a Flutter control.
library;

import 'package:flutter/material.dart';

import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';

class FreeFortuneCtaFace extends StatelessWidget {
  const FreeFortuneCtaFace({
    super.key,
    required this.label,
    required this.onTap,
  });

  final String label;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final live = onTap != null;
    final scale = MediaQuery.textScalerOf(context).scale(1);
    return Semantics(
      button: true,
      enabled: live,
      label: label,
      child: OraclyPressable(
        enabled: live,
        onTap: onTap,
        borderRadius: BorderRadius.circular(AppSpacing.s32),
        child: LayoutBuilder(
          builder: (context, constraints) {
            final natural = constraints.maxWidth * 382 / 2149;
            final height = natural < AppSpacing.s64 ? AppSpacing.s64 : natural;
            return SizedBox(
              height: height * (scale > 1 ? scale : 1),
              width: double.infinity,
              child: Stack(
                fit: StackFit.expand,
                children: [
                  Padding(
                    padding: const EdgeInsets.symmetric(
                      horizontal: AppSpacing.s32,
                      vertical: AppSpacing.s12,
                    ),
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: AppColors.nearBlack.withValues(alpha: live ? 0.92 : 0.7),
                        borderRadius: BorderRadius.circular(AppSpacing.s32),
                      ),
                      child: Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Icon(
                            Icons.play_arrow_rounded,
                            color: AppColors.goldLight.withValues(alpha: live ? 1 : 0.5),
                          ),
                          const SizedBox(width: AppSpacing.s8),
                          Flexible(
                            child: Text(
                              label,
                              textAlign: TextAlign.center,
                              style: ReadingTypography.cta(color: AppColors.goldLight),
                            ),
                          ),
                        ],
                      ),
                    ),
                  ),
                  IgnorePointer(
                    child: Image.asset(
                      AppAssets.freeFortuneCtaFrame,
                      fit: BoxFit.contain,
                      excludeFromSemantics: true,
                    ),
                  ),
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}
