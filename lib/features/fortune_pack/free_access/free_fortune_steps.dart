library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_frame.dart';
import 'free_fortune_progress.dart';
class FreeFortuneSteps extends StatelessWidget {
  const FreeFortuneSteps({super.key, required this.progress});

  final FreeFortuneProgress progress;

  @override
  Widget build(BuildContext context) {
    return FreeFortuneFrame(
      glass: true,
      padding: const EdgeInsets.symmetric(vertical: AppSpacing.s4),
      child: Column(
        children: [
          for (var index = 1; index <= FreeFortuneProgress.total; index++) ...[
            _StepRow(index: index, state: progress.stateFor(index)),
            if (index < FreeFortuneProgress.total)
              Divider(
                height: 1,
                thickness: 1,
                color: AppColors.gold.withValues(alpha: 0.22),
              ),
          ],
        ],
      ),
    );
  }
}

class _StepRow extends StatelessWidget {
  const _StepRow({required this.index, required this.state});

  final int index;
  final FreeFortuneStepState state;

  @override
  Widget build(BuildContext context) {
    final title = FreeFortuneAccessCopy.stepTitle(index);
    final status = FreeFortuneAccessCopy.stepStatus(state);
    final current = state == FreeFortuneStepState.current;
    return Semantics(
      label: '$title, $status',
      child: Padding(
        padding: EdgeInsets.symmetric(
          horizontal: current ? AppSpacing.s8 : 0,
          vertical: current ? AppSpacing.s8 : 0,
        ),
        child: DecoratedBox(
        decoration: BoxDecoration(
          color: current ? AppColors.primaryPurple : null,
          borderRadius: current ? BorderRadius.circular(AppSpacing.s16) : null,
          border: current ? Border.all(color: AppColors.goldLight, width: 1.6) : null,
          boxShadow: current
              ? [BoxShadow(color: AppColors.goldLight.withValues(alpha: 0.9), blurRadius: 12)]
              : null,
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s12, vertical: AppSpacing.s8),
          child: Row(
            children: [
              const _Mark(),
              const SizedBox(width: AppSpacing.s12),
              Expanded(child: Text(title, style: ReadingTypography.bodySmall())),
              const SizedBox(width: AppSpacing.s8),
              Flexible(child: _Status(state: state, label: status)),
            ],
          ),
        ),
        ),
      ),
    );
  }
}

class _Mark extends StatelessWidget {
  const _Mark();

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(AppSpacing.s8),
        border: Border.all(color: AppColors.goldLight.withValues(alpha: 0.8)),
        color: AppColors.nearBlack.withValues(alpha: 0.45),
      ),
      child: const SizedBox(
        width: AppSpacing.s24,
        height: AppSpacing.s24,
        child: Icon(Icons.play_circle_outline_rounded, color: AppColors.goldLight, size: 18),
      ),
    );
  }
}

class _Status extends StatelessWidget {
  const _Status({required this.state, required this.label});

  final FreeFortuneStepState state;
  final String label;

  @override
  Widget build(BuildContext context) {
    final done = state == FreeFortuneStepState.done;
    final current = state == FreeFortuneStepState.current;
    final icon = done
        ? Icons.check_rounded
        : current ? Icons.play_arrow_rounded : Icons.schedule_rounded;
    final color = done ? AppColors.success : AppColors.goldLight;
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(AppSpacing.s20),
        color: done
            ? AppColors.success.withValues(alpha: 0.16)
            : AppColors.nearBlack.withValues(alpha: 0.35),
        border: Border.all(
          color: color.withValues(alpha: done || current ? 0.9 : 0.35),
        ),
      ),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: AppSpacing.s8, vertical: AppSpacing.s4),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Icon(icon, size: 14, color: color),
            const SizedBox(width: AppSpacing.s4),
            Flexible(
              child: Text(
                label,
                textAlign: TextAlign.end,
                style: ReadingTypography.label(color: color),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
