/// Eight intentions in one quiet row. Choosing does not call a model.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/crescent_mark.dart';
import '../../../core/visual/metal_frame_painter.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../home/reference/home_reference_card_shell.dart';
import '../../home/reference/home_reference_tokens.dart';
import '../copy/intent_copy.dart';
import '../models/user_intent.dart';
import 'intent_choice_sheet.dart';
import 'intent_gold_button.dart';
import 'intent_nebula.dart';

class IntentPicker extends StatelessWidget {
  const IntentPicker({
    super.key,
    required this.onSelect,
    required this.onSkip,
    this.onCancel,
  });

  final ValueChanged<UserIntent> onSelect;
  final VoidCallback onSkip;
  final VoidCallback? onCancel;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    final skip = onCancel == null ? IntentCopy.skip : IntentCopy.cancel;
    return HomeReferenceCardShell(
      key: const ValueKey('intent-picker'),
      premium: false,
      glowStrength: 0.16,
      borderRadius: HomeReferenceTokens.orGuideRadius,
      padding: EdgeInsets.zero,
      child: ClipRRect(
        borderRadius: HomeReferenceTokens.orGuideRadius,
        child: CustomPaint(
          painter: const IntentNebulaPainter(),
          foregroundPainter: const MetalFramePainter(radius: 22),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(10, 12, 12, 12),
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.center,
              children: [
                const SizedBox(
                  width: 58,
                  height: 72,
                  child: CrescentMark(size: 46),
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Text(
                        IntentCopy.title,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: OraclyDisplayType.cardTitle(size: 17),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        IntentCopy.subtitle,
                        maxLines: 2,
                        overflow: TextOverflow.ellipsis,
                        style: ReadingTypography.footnote(
                          color: OraclyPalette.ink,
                        ).copyWith(fontSize: 12.5, height: 1.35, letterSpacing: 0),
                      ),
                      const SizedBox(height: 10),
                      Row(
                        children: [
                          Flexible(
                            flex: 3,
                            child: IntentGoldButton(
                              label: IntentCopy.choose,
                              height: 34,
                              onTap: () async {
                                await openIntentChoices(
                                  context: context,
                                  onSelect: onSelect,
                                );
                                onCancel?.call();
                              },
                            ),
                          ),
                          const SizedBox(width: 8),
                          Container(
                            width: 1,
                            height: 16,
                            color: gold.withValues(alpha: 0.28),
                          ),
                          const SizedBox(width: 8),
                          Flexible(
                            child: OraclyPressable(
                              onTap: onCancel ?? onSkip,
                              label: skip,
                              child: Text(
                                skip,
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: ReadingTypography.metadata(
                                  color: OraclyPalette.brightGold,
                                ).copyWith(
                                  letterSpacing: 0,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ],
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
