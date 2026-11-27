/// Two rows of four intentions. Selection stays local until confirm.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../copy/intent_copy.dart';
import '../models/user_intent.dart';
import 'intent_choice_tile.dart';
import 'intent_gold_button.dart';

class IntentChoicePanel extends StatefulWidget {
  const IntentChoicePanel({super.key, required this.onSelect});

  final ValueChanged<UserIntent> onSelect;

  @override
  State<IntentChoicePanel> createState() => _IntentChoicePanelState();
}

class _IntentChoicePanelState extends State<IntentChoicePanel> {
  UserIntent? _chosen;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyChrome.goldLight;
    return SingleChildScrollView(
      child: Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        SizedBox(
          height: 34,
          child: Stack(
            alignment: Alignment.center,
            children: [
              Text(
                IntentCopy.choose,
                textAlign: TextAlign.center,
                style: OraclyDisplayType.luna(size: 24),
              ),
              Align(
                alignment: Alignment.centerRight,
                child: OraclyPressable(
                  onTap: () => Navigator.of(context).pop(),
                  label: MaterialLocalizations.of(context).closeButtonLabel,
                  child: Icon(Icons.close_rounded, color: gold, size: 22),
                ),
              ),
            ],
          ),
        ),
        const SizedBox(height: 8),
        Text(
          IntentCopy.subtitle,
          textAlign: TextAlign.center,
          maxLines: 2,
          style: ReadingTypography.footnote(color: OraclyPalette.ink).copyWith(
            fontSize: 12.5,
            letterSpacing: 0,
            height: 1.35,
          ),
        ),
        const SizedBox(height: 16),
        GridView.count(
          crossAxisCount: 4,
          shrinkWrap: true,
          physics: const NeverScrollableScrollPhysics(),
          mainAxisSpacing: 8,
          crossAxisSpacing: 8,
          childAspectRatio: 0.92,
          children: [
            for (final intent in UserIntent.values)
              IntentChoiceTile(
                intent: intent,
                selected: _chosen == intent,
                onTap: () => setState(() => _chosen = intent),
              ),
          ],
        ),
        const SizedBox(height: 18),
        IntentGoldButton(
          label: IntentCopy.begin,
          enabled: _chosen != null,
          onTap: _chosen == null
              ? null
              : () {
                  final intent = _chosen!;
                  Navigator.of(context).pop();
                  widget.onSelect(intent);
                },
        ),
      ],
      ),
    );
  }
}
