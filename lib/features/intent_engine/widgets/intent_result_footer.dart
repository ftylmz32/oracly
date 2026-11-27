import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/modules/oracly_feature_id.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../copy/intent_copy.dart';
import '../providers/intent_providers.dart';
import 'intent_recommendation_actions.dart';

class IntentResultFooter extends ConsumerWidget {
  const IntentResultFooter({
    super.key,
    required this.alternative,
    required this.alternativeId,
  });

  final String alternative;
  final OraclyFeatureId alternativeId;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final ink = OraclyPalette.ink;
    final label = IntentCopy.alternative(alternative);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        OraclyPressable(
          onTap: () => openIntentDiscovery(context, ref, alternativeId),
          label: label,
          child: Padding(
            padding: const EdgeInsets.symmetric(vertical: 8),
            child: Row(
              children: [
                const Icon(
                  Icons.layers_outlined,
                  size: 16,
                  color: OraclyPalette.brightGold,
                ),
                const SizedBox(width: 8),
                Expanded(
                  child: Text(
                    label,
                    style: ReadingTypography.metadata(color: ink).copyWith(
                      fontWeight: FontWeight.w600,
                      letterSpacing: 0,
                    ),
                  ),
                ),
                const Icon(
                  Icons.chevron_right_rounded,
                  size: 18,
                  color: OraclyPalette.brightGold,
                ),
              ],
            ),
          ),
        ),
        const Divider(height: 12, thickness: 0.6, color: Color(0x33E8C872)),
        Row(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            const Padding(
              padding: EdgeInsets.only(top: 2),
              child: Icon(
                Icons.verified_user_outlined,
                size: 14,
                color: OraclyPalette.brightGold,
              ),
            ),
            const SizedBox(width: 8),
            Expanded(
              child: Text(
                IntentCopy.privacy,
                style: ReadingTypography.footnote(
                  color: ink.withValues(alpha: 0.78),
                ).copyWith(fontSize: 11.5, height: 1.35, letterSpacing: 0),
              ),
            ),
            const SizedBox(width: 8),
            OraclyPressable(
              onTap: () => ref.read(intentControllerProvider.notifier).clear(),
              label: IntentCopy.clear,
              child: Text(
                IntentCopy.clear,
                style: ReadingTypography.metadata(
                  color: OraclyPalette.brightGold,
                ).copyWith(fontWeight: FontWeight.w600, letterSpacing: 0),
              ),
            ),
          ],
        ),
      ],
    );
  }
}
