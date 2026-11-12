/// v13 — "Create deletion code" on My Data.
library;

import 'package:flutter/material.dart';
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../../core/theme/app_colors.dart';
import '../../../../core/theme/app_spacing.dart';
import '../../../../core/theme/app_text_styles.dart';
import '../../../../features/premium/presentation/widgets/settings_tiles.dart';
import '../../../../shared/ui/oracly_dialog.dart';
import '../../../../shared/ui/oracly_dialog_actions.dart';
import '../../../../shared/ui/oracly_dialog_surface.dart';
import '../../../../shared/ui/oracly_snackbar.dart';
import '../../../../shared/widgets/oracly_entrance.dart';
import '../../../../shared/widgets/oracly_gold_button.dart';
import '../../../../shared/widgets/oracly_text_action.dart';
import '../../copy/privacy_control_copy.dart';
import '../../providers/privacy_control_providers.dart';
import '../../services/account_deletion_code_service.dart';

class PrivacyDeletionCodeTile extends ConsumerWidget {
  const PrivacyDeletionCodeTile({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return OraclyEntrance.staggered(
      index: 4,
      child: SettingsNavTile(
        icon: Icons.key_outlined,
        title: PrivacyControlCopy.deletionCode,
        subtitle: PrivacyControlCopy.deletionCodeSub,
        onTap: () => _create(context, ref),
      ),
    );
  }

  Future<void> _create(BuildContext context, WidgetRef ref) async {
    final confirmed = await OraclyDialog.confirm(
      context,
      title: PrivacyControlCopy.deletionCodeConfirmTitle,
      message: PrivacyControlCopy.deletionCodeConfirmBody,
      confirmLabel: PrivacyControlCopy.deletionCodeConfirmAction,
    );
    if (confirmed != true || !context.mounted) return;
    final result = await ref.read(accountDeletionCodeServiceProvider).issue();
    if (!context.mounted) return;
    final code = result.code;
    if (code == null) {
      OraclySnackBar.show(context, message: switch (result.failure) {
        DeletionCodeFailure.busy => PrivacyControlCopy.deletionCodeBusy,
        DeletionCodeFailure.rateLimited => PrivacyControlCopy.deletionCodeLimit,
        _ => PrivacyControlCopy.deletionCodeError,
      });
      return;
    }
    await showOraclyDialogSurface<void>(
      context,
      child: Builder(
        builder: (dialogContext) => Padding(
          padding: EdgeInsets.all(AppSpacing.lg),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(
                PrivacyControlCopy.deletionCodeResultTitle,
                style: AppTextStyles.titleMedium.copyWith(
                  color: AppColors.goldLight,
                ),
              ),
              SizedBox(height: AppSpacing.md),
              SelectableText(
                code,
                key: const ValueKey('deletion-code-value'),
                textAlign: TextAlign.center,
                style: AppTextStyles.titleMedium.copyWith(
                  color: AppColors.textPrimary,
                  fontFamily: 'monospace',
                  letterSpacing: 1.2,
                ),
              ),
              SizedBox(height: AppSpacing.md),
              Text(
                PrivacyControlCopy.deletionCodeResultBody,
                style: AppTextStyles.bodySmall.copyWith(
                  color: AppColors.textSecondary,
                ),
              ),
              SizedBox(height: AppSpacing.lg),
              OraclyDialogActions(
                children: [
                  OraclyTextAction(
                    label: PrivacyControlCopy.deletionCodeCopy,
                    onPressed: () async {
                      await Clipboard.setData(ClipboardData(text: code));
                      if (dialogContext.mounted) {
                        OraclySnackBar.show(
                          dialogContext,
                          message: PrivacyControlCopy.deletionCodeCopied,
                        );
                      }
                    },
                  ),
                  OraclyGoldButton(
                    label: PrivacyControlCopy.deletionCodeDone,
                    onPressed: () => Navigator.pop(dialogContext),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
