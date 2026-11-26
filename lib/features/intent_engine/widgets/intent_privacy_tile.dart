/// Deletes intention history from Privacy without touching discoveries.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/ui/oracly_dialog.dart';
import '../../../shared/ui/oracly_snackbar.dart';
import '../../premium/presentation/widgets/settings_tiles.dart';
import '../copy/intent_copy.dart';
import '../providers/intent_providers.dart';

class IntentPrivacyTile extends ConsumerWidget {
  const IntentPrivacyTile({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return SettingsNavTile(
      icon: Icons.spa_outlined,
      title: IntentCopy.deleteTitle,
      subtitle: IntentCopy.deleteSub,
      onTap: () => _confirm(context, ref),
    );
  }

  Future<void> _confirm(BuildContext context, WidgetRef ref) async {
    final confirmed = await OraclyDialog.confirm(
      context,
      title: IntentCopy.confirmTitle,
      message: IntentCopy.confirmBody,
      confirmLabel: IntentCopy.deleteWord,
      destructive: true,
    );
    if (confirmed != true || !context.mounted) return;
    await ref.read(intentControllerProvider.notifier).clear();
    if (!context.mounted) return;
    OraclySnackBar.show(context, message: IntentCopy.deleted);
  }
}
