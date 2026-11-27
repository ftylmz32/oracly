/// Chosen intention, Luna's suggestion, and the two discovery doors.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/metal_frame_painter.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../home/copy/home_discovery_copy.dart';
import '../../home/reference/home_reference_tokens.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../copy/intent_copy.dart';
import '../providers/intent_providers.dart';
import 'intent_emblem.dart';
import 'intent_recommendation_actions.dart';
import 'intent_result_cta.dart';
import 'intent_result_footer.dart';

class IntentRecommendationView extends ConsumerWidget {
  const IntentRecommendationView({super.key, required this.onChange});

  final VoidCallback onChange;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final snapshot = ref.watch(intentControllerProvider);
    final plan = ref.watch(intentPlanProvider);
    final intent = snapshot.intent;
    if (plan == null || intent == null) return const SizedBox.shrink();
    final feature = HomeDiscoveryCopy.title(plan.primary);
    final other = HomeDiscoveryCopy.title(plan.alternative);
    final reason = IntentCopy.suggestion(intent, feature);
    final ink = OraclyPalette.ink;
    return CustomPaint(
      key: const ValueKey('intent-recommendation'),
      foregroundPainter: MetalFramePainter(
        radius: HomeReferenceTokens.orGuideRadius.topLeft.x,
      ),
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: HomeReferenceTokens.orGuideRadius,
          gradient: const LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [Color(0xFF2A1846), Color(0xFF160C28), Color(0xFF100818)],
          ),
        ),
        child: Padding(
          padding: const EdgeInsets.fromLTRB(14, 12, 14, 10),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            mainAxisSize: MainAxisSize.min,
            children: [
              Row(
                children: [
                  const DecoratedBox(
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: OraclyPalette.brightGold,
                    ),
                    child: SizedBox.square(dimension: 7),
                  ),
                  const SizedBox(width: 8),
                  Expanded(
                    child: Text(
                      IntentCopy.today,
                      maxLines: 1,
                      style: OraclyDisplayType.section(size: 14),
                    ),
                  ),
                  OraclyPressable(
                    onTap: onChange,
                    label: IntentCopy.change,
                    child: Text(
                      IntentCopy.change,
                      style: ReadingTypography.metadata(color: OraclyPalette.brightGold)
                          .copyWith(fontWeight: FontWeight.w600, letterSpacing: 0),
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 4),
              Text(
                IntentCopy.label(intent),
                style: OraclyDisplayType.cardTitle(size: 22).copyWith(height: 1.05),
              ),
              const SizedBox(height: 8),
              const Center(
                child: SizedBox(
                  width: 88,
                  child: Divider(height: 1, thickness: 0.7, color: Color(0x66E8C872)),
                ),
              ),
              const SizedBox(height: 8),
              Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  IntentEmblem(intent: intent),
                  const SizedBox(width: 12),
                  Expanded(
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        Text(
                          IntentCopy.luna,
                          style: ReadingTypography.metadata(color: ink)
                              .copyWith(letterSpacing: 0),
                        ),
                        const SizedBox(height: 2),
                        Text(
                          feature,
                          style: OraclyDisplayType.cardTitle(size: 20),
                        ),
                        const SizedBox(height: 4),
                        Text(
                          reason,
                          style: ReadingTypography.footnote(color: ink)
                              .copyWith(height: 1.35, letterSpacing: 0),
                        ),
                      ],
                    ),
                  ),
                ],
              ),
              const SizedBox(height: 12),
              IntentResultCta(
                label: IntentCopy.start(feature),
                onTap: () => openIntentDiscovery(context, ref, plan.primary),
              ),
              const SizedBox(height: 8),
              IntentResultFooter(
                alternative: other,
                alternativeId: plan.alternative,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
