library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/craftsmanship_rhythm.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_cta.dart';
import 'free_fortune_header.dart';
import 'free_fortune_how.dart';
import 'free_fortune_preview.dart';
import 'free_fortune_progress.dart';
import 'free_fortune_rings.dart';
import 'free_fortune_sky.dart';
import 'free_fortune_steps.dart';
class FreeFortuneAccessView extends StatelessWidget {
  const FreeFortuneAccessView({
    super.key,
    required this.progress,
    required this.lines,
    this.note,
    this.onWatch,
    this.onOpen,
    this.onBack,
    this.onPreview,
    this.previewSelected,
    this.onDeveloper,
  });

  final FreeFortuneProgress progress;
  final List<String> lines;
  final String? note;
  final VoidCallback? onWatch;
  final VoidCallback? onOpen;
  final VoidCallback? onBack;
  final ValueChanged<int>? onPreview;
  final int? previewSelected;
  final VoidCallback? onDeveloper;

  @override
  Widget build(BuildContext context) {
    return OraclyScaffold(
      usePremiumBackground: false,
      backgroundColor: AppColors.nearBlack,
      child: Column(
        children: [
          Expanded(
            child: ListView(
              physics: CraftsmanshipRhythm.scrollPhysics,
              padding: const EdgeInsets.only(bottom: AppSpacing.s16),
              children: [
                Stack(
                  children: [
                    const Positioned.fill(child: FreeFortuneSky()),
                    FreeFortuneHeader(
                      onBack: onBack ?? () => Navigator.maybePop(context),
                      lines: lines,
                    ),
                  ],
                ),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s16),
                  child: _LobbyCards(
                    progress: progress,
                    onPreview: onPreview,
                    previewSelected: previewSelected,
                    onDeveloper: onDeveloper,
                  ),
                ),
              ],
            ),
          ),
          FreeFortuneDock(
            progress: progress,
            note: note,
            onWatch: onWatch,
            onOpen: onOpen,
          ),
        ],
      ),
    );
  }
}

class _LobbyCards extends StatelessWidget {
  const _LobbyCards({
    required this.progress,
    this.onPreview,
    this.previewSelected,
    this.onDeveloper,
  });

  final FreeFortuneProgress progress;
  final ValueChanged<int>? onPreview;
  final int? previewSelected;
  final VoidCallback? onDeveloper;

  @override
  Widget build(BuildContext context) {
    return Column(
      children: [
        FreeFortuneRings(progress: progress),
        const SizedBox(height: AppSpacing.s8),
        const FreeFortuneHow(),
        const SizedBox(height: AppSpacing.s8),
        FreeFortuneSteps(progress: progress),
        const SizedBox(height: AppSpacing.s8),
        Text(
          FreeFortuneAccessCopy.footnote,
          textAlign: TextAlign.center,
          style: ReadingTypography.footnote(),
        ),
        if (onPreview != null) ...[
          const SizedBox(height: AppSpacing.s16),
          FreeFortunePreviewBar(selected: previewSelected, onSelected: onPreview!),
        ],
        if (onDeveloper != null)
          OraclyPressable(
            label: FreeFortuneAccessCopy.developer,
            onTap: onDeveloper,
            child: ConstrainedBox(
              constraints: const BoxConstraints(minHeight: AppSpacing.s48),
              child: Center(
                child: Text(
                  FreeFortuneAccessCopy.developer,
                  style: ReadingTypography.label(),
                ),
              ),
            ),
          ),
      ],
    );
  }
}
