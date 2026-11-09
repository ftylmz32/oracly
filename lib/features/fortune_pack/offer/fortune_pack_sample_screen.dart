/// A marked sample reading. It does not call a model or start payment.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/oracly_app_bar.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/craftsmanship_rhythm.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import 'fortune_pack_atmosphere.dart';
import 'fortune_pack_chamber.dart';
import 'fortune_pack_offer_copy.dart';
import 'fortune_pack_sample_copy.dart';

class FortunePackSampleScreen extends StatelessWidget {
  const FortunePackSampleScreen({super.key, this.atmosphere});

  final Gradient? atmosphere;

  @override
  Widget build(BuildContext context) {
    return OraclyScaffold(
      backgroundGradient: atmosphere ?? FortunePackChamber.background,
      child: Stack(
        children: [
          const Positioned.fill(child: FortunePackAtmosphere(stars: false)),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              OraclyAppBar.back(
                title: FortunePackOfferCopy.sampleReadingTitle,
                onBack: () => Navigator.maybePop(context),
              ),
              Expanded(
                child: ListView(
                  physics: CraftsmanshipRhythm.scrollPhysics,
                  padding: const EdgeInsets.fromLTRB(
                    AppSpacing.s24,
                    AppSpacing.s16,
                    AppSpacing.s24,
                    AppSpacing.s32,
                  ),
                  children: [
                    Text(
                      FortunePackOfferCopy.sampleBanner,
                      style: ReadingTypography.sectionLabel(fontSize: 12),
                    ),
                    SizedBox(height: CraftsmanshipRhythm.paragraphGap),
                    for (final section in FortunePackSampleCopy.sections) ...[
                      Text(section.title, style: ReadingTypography.sectionLabel()),
                      const SizedBox(height: AppSpacing.s8),
                      Text(section.body, style: ReadingTypography.body()),
                      SizedBox(height: CraftsmanshipRhythm.paragraphGap),
                    ],
                  ],
                ),
              ),
            ],
          ),
        ],
      ),
    );
  }
}
