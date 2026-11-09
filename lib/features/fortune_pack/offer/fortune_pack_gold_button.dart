/// A filled press target. It does not decide a purchase.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';

class FortunePackGoldButton extends StatelessWidget {
  const FortunePackGoldButton({
    super.key,
    required this.label,
    required this.onTap,
    this.enabled = true,
    this.featured = false,
  });

  final String label;
  final VoidCallback? onTap;
  final bool enabled;
  final bool featured;

  static const IconData _lock = Icons.lock_outline_rounded;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyChrome.goldLight.withValues(alpha: enabled ? 0.94 : 0.78);
    return Semantics(
      button: true,
      enabled: enabled,
      label: label,
      child: OraclyPressable(
        enabled: enabled,
        onTap: onTap,
        child: DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: OraclyChrome.pillRadius,
            color: AppColors.nearBlack.withValues(alpha: 0.62),
            border: Border.all(
              color: gold.withValues(alpha: featured ? 0.8 : enabled ? 0.55 : 0.4),
            ),
          ),
          child: SizedBox(
            width: double.infinity,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: 44),
              child: Padding(
                padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
                child: FittedBox(
                  fit: BoxFit.scaleDown,
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (!enabled) ...[
                        Icon(_lock, size: 14, color: gold),
                        const SizedBox(width: 6),
                      ],
                      Text(label, style: ReadingTypography.cta(color: gold)),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
