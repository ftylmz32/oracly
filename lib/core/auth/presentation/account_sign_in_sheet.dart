/// Calm, non-mandatory account connection sheet (Google on Android/iOS, Apple on iOS).
/// Uses the existing [FirebaseAuthService] via [AccountLinkingAuthService].
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/ui/oracly_dialog.dart';
import '../../../shared/ui/oracly_snackbar.dart';
import '../../../shared/widgets/oracly_button.dart';
import '../../design_system/oracly_chrome.dart';
import '../../providers/backend_providers.dart';
import '../../theme/app_spacing.dart';
import '../../theme/app_text_styles.dart';
import '../../theme/reading_typography.dart';
import '../account_linking_auth_service.dart';
import '../auth_copy.dart';
import '../models/auth_session.dart';

class AccountSignInSheet extends ConsumerStatefulWidget {
  const AccountSignInSheet({super.key});

  /// Opens the account connection sheet. Returns `true` when connected.
  static Future<bool> open(BuildContext context) async {
    final result = await showModalBottomSheet<bool>(
      context: context,
      isScrollControlled: true,
      backgroundColor: Colors.transparent,
      builder: (_) => const AccountSignInSheet(),
    );
    return result == true;
  }

  @override
  ConsumerState<AccountSignInSheet> createState() => _AccountSignInSheetState();
}

class _AccountSignInSheetState extends ConsumerState<AccountSignInSheet> {
  AuthProviderKind? _busyProvider;
  String? _error;

  bool get _busy => _busyProvider != null;
  bool get _showApple => !kIsWeb && defaultTargetPlatform == TargetPlatform.iOS;

  Future<void> _connect(AuthProviderKind provider) async {
    if (_busy) return;
    final raw = ref.read(authServiceProvider);
    final auth = raw is AccountLinkingAuthService
        ? raw as AccountLinkingAuthService
        : null;
    if (auth == null) {
      setState(() => _error = AuthCopy.notConfigured);
      return;
    }
    setState(() {
      _busyProvider = provider;
      _error = null;
    });
    final outcome = await auth.linkOrSignInWithProvider(provider);
    if (!mounted) return;
    if (outcome.status == AccountSignInStatus.collision) {
      setState(() => _busyProvider = null);
      final confirmed = await OraclyDialog.confirm(
        context,
        title: AuthCopy.collisionTitle,
        message: AuthCopy.collisionBody,
        confirmLabel: AuthCopy.collisionSwitch,
        cancelLabel: AuthCopy.collisionCancel,
      );
      if (confirmed != true || !mounted) return;
      setState(() {
        _busyProvider = provider;
        _error = null;
      });
      final switched = await auth.signInWithExistingProvider(provider);
      if (mounted) _handleOutcome(switched);
      return;
    }
    _handleOutcome(outcome);
  }

  void _handleOutcome(AccountSignInOutcome outcome) {
    setState(() => _busyProvider = null);
    switch (outcome.status) {
      case AccountSignInStatus.linked:
        OraclySnackBar.show(context, message: AuthCopy.linkedSuccess);
        Navigator.of(context).pop(true);
      case AccountSignInStatus.signedIn:
        OraclySnackBar.show(context, message: AuthCopy.signedInSuccess);
        Navigator.of(context).pop(true);
      case AccountSignInStatus.cancelled:
        break;
      case AccountSignInStatus.collision:
      case AccountSignInStatus.failed:
        setState(() => _error = outcome.message ?? AuthCopy.failed);
    }
  }

  @override
  Widget build(BuildContext context) {
    final bottom = MediaQuery.of(context).padding.bottom;
    return Container(
      decoration: BoxDecoration(
        color: OraclyChrome.deepNavy,
        borderRadius: const BorderRadius.vertical(top: Radius.circular(24)),
        border: Border(
          top: BorderSide(color: OraclyChrome.gold.withValues(alpha: 0.28)),
        ),
      ),
      padding: EdgeInsets.fromLTRB(24, 16, 24, 24 + bottom),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Center(
            child: Container(
              width: 36,
              height: 4,
              decoration: BoxDecoration(
                color: OraclyChrome.gold.withValues(alpha: 0.30),
                borderRadius: BorderRadius.circular(2),
              ),
            ),
          ),
          SizedBox(height: AppSpacing.s20),
          Text(
            AuthCopy.signInTitle,
            style: AppTextStyles.title.copyWith(color: OraclyChrome.goldLight),
          ),
          SizedBox(height: AppSpacing.s8),
          Text(
            AuthCopy.signInBody,
            style: ReadingTypography.bodyCore(
              color: OraclyChrome.cream.withValues(alpha: 0.80),
            ),
          ),
          if (_error != null) ...[
            SizedBox(height: AppSpacing.s12),
            Text(
              _error!,
              style: ReadingTypography.bodyCore(color: OraclyChrome.goldLight),
            ),
          ],
          SizedBox(height: AppSpacing.s20),
          OraclyButton(
            text: AuthCopy.continueGoogle,
            icon: Icons.account_circle_outlined,
            isLoading: _busyProvider == AuthProviderKind.google,
            isExpanded: true,
            enabled: !_busy,
            size: OraclyButtonSize.large,
            onPressed: () => _connect(AuthProviderKind.google),
          ),
          if (_showApple) ...[
            SizedBox(height: AppSpacing.s12),
            OraclyButton(
              text: AuthCopy.continueApple,
              icon: Icons.apple,
              type: OraclyButtonType.secondary,
              isLoading: _busyProvider == AuthProviderKind.apple,
              isExpanded: true,
              enabled: !_busy,
              size: OraclyButtonSize.large,
              onPressed: () => _connect(AuthProviderKind.apple),
            ),
          ],
        ],
      ),
    );
  }
}
