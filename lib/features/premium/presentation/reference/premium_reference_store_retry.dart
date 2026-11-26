/// Store retry — the words stay quiet, the touch area does not.
library;

import 'package:flutter/material.dart';

import '../../../../core/copy/premium_copy.dart';
import '../../../../core/design_system/oracly_chrome.dart';
import '../../../../core/theme/app_spacing.dart';
import '../../../../core/theme/reading_typography.dart';
import '../../../../shared/widgets/oracly_pressable.dart';

class PremiumReferenceStoreRetry extends StatelessWidget {
  const PremiumReferenceStoreRetry({super.key, required this.onRetry});

  final VoidCallback onRetry;

  @override
  Widget build(BuildContext context) {
    return OraclyPressable(
      behavior: HitTestBehavior.opaque,
      onTap: onRetry,
      child: SizedBox(
        height: AppSpacing.s48,
        width: double.infinity,
        child: Center(
          child: Text(
            PremiumCopy.errorRetry,
            textAlign: TextAlign.center,
            style: ReadingTypography.metadata(
              color: OraclyChrome.goldLight.withValues(alpha: 0.8),
            ).copyWith(fontWeight: FontWeight.w600),
          ),
        ),
      ),
    );
  }
}
