/// Günün İzi and the discovery journal, side by side.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../screens/profile/copy/profile_copy.dart';
import '../../daily_ritual/presentation/card_of_the_day_screen.dart';
import '../../daily_ritual/services/card_of_the_day_service.dart';
import '../reference/home_reference_card_shell.dart';
import '../reference/home_reference_tokens.dart';
import 'home_master_composition.dart';
import '../reference/home_today_trace.dart';

class HomeMasterDuo extends StatelessWidget {
  const HomeMasterDuo({super.key});

  @override
  Widget build(BuildContext context) {
    return const SizedBox(
      height: HomeMasterComposition.duoBlock,
      child: Row(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Expanded(child: _TraceDoor()),
          SizedBox(width: 8),
          Expanded(child: _JournalDoor()),
        ],
      ),
    );
  }
}

class _TraceDoor extends ConsumerWidget {
  const _TraceDoor();

  Future<void> _open(BuildContext context, WidgetRef ref) async {
    final storage = ref.read(localStorageProvider);
    final ritual = ref.read(dailyRitualServiceProvider);
    final card = await CardOfTheDayService(storage, ritual: ritual).openToday();
    if (!context.mounted) return;
    await Navigator.of(context).push<void>(
      MaterialPageRoute<void>(builder: (_) => CardOfTheDayScreen(card: card)),
    );
  }

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return _DuoFace(
      label: HomeTodayTrace.label,
      onTap: () => _open(context, ref),
    );
  }
}

class _JournalDoor extends StatelessWidget {
  const _JournalDoor();

  @override
  Widget build(BuildContext context) {
    return _DuoFace(
      label: ProfileCopy.journalTitle,
      onTap: () => OraclyNavigationService.openDiscoveryJournal(context),
    );
  }
}

class _DuoFace extends StatelessWidget {
  const _DuoFace({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    return HomeReferenceCardShell(
      premium: false,
      glowStrength: 0.45,
      borderRadius: HomeReferenceTokens.moduleRadius,
      height: HomeMasterComposition.duoBlock,
      padding: const EdgeInsets.symmetric(horizontal: 12),
      onTap: onTap,
      child: Row(
        children: [
          Icon(Icons.auto_awesome_rounded, size: 16, color: gold),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              label,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: ReadingTypography.metadata(color: AppColors.textPrimary),
            ),
          ),
        ],
      ),
    );
  }
}
