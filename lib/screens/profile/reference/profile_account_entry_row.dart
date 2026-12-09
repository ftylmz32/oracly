/// Quiet optional "Connect Account" entry on Profile for anonymous users.
/// Hidden automatically once the user has connected a registered account.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/auth_copy.dart';
import '../../../core/auth/presentation/account_sign_in_sheet.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/providers/backend_providers.dart';
import '../../../core/theme/app_spacing.dart';
import '../../../core/theme/app_text_styles.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../features/fortune_pack/energy/energy_providers.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'profile_reference_card_shell.dart';
import 'profile_reference_tokens.dart';
import 'profile_surface_weight.dart';

class ProfileAccountEntryRow extends ConsumerWidget {
  const ProfileAccountEntryRow({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    ref.watch(firebaseAuthUserProvider);
    final auth = ref.watch(authServiceProvider);
    if (!auth.isConfigured || !auth.isCurrentUserAnonymous) {
      return const SizedBox.shrink();
    }
    return Padding(
      padding: EdgeInsets.only(bottom: ProfileReferenceTokens.afterHighlight),
      child: ProfileReferenceCardShell(
        weight: ProfileSurfaceWeight.story,
        padding: EdgeInsets.zero,
        child: OraclyPressable(
          onTap: () async {
            final connected = await AccountSignInSheet.open(context);
            if (connected) ref.invalidate(energyBalanceProvider);
          },
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 14),
            child: Row(
              children: [
                Icon(
                  Icons.person_add_alt_1_outlined,
                  size: 20,
                  color: OraclyChrome.goldLight.withValues(alpha: 0.92),
                ),
                SizedBox(width: AppSpacing.s12),
                Expanded(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        AuthCopy.signInTitle,
                        style: AppTextStyles.labelLarge.copyWith(
                          fontWeight: FontWeight.w600,
                          color: OraclyChrome.goldLight.withValues(alpha: 0.94),
                        ),
                      ),
                      SizedBox(height: AppSpacing.s4),
                      Text(
                        AuthCopy.signInSubtitle,
                        softWrap: true,
                        style: ReadingTypography.bodyCore(
                          color: OraclyChrome.cream.withValues(alpha: 0.76),
                        ),
                      ),
                    ],
                  ),
                ),
                Icon(
                  Icons.chevron_right_rounded,
                  size: 20,
                  color: OraclyChrome.gold.withValues(alpha: 0.45),
                ),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
