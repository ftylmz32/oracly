/// Luna explains the coffee reading. The words are fixed. No model is called.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/oracly_app_bar.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/craftsmanship_rhythm.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_gold_button.dart';
import '../../../shared/widgets/oracly_scaffold.dart';
import 'fortune_pack_atmosphere.dart';
import 'fortune_pack_chamber.dart';
import 'fortune_pack_luna_note.dart';
import 'fortune_pack_luna_portrait.dart';
import 'fortune_pack_offer_copy.dart';

class FortunePackLunaNoteScreen extends StatelessWidget {
  const FortunePackLunaNoteScreen({super.key, this.atmosphere, this.onContinue});

  final Gradient? atmosphere;
  final VoidCallback? onContinue;

  TextStyle _style(String line, bool closing) {
    if (line == 'Peki neden ücretli?') {
      return ReadingTypography.sectionTitle(fontSize: 18);
    }
    return closing ? ReadingTypography.closing() : ReadingTypography.body();
  }

  @override
  Widget build(BuildContext context) {
    final words = FortunePackLunaNote.paragraphs;
    return OraclyScaffold(
      backgroundGradient: atmosphere ?? FortunePackChamber.background,
      child: Stack(
        children: [
          const Positioned.fill(child: FortunePackAtmosphere(stars: false)),
          Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              OraclyAppBar.back(
                title: FortunePackOfferCopy.sampleTitle,
                onBack: () => Navigator.maybePop(context),
              ),
              Expanded(
                child: ListView(
                  physics: CraftsmanshipRhythm.scrollPhysics,
                  padding: const EdgeInsets.fromLTRB(
                    AppSpacing.s24,
                    AppSpacing.s8,
                    AppSpacing.s24,
                    AppSpacing.s32,
                  ),
                  children: [
                    const FortunePackLunaPortrait(),
                    SizedBox(height: CraftsmanshipRhythm.paragraphGap),
                    for (var i = 0; i < words.length; i++) ...[
                      Text(words[i], style: _style(words[i], i == words.length - 1)),
                      if (i != words.length - 1)
                        SizedBox(height: CraftsmanshipRhythm.paragraphGap),
                    ],
                  ],
                ),
              ),
              if (onContinue != null)
                Padding(
                  padding: const EdgeInsets.fromLTRB(
                    AppSpacing.s24,
                    AppSpacing.s8,
                    AppSpacing.s24,
                    AppSpacing.s16,
                  ),
                  child: OraclyGoldButton(
                    label: 'Fal haklarına geç',
                    expanded: true,
                    onPressed: onContinue,
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}
