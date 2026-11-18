/// Pinned gold action. It never decides that a reading may start.
library;

import 'package:flutter/material.dart';

import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_cta_face.dart';
import 'free_fortune_progress.dart';

class FreeFortuneDock extends StatelessWidget {
  const FreeFortuneDock({
    super.key,
    required this.progress,
    this.note,
    this.onWatch,
    this.onOpen,
  });

  final FreeFortuneProgress progress;
  final String? note;
  final VoidCallback? onWatch;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    return Padding(
        padding: const EdgeInsets.fromLTRB(
          AppSpacing.s20,
          AppSpacing.s8,
          AppSpacing.s20,
          AppSpacing.s12,
        ),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (note != null && note!.trim().isNotEmpty) ...[
              Text(
                note!,
                maxLines: 3,
                overflow: TextOverflow.ellipsis,
                textAlign: TextAlign.center,
                style: ReadingTypography.footnote(),
              ),
              const SizedBox(height: AppSpacing.s8),
            ],
            FreeFortuneCta(progress: progress, onWatch: onWatch, onOpen: onOpen),
          ],
        ),
    );
  }
}

class FreeFortuneCta extends StatelessWidget {
  const FreeFortuneCta({
    super.key,
    required this.progress,
    this.onWatch,
    this.onOpen,
  });

  final FreeFortuneProgress progress;
  final VoidCallback? onWatch;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final label = FreeFortuneAccessCopy.cta(progress);
    final watch = label == FreeFortuneAccessCopy.watch;
    final open =
        label == FreeFortuneAccessCopy.openReading && progress.readingOpen;
    final onTap = watch ? onWatch : open ? onOpen : null;
    return FreeFortuneCtaFace(label: label, onTap: onTap);
  }
}
