/// Optional anonymous-to-registered account linking and provider sign-in.
/// Implemented by [FirebaseAuthService] — no second auth architecture.
library;

import 'models/auth_session.dart';

enum AccountSignInStatus {
  linked,
  signedIn,
  cancelled,
  collision,
  failed,
}

class AccountSignInOutcome {
  const AccountSignInOutcome._({
    required this.status,
    this.session,
    this.message,
  });

  const AccountSignInOutcome.linked(AuthSession session)
      : this._(status: AccountSignInStatus.linked, session: session);

  const AccountSignInOutcome.signedIn(AuthSession session)
      : this._(status: AccountSignInStatus.signedIn, session: session);

  const AccountSignInOutcome.cancelled()
      : this._(status: AccountSignInStatus.cancelled);

  const AccountSignInOutcome.collision()
      : this._(status: AccountSignInStatus.collision);

  const AccountSignInOutcome.failed(String message)
      : this._(status: AccountSignInStatus.failed, message: message);

  final AccountSignInStatus status;
  final AuthSession? session;
  final String? message;

  bool get succeeded =>
      status == AccountSignInStatus.linked ||
      status == AccountSignInStatus.signedIn;
}

abstract class AccountLinkingAuthService {
  /// Links the active anonymous identity to [provider] preserving its UID and
  /// data, or signs in directly when no anonymous user is active. Returns
  /// [AccountSignInStatus.collision] if the provider account already exists.
  Future<AccountSignInOutcome> linkOrSignInWithProvider(
    AuthProviderKind provider,
  );

  /// Explicitly switches into an existing registered [provider] account after
  /// user confirmation on collision. Local data isolation runs automatically.
  Future<AccountSignInOutcome> signInWithExistingProvider(
    AuthProviderKind provider,
  );
}
