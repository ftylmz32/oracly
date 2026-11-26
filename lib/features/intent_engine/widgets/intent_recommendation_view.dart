/// Luna's suggestion. Compact so a chosen intention does not grow Home.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/navigation/oracly_navigation_service.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import '../../home/copy/home_discovery_copy.dart';
import '../../home/reference/home_reference_card_shell.dart';
import '../../home/reference/home_reference_tokens.dart';
import '../copy/intent_copy.dart';
import '../providers/intent_providers.dart';
import 'intent_recommendation_actions.dart';
import 'intent_text_action.dart';

class IntentRecommendationView extends ConsumerWidget {
  const IntentRecommendationView({super.key, required this.onChange});

  final VoidCallback onChange;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final snapshot = ref.watch(intentControllerProvider);
    final plan = ref.watch(intentPlanProvider);
    final intent = snapshot.intent;
    if (plan == null || intent == null) return const SizedBox.shrink();
    final gold = OraclyA11y.goldReadable(OraclyChrome.goldLight);
    final feature = HomeDiscoveryCopy.title(plan.primary);
    final other = HomeDiscoveryCopy.title(plan.alternative);
    final reason = IntentCopy.reason(
      kind: plan.reason,
      intent: intent,
      feature: feature,
      other: other,
    );
    return HomeReferenceCardShell(
      key: const ValueKey('intent-recommendation'),
      premium: false,
      glowStrength: 0.72,
      borderRadius: HomeReferenceTokens.orGuideRadius,
      padding: const EdgeInsets.fromLTRB(12, 8, 12, 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            IntentCopy.luna,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: ReadingTypography.metadata(color: gold),
          ),
          Text(
            reason,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: ReadingTypography.footnote(color: AppColors.textSecondary),
          ),
          SizedBox(
            height: 44,
            child: Row(
              children: [
                Expanded(child: _IntentActions(feature: feature, other: other)),
                IntentTextAction(label: IntentCopy.change, onTap: onChange),
                IntentTextAction(
                  label: IntentCopy.clear,
                  onTap: () =>
                      ref.read(intentControllerProvider.notifier).clear(),
                ),
              ],
            ),
          ),
          Text(
            IntentCopy.privacy,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: ReadingTypography.footnote(color: AppColors.textHint),
          ),
        ],
      ),
    );
  }
}

class _IntentActions extends ConsumerWidget {
  const _IntentActions({required this.feature, required this.other});

  final String feature;
  final String other;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final snapshot = ref.watch(intentControllerProvider);
    final plan = ref.watch(intentPlanProvider);
    final intent = snapshot.intent;
    if (plan == null || intent == null) return const SizedBox.shrink();
    return SingleChildScrollView(
      scrollDirection: Axis.horizontal,
      child: Row(
        children: [
          IntentTextAction(
            label: IntentCopy.start(feature),
            filled: true,
            onTap: () => openIntentDiscovery(context, ref, plan.primary),
          ),
          const SizedBox(width: 12),
          IntentTextAction(
            label: IntentCopy.alternative(other),
            onTap: () => openIntentDiscovery(context, ref, plan.alternative),
          ),
          const SizedBox(width: 12),
          IntentTextAction(
            label: snapshot.useHistory
                ? '${IntentCopy.history} · ✓'
                : IntentCopy.history,
            onTap: () => ref
                .read(intentControllerProvider.notifier)
                .setUseHistory(!snapshot.useHistory),
          ),
          const SizedBox(width: 12),
          IntentTextAction(
            label: IntentCopy.trace,
            onTap: () => leaveIntentTrace(context, ref, intent),
          ),
          const SizedBox(width: 12),
          Semantics(
            button: true,
            label: IntentCopy.talkNote,
            child: IntentTextAction(
              label: IntentCopy.talk,
              onTap: () => OraclyNavigationService.openChat(context),
            ),
          ),
        ],
      ),
    );
  }
}
