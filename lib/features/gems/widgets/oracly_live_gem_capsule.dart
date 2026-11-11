/// Header crystal that always shows the authoritative gem balance.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/design_system/oracly_crystal_capsule.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../economy/gem_economy.dart';
import '../providers/gem_providers.dart';
import 'oracly_gem_balance_pulse.dart';

class OraclyLiveGemCapsule extends ConsumerWidget {
  const OraclyLiveGemCapsule({
    super.key,
    this.onTap,
    this.interactive = true,
    this.keepForTarot = false,
  });

  final VoidCallback? onTap;
  final bool interactive;

  /// Deep tarot still prices spreads in Gems (pending product decision), so
  /// its headers keep showing the balance the user would spend.
  final bool keepForTarot;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (!GemEconomy.surfaced && !keepForTarot) return const SizedBox.shrink();
    final wallet = ref.watch(gemWalletProvider);
    return OraclyGemBalancePulse(
      balance: wallet.balance,
      child: OraclyCrystalCapsule(
        count: wallet.formatted,
        onTap: interactive
            ? onTap ??
                () {
                  if (!wallet.authoritative) {
                    wallet.reload();
                  }
                  OraclyNavigationService.openGems(context);
                }
            : null,
      ),
    );
  }
}
