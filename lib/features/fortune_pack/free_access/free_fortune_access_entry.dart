/// Opens the free-reading lobby from the fortune-rights screen.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_access_screen.dart';

class FreeFortuneAccessEntry extends StatelessWidget {
  const FreeFortuneAccessEntry({
    super.key,
    required this.paidReading,
    this.kind = 'coffee',
    this.onReadingOpen,
  });

  final bool paidReading;
  final String kind;

  /// Passed to the lobby's "Ücretsiz falı aç"; null keeps it inert.
  final VoidCallback? onReadingOpen;

  @override
  Widget build(BuildContext context) {
    if (paidReading) return const SizedBox.shrink();
    return OraclyPressable(
      label: FreeFortuneAccessCopy.entry,
      onTap: () {
        Navigator.of(context).push(
          MaterialPageRoute<void>(
            builder: (_) => FreeFortuneAccessScreen(
              kind: kind,
              onReadingOpen: onReadingOpen,
            ),
          ),
        );
      },
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: AppSpacing.s48),
        child: Center(
          child: Text(
            FreeFortuneAccessCopy.entry,
            textAlign: TextAlign.center,
            style: ReadingTypography.sectionLabel(
              color: AppColors.goldLight,
              fontSize: 14,
            ),
          ),
        ),
      ),
    );
  }
}
