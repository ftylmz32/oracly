/// Doors from Luna's suggestion. No model call on selection.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/modules/oracly_feature_id.dart';
import '../../../core/modules/oracly_feature_navigation.dart';
import '../../../shared/ui/oracly_snackbar.dart';
import '../copy/intent_copy.dart';
import '../models/user_intent.dart';
import '../providers/intent_providers.dart';

Future<void> openIntentDiscovery(
  BuildContext context,
  WidgetRef ref,
  OraclyFeatureId id,
) async {
  await ref.read(intentControllerProvider.notifier).markStarted(id);
  if (!context.mounted) return;
  OraclyFeatureNavigation.open(context, id);
}

Future<void> leaveIntentTrace(
  BuildContext context,
  WidgetRef ref,
  UserIntent intent,
) async {
  final ritual = ref.read(dailyRitualServiceProvider);
  final existing = ritual.loadToday().personalThought?.trim() ?? '';
  if (existing.isNotEmpty) {
    if (context.mounted) {
      OraclySnackBar.show(context, message: IntentCopy.traceKept);
    }
    return;
  }
  await ritual.saveThought(IntentCopy.traceSentence(intent));
  if (context.mounted) {
    OraclySnackBar.show(context, message: IntentCopy.traceSaved);
  }
}
