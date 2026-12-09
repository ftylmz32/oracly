/// Quiet notes. The three claims stay; they do not compete with the packs.
library;

import 'package:flutter/material.dart';

import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/reading_typography.dart';
import 'fortune_pack_offer_copy.dart';
import 'fortune_pack_surface.dart';

class FortunePackTrustBlock extends StatelessWidget {
  const FortunePackTrustBlock({super.key, this.notes = FortunePackOfferCopy.trust});

  final List<(String, String)> notes;

  @override
  Widget build(BuildContext context) {
    final answer = ReadingTypography.secondary().copyWith(fontSize: 12, height: 1.3);
    return FortunePackSurface(
      padding: const EdgeInsets.all(AppSpacing.s12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          for (var i = 0; i < notes.length; i++) ...[
            Text(notes[i].$1, style: ReadingTypography.sectionLabel(fontSize: 11)),
            Text(notes[i].$2, style: answer),
            if (i != notes.length - 1) const SizedBox(height: AppSpacing.s8),
          ],
        ],
      ),
    );
  }
}
