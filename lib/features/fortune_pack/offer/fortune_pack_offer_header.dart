/// Real mark, gold wordmark, and one screen title.
library;

import 'package:flutter/material.dart';

import '../../../core/brand/oracly_brand_mark.dart';
import '../../../core/design_system/app_colors.dart';
import '../../../core/design_system/app_icons.dart';
import '../../../core/design_system/oracly_app_bar_title.dart';
import '../../../core/design_system/oracly_header_action.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/craftsmanship_rhythm.dart';
import '../../../core/theme/reading_typography.dart';
import 'fortune_pack_offer_copy.dart';

class FortunePackOfferHeader extends StatelessWidget {
  const FortunePackOfferHeader({
    super.key,
    this.title = FortunePackOfferCopy.screenTitle,
    this.intro = FortunePackOfferCopy.intro,
  });

  final String title;
  final String intro;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        Row(
          children: [
            OraclyHeaderAction(
              icon: AppIcons.back,
              label: OraclyL10n.t(L10nKeys.back),
              onTap: () => Navigator.maybePop(context),
            ),
            Expanded(
              child: FittedBox(
                fit: BoxFit.scaleDown,
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const ClipOval(child: OraclyBrandMark(size: 36)),
                    const SizedBox(width: AppSpacing.s8),
                    Text(
                      'ORACLY',
                      style: ReadingTypography.sectionTitle(fontSize: 18).copyWith(
                        color: AppColors.goldLight,
                        letterSpacing: 2.8,
                      ),
                    ),
                  ],
                ),
              ),
            ),
            const SizedBox(width: 44),
          ],
        ),
        const SizedBox(height: AppSpacing.s4),
        FittedBox(
          fit: BoxFit.scaleDown,
          child: Text(
            oraclyEngravedUpper(title),
            style: ReadingTypography.sectionTitle(fontSize: 22).copyWith(
              letterSpacing: CraftsmanshipRhythm.sectionLabelTracking + 1.2,
            ),
          ),
        ),
        const SizedBox(height: AppSpacing.s4),
        Text(
          intro,
          textAlign: TextAlign.center,
          style: ReadingTypography.secondary().copyWith(fontSize: 13, height: 1.35),
        ),
      ],
    );
  }
}
