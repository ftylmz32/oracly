/// Text action with a 44px target. Shared by the intent card.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';

class IntentTextAction extends StatelessWidget {
  const IntentTextAction({
    super.key,
    required this.label,
    required this.onTap,
    this.filled = false,
  });

  final String label;
  final VoidCallback onTap;
  final bool filled;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    return OraclyPressable(
      onTap: onTap,
      label: label,
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 44),
        child: Align(
          alignment: Alignment.centerLeft,
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 8),
            child: Text(
              label,
              style: ReadingTypography.metadata(
                color: filled ? gold : AppColors.textSecondary,
              ),
            ),
          ),
        ),
      ),
    );
  }
}
