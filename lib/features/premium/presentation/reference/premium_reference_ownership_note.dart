/// D-189 — ownership-review note inside the existing Premium store section.
/// Same quiet note + gold text-link language as the store retry; no new
/// screen. Support opens the existing Help screen (no account data attached).
library;

import 'package:flutter/widgets.dart';

import '../../../../core/design_system/oracly_chrome.dart';
import '../../../../core/navigation/oracly_navigation_service.dart';
import '../../../../core/theme/app_spacing.dart';
import '../../../../core/theme/reading_typography.dart';
import '../../../../shared/widgets/oracly_pressable.dart';
import '../../services/premium_ownership_notice.dart';
import 'premium_reference_tokens.dart';

class PremiumReferenceOwnershipNote extends StatelessWidget {
  const PremiumReferenceOwnershipNote({
    super.key,
    required this.notice,
    this.onSupport,
  });

  final PremiumOwnershipNotice notice;

  /// Defaults to the existing Help screen.
  final VoidCallback? onSupport;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Semantics(
          liveRegion: true,
          child: Text(
            notice.message,
            textAlign: TextAlign.center,
            style: ReadingTypography.body(
              color: OraclyChrome.cream.withValues(alpha: 0.86),
            ),
          ),
        ),
        if (notice.offersSupport)
          OraclyPressable(
            behavior: HitTestBehavior.opaque,
            onTap: onSupport ?? () => OraclyNavigationService.openHelp(context),
            child: SizedBox(
              height: AppSpacing.s48,
              width: double.infinity,
              child: Center(
                child: Text(
                  PremiumOwnershipNotice.supportLabel,
                  textAlign: TextAlign.center,
                  style: ReadingTypography.metadata(
                    color: OraclyChrome.goldLight.withValues(alpha: 0.8),
                  ).copyWith(fontWeight: FontWeight.w600),
                ),
              ),
            ),
          ),
        SizedBox(height: PremiumReferenceTokens.plansToCta),
      ],
    );
  }
}
