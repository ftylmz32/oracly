/// Quiet reminder after the user chooses to skip.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../home/reference/home_reference_card_shell.dart';
import '../../home/reference/home_reference_tokens.dart';
import '../copy/intent_copy.dart';

class IntentQuietSkip extends StatelessWidget {
  const IntentQuietSkip({super.key, required this.onChoose});

  final VoidCallback onChoose;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    return HomeReferenceCardShell(
      key: const ValueKey('intent-skipped'),
      premium: false,
      glowStrength: 0.45,
      borderRadius: HomeReferenceTokens.orGuideRadius,
      padding: const EdgeInsets.fromLTRB(14, 8, 8, 8),
      child: Row(
        children: [
          Expanded(
            child: Text(
              IntentCopy.skipped,
              style: ReadingTypography.bodySmall(color: AppColors.textSecondary),
            ),
          ),
          OraclyPressable(
            onTap: onChoose,
            label: IntentCopy.choose,
            child: SizedBox(
              height: 44,
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 10),
                child: Center(
                  child: Text(
                    IntentCopy.choose,
                    style: ReadingTypography.metadata(color: gold),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}
