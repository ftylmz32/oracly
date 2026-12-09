/// Remote account deletion for [FirebaseAuthService] — no local wipe.
library;

import '../../network/api_result.dart';
import '../../network/network_exception.dart';
import '../auth_copy.dart';
import '../client_auth_deletion_policy.dart';
import '../session_manager.dart';
import '../token_manager.dart';
import 'firebase_auth_errors.dart';
import 'firebase_auth_gateway.dart';

abstract final class FirebaseAccountDeletion {
  FirebaseAccountDeletion._();

  /// Runs only after the server accepted the owner-data deletion (see
  /// AccountDeletionService). D-199: outside a verified production build
  /// ([ClientAuthDeletionPolicy]) the shared Auth user is never deleted —
  /// this device signs out of it instead and the session/tokens are cleared
  /// exactly as after a deletion, so the finalization UX stays the same.
  static Future<ApiResult<bool>> run({
    required FirebaseAuthGateway gateway,
    SessionManager? sessions,
    TokenManager? tokens,
    bool Function()? identityDeleteAllowed,
  }) async {
    if (gateway.currentUser == null) {
      return ApiFailure(NetworkException.unauthorized(AuthCopy.noCurrentUser));
    }
    try {
      final allowed =
          (identityDeleteAllowed ??
          () => ClientAuthDeletionPolicy.allowsIdentityDelete)();
      if (allowed) {
        await gateway.deleteCurrentUser();
      } else {
        await gateway.signOut();
      }
      await sessions?.clearSession();
      await tokens?.clearTokens();
      return const ApiSuccess(true);
    } on AuthGatewayException catch (e) {
      return ApiFailure(FirebaseAuthErrors.mapDelete(e));
    } catch (_) {
      return ApiFailure(NetworkException.unauthorized(AuthCopy.deleteFailed));
    }
  }
}
