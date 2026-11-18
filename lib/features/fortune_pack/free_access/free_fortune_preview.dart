/// Debug-only 0/6, 2/6, and 6/6 preview. It writes nothing.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'free_fortune_access_copy.dart';

class FreeFortunePreviewBar extends StatelessWidget {
  const FreeFortunePreviewBar({
    super.key,
    required this.selected,
    required this.onSelected,
  });

  final int? selected;
  final ValueChanged<int> onSelected;

  static const values = [0, 2, 6];

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        Text(
          FreeFortuneAccessCopy.previewCaption,
          textAlign: TextAlign.center,
          style: ReadingTypography.footnote(),
        ),
        const SizedBox(height: AppSpacing.s8),
        Row(
          children: [
            for (final value in values) ...[
              Expanded(
                child: OraclyPressable(
                  label: 'Önizleme $value / 6',
                  onTap: () => onSelected(value),
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(minHeight: AppSpacing.s48),
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        borderRadius: BorderRadius.circular(AppSpacing.s16),
                        border: Border.all(
                          color: AppColors.goldLight.withValues(
                            alpha: selected == value ? 1 : 0.4,
                          ),
                        ),
                      ),
                      child: Center(
                        child: Text(
                          '$value / 6',
                          style: ReadingTypography.label(),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              if (value != values.last) const SizedBox(width: AppSpacing.s8),
            ],
          ],
        ),
      ],
    );
  }
}
