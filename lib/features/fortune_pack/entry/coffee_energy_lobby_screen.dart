/// Coffee Fortune pre-photo lobby when Energy is live: shows server-verified
/// Energy balance vs 20 required, approved weekly/first-free economy rules,
/// Start Reading (gated without undefined Premium unlimited rights),
/// Earn Energy & Buy Energy.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/presentation/account_sign_in_sheet.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/app_text_styles.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_button.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import '../energy/energy_balance.dart';
import '../energy/energy_copy.dart';
import '../energy/energy_gauge.dart';
import '../energy/energy_pack_store.dart';
import '../energy/energy_providers.dart';
import '../energy/energy_ritual_entry.dart';

class CoffeeEnergyLobbyScreen extends ConsumerWidget {
  const CoffeeEnergyLobbyScreen({
    super.key,
    required this.onStartReading,
    required this.freeReady,
    required this.hasLegacyRight,
  });

  final VoidCallback onStartReading;
  final bool freeReady;
  final bool hasLegacyRight;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final balance =
        ref.watch(energyBalanceProvider).valueOrNull ??
        const EnergyBalance.unavailable();
    final signedIn = ref.watch(energySignedInProvider)();
    final purchases = ref.watch(energyPurchasesProvider);
    final hasEnergy = (balance.verified ?? 0) >= EnergyRules.coffeeCost;
    final hasFreeRight = balance.known ? balance.freeCoffeeAvailable : freeReady;
    final canStart = hasFreeRight || hasEnergy || hasLegacyRight;

    Future<void> openEarn() async {
      await EnergyRitualEntry.open(context);
      ref.invalidate(energyBalanceProvider);
    }

    Future<void> openBuy() async {
      if (!signedIn) {
        final ok = await AccountSignInSheet.open(context);
        if (!ok || !context.mounted) return;
        ref.invalidate(energyBalanceProvider);
      }
      final livePurchases = ref.read(energyPurchasesProvider);
      if (livePurchases != null && context.mounted) {
        await EnergyPackStore.open(context, livePurchases);
      } else if (context.mounted) {
        await EnergyRitualEntry.open(context);
      }
      ref.invalidate(energyBalanceProvider);
    }

    return OraclyScaffold(
      child: SafeArea(
        child: SingleChildScrollView(
          padding: const EdgeInsets.fromLTRB(20, 12, 20, 28),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Row(
                children: [
                  IconButton(
                    icon: const Icon(Icons.arrow_back_ios_new_rounded, size: 20),
                    color: OraclyChrome.goldLight,
                    onPressed: () => Navigator.of(context).maybePop(),
                  ),
                  Expanded(
                    child: Text(
                      EnergyCopy.title,
                      textAlign: TextAlign.center,
                      style: AppTextStyles.title.copyWith(
                        color: OraclyChrome.goldLight,
                      ),
                    ),
                  ),
                  const SizedBox(width: 48),
                ],
              ),
              SizedBox(height: AppSpacing.s16),
              Center(child: EnergyGauge(balance: balance, diameter: 164)),
              SizedBox(height: AppSpacing.s12),
              Text(
                EnergyCopy.need,
                textAlign: TextAlign.center,
                style: ReadingTypography.bodyCore(
                  color: OraclyChrome.cream.withValues(alpha: 0.88),
                ),
              ),
              SizedBox(height: AppSpacing.s8),
              Text(
                OraclyL10n.t('energy.lobby.rules'),
                textAlign: TextAlign.center,
                style: ReadingTypography.bodyCore(
                  color: OraclyChrome.cream.withValues(alpha: 0.70),
                ),
              ),
              if (!canStart) ...[
                SizedBox(height: AppSpacing.s12),
                Text(
                  OraclyL10n.t('energy.lobby.need_access'),
                  textAlign: TextAlign.center,
                  style: ReadingTypography.bodyCore(
                    color: OraclyChrome.goldLight.withValues(alpha: 0.90),
                  ),
                ),
              ],
              SizedBox(height: AppSpacing.s24),
              OraclyButton(
                text: OraclyL10n.t('energy.lobby.start'),
                isExpanded: true,
                size: OraclyButtonSize.large,
                enabled: canStart,
                onPressed: canStart ? onStartReading : null,
              ),
              SizedBox(height: AppSpacing.s12),
              OraclyButton(
                text: OraclyL10n.t('energy.lobby.earn'),
                type: OraclyButtonType.secondary,
                isExpanded: true,
                size: OraclyButtonSize.large,
                onPressed: openEarn,
              ),
              if (purchases != null || !signedIn) ...[
                SizedBox(height: AppSpacing.s12),
                OraclyButton(
                  text: OraclyL10n.t('energy.lobby.buy'),
                  type: OraclyButtonType.secondary,
                  isExpanded: true,
                  size: OraclyButtonSize.large,
                  onPressed: openBuy,
                ),
              ],
            ],
          ),
        ),
      ),
    );
  }
}
