/// Six rings on a night card. Completed steps glow gold.
library;

import 'package:flutter/material.dart';

import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_frame.dart';
import 'free_fortune_progress.dart';

class FreeFortuneRings extends StatelessWidget {
  const FreeFortuneRings({super.key, required this.progress});

  final FreeFortuneProgress progress;

  @override
  Widget build(BuildContext context) {
    return FreeFortuneFrame(
      highlighted: true,
      backdrop: AppAssets.freeFortuneRidge,
      backdropAlignment: const Alignment(-0.45, 1),
      backdropFit: BoxFit.fitWidth,
      backdropScale: 5,
      padding: const EdgeInsets.fromLTRB(
        AppSpacing.s16,
        AppSpacing.s12,
        AppSpacing.s16,
        AppSpacing.s12,
      ),
      child: Column(
        children: [
          Text(
            '◆  ${FreeFortuneAccessCopy.progressTitle}  ◆',
            textAlign: TextAlign.center,
            style: ReadingTypography.sectionLabel(fontSize: 13),
          ),
          const SizedBox(height: AppSpacing.s8),
          Semantics(
            label: FreeFortuneAccessCopy.progressLabel(progress.completed),
            child: DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(AppSpacing.s20),
                color: AppColors.nearBlack.withValues(alpha: 0.45),
                border: Border.all(
                  color: AppColors.goldLight.withValues(alpha: 0.85),
                ),
              ),
              child: Padding(
                padding: const EdgeInsets.symmetric(
                  horizontal: AppSpacing.s16,
                  vertical: AppSpacing.s8,
                ),
                child: Text(
                  FreeFortuneAccessCopy.progressLabel(progress.completed),
                  style: ReadingTypography.sectionTitle(fontSize: 16),
                ),
              ),
            ),
          ),
          const SizedBox(height: AppSpacing.s12),
          _RingRow(progress: progress),
        ],
      ),
    );
  }
}

class _RingRow extends StatelessWidget {
  const _RingRow({required this.progress});

  final FreeFortuneProgress progress;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final diameter = constraints.maxWidth >= 300
            ? AppSpacing.s40
            : AppSpacing.s32;
        return SizedBox(
          height: diameter,
          child: Stack(
            alignment: Alignment.center,
            children: [
              Container(
                height: 2,
                margin: EdgeInsets.symmetric(horizontal: diameter / 2),
                color: AppColors.gold.withValues(alpha: 0.55),
              ),
              Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: [
                  for (var index = 1; index <= FreeFortuneProgress.total; index++)
                    _Ring(state: progress.stateFor(index), diameter: diameter),
                ],
              ),
            ],
          ),
        );
      },
    );
  }
}

class _Ring extends StatelessWidget {
  const _Ring({required this.state, required this.diameter});

  final FreeFortuneStepState state;
  final double diameter;

  @override
  Widget build(BuildContext context) {
    final done = state == FreeFortuneStepState.done;
    final current = state == FreeFortuneStepState.current;
    return DecoratedBox(
      decoration: BoxDecoration(
        shape: BoxShape.circle,
        color: done ? AppColors.goldLight : AppColors.nearBlack,
        border: Border.all(
          color: AppColors.goldLight,
          width: done || current ? 2.4 : 1.6,
        ),
        boxShadow: done || current
            ? [
                BoxShadow(
                  color: AppColors.goldLight.withValues(alpha: done ? 1 : 0.75),
                  blurRadius: done ? 22 : 14,
                  spreadRadius: done ? 1 : 0,
                ),
              ]
            : null,
      ),
      child: SizedBox(
        width: diameter,
        height: diameter,
        child: done
            ? Icon(
                Icons.check_rounded,
                size: diameter * 0.58,
                color: AppColors.nearBlack,
              )
            : null,
      ),
    );
  }
}
