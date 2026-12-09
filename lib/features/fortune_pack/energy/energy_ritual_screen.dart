/// Energy ritual screen (PO reference 01.12.2026). Opened only through
/// `EnergyRitualEntry` (Play QA). Without a server balance it shows no number,
/// and an option without a callback stays informational.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/craftsmanship_rhythm.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import '../offer/fortune_pack_atmosphere.dart';
import 'energy_balance.dart';
import 'energy_copy.dart';
import 'energy_option_card.dart';
import 'energy_premium_link.dart';
import 'energy_ritual_header.dart';

class EnergyRitualScreen extends StatelessWidget {
  const EnergyRitualScreen({
    super.key,
    this.balance = const EnergyBalance.unavailable(),
    this.onWatchAd,
    this.onOpenPacks,
    this.onPremium,
    this.onBack,
    this.notice,
  });

  final EnergyBalance balance;

  /// Latest server-backed outcome (ad, purchase, account); never a guess.
  final String? notice;

  /// Server-verified rewarded ad; null → informational card.
  final VoidCallback? onWatchAd;

  /// Approved energy packs; null → informational card (no price is approved).
  final VoidCallback? onOpenPacks;
  final VoidCallback? onPremium;
  final VoidCallback? onBack;

  @override
  Widget build(BuildContext context) {
    return OraclyScaffold(
      usePremiumBackground: false,
      backgroundColor: AppColors.nearBlack,
      child: Stack(
        children: [
          const Positioned.fill(child: FortunePackAtmosphere()),
          ListView(
            physics: CraftsmanshipRhythm.scrollPhysics,
            padding: const EdgeInsets.fromLTRB(AppSpacing.s16, 0, AppSpacing.s16, AppSpacing.s24),
            children: [
              EnergyRitualHeader(
                balance: balance,
                onBack: onBack ?? () => Navigator.maybePop(context),
              ),
              const SizedBox(height: AppSpacing.s20),
              Text(
                '◆  ${EnergyCopy.section}  ◆',
                textAlign: TextAlign.center,
                style: ReadingTypography.sectionTitle(color: AppColors.goldLight),
              ),
              const SizedBox(height: AppSpacing.s12),
              IntrinsicHeight(
                child: Row(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: [
                    Expanded(
                      child: EnergyOptionCard(
                        icon: Icons.smart_display_rounded,
                        title: EnergyCopy.adTitle,
                        body: EnergyCopy.adBody,
                        badge: EnergyCopy.adBadge,
                        onTap: onWatchAd,
                      ),
                    ),
                    const SizedBox(width: AppSpacing.s12),
                    Expanded(
                      child: EnergyOptionCard(
                        icon: Icons.style_rounded,
                        title: EnergyCopy.packTitle,
                        body: EnergyCopy.packBody,
                        onTap: onOpenPacks,
                      ),
                    ),
                  ],
                ),
              ),
              if (notice != null) ...[
                const SizedBox(height: AppSpacing.s12),
                Semantics(
                  liveRegion: true,
                  child: Text(notice!, textAlign: TextAlign.center, style: ReadingTypography.secondary()),
                ),
              ],
              const SizedBox(height: AppSpacing.s16),
              EnergyPremiumLink(onTap: onPremium ?? () => OraclyNavigationService.openPremium(context)),
              const SizedBox(height: AppSpacing.s16),
              Text(EnergyCopy.rules, textAlign: TextAlign.center, style: ReadingTypography.footnote()),
            ],
          ),
        ],
      ),
    );
  }
}
