/// Günün İzi and the discovery journal, side by side.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../../../core/visual/metal_frame_painter.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../screens/profile/copy/profile_copy.dart';
import '../../daily_ritual/presentation/card_of_the_day_screen.dart';
import '../../daily_ritual/services/card_of_the_day_service.dart';
import '../../../shared/widgets/oracly_pressable.dart';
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
      icon: Icons.auto_awesome,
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
      icon: Icons.menu_book_outlined,
      onTap: () => OraclyNavigationService.openDiscoveryJournal(context),
    );
  }
}

class _DuoFace extends StatelessWidget {
  const _DuoFace({
    required this.label,
    required this.icon,
    required this.onTap,
  });

  final String label;
  final IconData icon;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return OraclyPressable(
      onTap: onTap,
      borderRadius: HomeReferenceTokens.moduleRadius,
      child: CustomPaint(
        foregroundPainter: const MetalFramePainter(radius: 16),
        child: DecoratedBox(
          decoration: const BoxDecoration(
            borderRadius: BorderRadius.all(Radius.circular(16)),
            gradient: LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: [Color(0xFF2A1844), Color(0xFF160E28), Color(0xFF100818)],
            ),
          ),
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 12),
            child: Row(
              children: [
                DecoratedBox(
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    border: Border.all(
                      color: const Color(0x66E8C872),
                      width: 0.8,
                    ),
                  ),
                  child: SizedBox(
                    width: 26,
                    height: 26,
                    child: Icon(icon, size: 14, color: OraclyPalette.brightGold),
                  ),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    label,
                    maxLines: 2,
                    overflow: TextOverflow.ellipsis,
                    style: OraclyDisplayType.section(size: 15),
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
