/// Debug-only formats that stay outside the six rewarded steps.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import '../entry/qa_test_rewarded_ad_button.dart';
import '../offer/fortune_pack_chamber.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_header.dart';

class FreeFortuneDeveloperAds extends StatelessWidget {
  const FreeFortuneDeveloperAds({super.key});

  @override
  Widget build(BuildContext context) {
    if (kReleaseMode) return const SizedBox.shrink();
    return OraclyScaffold(
      backgroundGradient: FortunePackChamber.background,
      child: ListView(
        padding: const EdgeInsets.all(AppSpacing.s20),
        children: [
          FreeFortuneHeader(onBack: () => Navigator.maybePop(context)),
          const SizedBox(height: AppSpacing.s16),
          Text(
            FreeFortuneAccessCopy.developerNote,
            textAlign: TextAlign.center,
            style: ReadingTypography.secondary(),
          ),
          const SizedBox(height: AppSpacing.s16),
          const DebugAdMobTestColumn(paidReading: false),
        ],
      ),
    );
  }
}
