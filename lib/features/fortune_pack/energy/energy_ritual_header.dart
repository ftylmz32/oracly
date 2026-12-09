library;

import 'package:flutter/material.dart';

import '../../../core/brand/oracly_wordmark.dart';
import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/app_colors.dart';
import '../../../core/design_system/app_icons.dart';
import '../../../core/design_system/oracly_header_action.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import '../free_access/free_fortune_frame.dart';
import 'energy_badge.dart';
import 'energy_balance.dart';
import 'energy_copy.dart';
import 'energy_gauge.dart';

class EnergyRitualHeader extends StatelessWidget {
  const EnergyRitualHeader({super.key, required this.balance, required this.onBack});

  final EnergyBalance balance;
  final VoidCallback onBack;

  @override
  Widget build(BuildContext context) {
    final missing = balance.missingForCoffee;
    return LayoutBuilder(
      builder: (context, constraints) {
        final width = constraints.maxWidth;
        return Column(
          children: [
            Row(
              children: [
                OraclyHeaderAction(
                  icon: AppIcons.back,
                  label: OraclyL10n.t(L10nKeys.back),
                  size: AppSpacing.s48,
                  onTap: onBack,
                ),
                const Expanded(child: OraclyWordmark(size: 22, color: AppColors.goldLight)),
                const SizedBox(width: AppSpacing.s48),
              ],
            ),
            const SizedBox(height: AppSpacing.s8),
            Semantics(
              container: true,
              header: true,
              child: Text(
                EnergyCopy.title,
                textAlign: TextAlign.center,
                style: ReadingTypography.pageTitle(color: AppColors.ivory),
              ),
            ),
            if (missing != null && missing > 0)
              Text(
                EnergyCopy.short,
                textAlign: TextAlign.center,
                style: ReadingTypography.sectionTitle(color: AppColors.ivory),
              ),
            const SizedBox(height: AppSpacing.s12),
            SizedBox(
              height: width * 0.44,
              child: Row(
                children: [
                  Expanded(
                    child: Image.asset(
                      AppAssets.freeFortuneCup,
                      fit: BoxFit.contain,
                      semanticLabel: EnergyCopy.cup,
                    ),
                  ),
                  EnergyGauge(balance: balance, diameter: width * 0.42),
                ],
              ),
            ),
            const SizedBox(height: AppSpacing.s12),
            _Status(balance: balance),
          ],
        );
      },
    );
  }
}

class _Status extends StatelessWidget {
  const _Status({required this.balance});

  final EnergyBalance balance;

  @override
  Widget build(BuildContext context) {
    final value = balance.verified;
    final missing = balance.missingForCoffee;
    return FreeFortuneFrame(
      glass: true,
      padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16, vertical: AppSpacing.s12),
      child: SizedBox(
        width: double.infinity,
        child: Column(
          children: [
            Text(EnergyCopy.need, textAlign: TextAlign.center, style: ReadingTypography.bodySmall()),
            Text(
              value == null ? EnergyCopy.unknown : EnergyCopy.have(value),
              textAlign: TextAlign.center,
              style: ReadingTypography.secondary(),
            ),
            if (missing != null && missing > 0) ...[
              const SizedBox(height: AppSpacing.s8),
              EnergyBadge(label: EnergyCopy.missing(missing)),
            ],
          ],
        ),
      ),
    );
  }
}
