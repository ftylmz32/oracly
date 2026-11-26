/// Eight intentions in the existing sheet. Home stays one quiet control.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/ui/oracly_bottom_sheet.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../copy/intent_copy.dart';
import '../models/user_intent.dart';

Future<void> openIntentChoices({
  required BuildContext context,
  required ValueChanged<UserIntent> onSelect,
}) {
  return OraclyBottomSheet.show<void>(
    context,
    title: IntentCopy.choose,
    child: Padding(
      padding: const EdgeInsets.fromLTRB(16, 0, 16, 8),
      child: Wrap(
        spacing: 8,
        runSpacing: 8,
        children: [
          for (final intent in UserIntent.values)
            _IntentSheetChip(
              label: IntentCopy.label(intent),
              onTap: () => onSelect(intent),
            ),
        ],
      ),
    ),
  );
}

class _IntentSheetChip extends StatelessWidget {
  const _IntentSheetChip({required this.label, required this.onTap});

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    return OraclyPressable(
      onTap: () {
        Navigator.of(context).pop();
        onTap();
      },
      label: label,
      borderRadius: BorderRadius.circular(22),
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(22),
          border: Border.all(color: gold.withValues(alpha: 0.45)),
        ),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 12),
          child: Text(
            label,
            style: ReadingTypography.metadata(color: gold),
          ),
        ),
      ),
    );
  }
}
