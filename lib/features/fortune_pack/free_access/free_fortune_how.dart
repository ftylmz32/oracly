/// Three quiet steps. They do not start an ad or a reading.
library;

import 'package:flutter/material.dart';

import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_frame.dart';

class FreeFortuneHow extends StatelessWidget {
  const FreeFortuneHow({super.key});

  static const _icons = [
    Icons.play_circle_outline_rounded,
    Icons.lock_open_rounded,
    Icons.menu_book_rounded,
  ];

  @override
  Widget build(BuildContext context) {
    return FreeFortuneFrame(
      glass: true,
      backdrop: AppAssets.freeFortuneGlass,
      backdropFit: BoxFit.fill,
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.s12,
        AppSpacing.s12,
        AppSpacing.s12,
        AppSpacing.s16,
      ),
      child: Column(
        children: [
          Text(
            FreeFortuneAccessCopy.howTitle,
            style: ReadingTypography.sectionTitle(fontSize: 16),
          ),
          const SizedBox(height: AppSpacing.s12),
          Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              for (var i = 0; i < FreeFortuneAccessCopy.howSteps.length; i++) ...[
                if (i > 0)
                  const Padding(
                    padding: EdgeInsets.only(top: AppSpacing.s12),
                    child: Icon(
                      Icons.chevron_right_rounded,
                      color: AppColors.gold,
                      size: 16,
                    ),
                  ),
                Expanded(child: _HowStep(index: i, icon: _icons[i])),
              ],
            ],
          ),
        ],
      ),
    );
  }
}

class _HowStep extends StatelessWidget {
  const _HowStep({required this.index, required this.icon});

  final int index;
  final IconData icon;

  @override
  Widget build(BuildContext context) {
    return Row(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(AppSpacing.s8),
            border: Border.all(color: AppColors.goldLight.withValues(alpha: 0.8)),
            color: AppColors.nearBlack.withValues(alpha: 0.35),
          ),
          child: SizedBox(
            width: AppSpacing.s32,
            height: AppSpacing.s32,
            child: Icon(icon, color: AppColors.goldLight, size: 18),
          ),
        ),
        const SizedBox(width: AppSpacing.s4),
        Expanded(
          child: Text(
            '${index + 1}. ${FreeFortuneAccessCopy.howSteps[index]}',
            style: ReadingTypography.label(),
          ),
        ),
      ],
    );
  }
}
