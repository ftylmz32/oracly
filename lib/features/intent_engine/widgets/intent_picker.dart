/// Eight intentions in one quiet row. Choosing does not call a model.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../home/reference/home_reference_card_shell.dart';
import '../../home/reference/home_reference_tokens.dart';
import '../copy/intent_copy.dart';
import '../models/user_intent.dart';
import 'intent_choice_sheet.dart';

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
    return HomeReferenceCardShell(
      key: const ValueKey('intent-picker'),
      premium: false,
      glowStrength: 0.7,
      borderRadius: HomeReferenceTokens.orGuideRadius,
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            IntentCopy.title,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: ReadingTypography.metadata(color: gold).copyWith(
              fontSize: 14,
              height: 1.15,
            ),
          ),
          Text(
            IntentCopy.subtitle,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: ReadingTypography.footnote(color: AppColors.textHint),
          ),
          const SizedBox(height: 6),
          SizedBox(
            height: 40,
            child: Row(
              children: [
                Expanded(
                  child: _ChooseIntent(onSelect: onSelect),
                ),
                const SizedBox(width: 8),
                OraclyPressable(
                  onTap: onCancel ?? onSkip,
                  label: onCancel == null ? IntentCopy.skip : IntentCopy.cancel,
                  child: SizedBox(
                    height: 40,
                    child: Center(
                      child: Text(
                        onCancel == null ? IntentCopy.skip : IntentCopy.cancel,
                        style: ReadingTypography.metadata().copyWith(
                          fontSize: 13,
                        ),
                      ),
                    ),
                  ),
                ),
              ],
            ),
          ),
        ],
      ),
    );
  }
}

class _ChooseIntent extends StatelessWidget {
  const _ChooseIntent({required this.onSelect});

  final ValueChanged<UserIntent> onSelect;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    return OraclyPressable(
      onTap: () => openIntentChoices(context: context, onSelect: onSelect),
      label: IntentCopy.choose,
      borderRadius: BorderRadius.circular(22),
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(22),
          border: Border.all(color: gold.withValues(alpha: 0.45)),
        ),
        child: SizedBox(
          height: 40,
          child: Center(
            child: Text(
              IntentCopy.choose,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: ReadingTypography.metadata(color: gold),
            ),
          ),
        ),
      ),
    );
  }
}
