/// Optional intention on Home. Inline, never a launch popup.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/l10n/l10n.dart';
import '../models/user_intent.dart';
import '../providers/intent_providers.dart';
import 'intent_picker.dart';
import 'intent_quiet_skip.dart';
import 'intent_recommendation_view.dart';

class IntentHomeSection extends ConsumerStatefulWidget {
  const IntentHomeSection({super.key});

  @override
  ConsumerState<IntentHomeSection> createState() => _IntentHomeSectionState();
}

class _IntentHomeSectionState extends ConsumerState<IntentHomeSection> {
  bool _editing = false;

  @override
  Widget build(BuildContext context) {
    OraclyL10n.depend(context);
    final snapshot = ref.watch(intentControllerProvider);
    final showPicker = _editing || snapshot.status == IntentStatus.unset;
    return showPicker
          ? IntentPicker(
              onSelect: (intent) async {
                await ref.read(intentControllerProvider.notifier).select(intent);
                if (mounted) setState(() => _editing = false);
              },
              onSkip: () async {
                await ref.read(intentControllerProvider.notifier).skip();
                if (mounted) setState(() => _editing = false);
              },
              onCancel: snapshot.isSelected
                  ? () => setState(() => _editing = false)
                  : null,
            )
          : snapshot.status == IntentStatus.skipped
              ? IntentQuietSkip(
                  onChoose: () => setState(() => _editing = true),
                )
              : IntentRecommendationView(
                  onChange: () => setState(() => _editing = true),
                );
  }
}

