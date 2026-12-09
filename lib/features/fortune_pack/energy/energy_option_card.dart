/// One ritual option. Without `onTap` it is informational only: no press, no button role.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../free_access/free_fortune_frame.dart';
import 'energy_badge.dart';
import 'energy_copy.dart';

class EnergyOptionCard extends StatelessWidget {
  const EnergyOptionCard({
    super.key,
    required this.icon,
    required this.title,
    required this.body,
    this.badge,
    this.onTap,
  });

  final IconData icon;
  final String title;
  final String body;
  final String? badge;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final live = onTap != null;
    final card = FreeFortuneFrame(
      highlighted: live,
      padding: const EdgeInsets.fromLTRB(AppSpacing.s12, AppSpacing.s16, AppSpacing.s12, AppSpacing.s16),
      child: SizedBox(
        width: double.infinity,
        child: Column(
          children: [
            Icon(icon, size: AppSpacing.s40, color: AppColors.goldLight),
            const SizedBox(height: AppSpacing.s8),
            Text(title, textAlign: TextAlign.center, style: ReadingTypography.title(color: AppColors.ivory)),
            const SizedBox(height: AppSpacing.s8),
            Text(body, textAlign: TextAlign.center, style: ReadingTypography.bodySmall()),
            if (badge != null) ...[
              const SizedBox(height: AppSpacing.s4),
              EnergyBadge(label: badge!),
            ],
            if (!live) ...[
              const SizedBox(height: AppSpacing.s8),
              EnergyBadge(label: EnergyCopy.soon, muted: true),
            ],
          ],
        ),
      ),
    );
    if (!live) return Semantics(container: true, child: card);
    return Semantics(
      container: true,
      button: true,
      label: title,
      child: OraclyPressable(
        onTap: onTap,
        borderRadius: BorderRadius.circular(AppSpacing.s20),
        child: card,
      ),
    );
  }
}
