/// D-200 — may this build START an in-app account deletion at all?
///
/// The destructive request (`POST /v1/account/deletion`) goes to the origin
/// of the build's AI proxy (readingOperationBackendOrigin). Internal and
/// staging builds point at the production backend, and no non-production
/// build may delete a production account (the client would also leave the
/// production Auth user behind, see [ClientAuthDeletionPolicy]).
///
/// Decided BEFORE any destructive step, from the registered contract only
/// (AppEnvironment, OraclyRuntimeConfig, PlayQaEndpoint,
/// ReleaseEndpointPolicy):
///  * verified production build ([ClientAuthDeletionPolicy.evaluate]) →
///    [AccountDeletionScope.production] (server + identity deletion);
///  * QA build whose proxy is an accepted Play QA origin (never the
///    production host) → [AccountDeletionScope.isolatedNonProduction]
///    (server deletion on the QA backend, no identity deletion);
///  * debug development build on an allowlisted local backend
///    ([DevBackendAllowlist]) → isolated too;
///  * everything else — internal, staging, unknown, contradictory, a
///    production label outside a verified release → [refused].
library;

import 'package:flutter/foundation.dart';

import '../config/oracly_runtime_config.dart';
import '../config/oracly_runtime_keys.dart';
import '../config/play_qa_endpoint.dart';
import 'client_auth_deletion_policy.dart';
import 'dev_backend_allowlist.dart';

enum AccountDeletionScope { production, isolatedNonProduction, refused }

abstract final class AccountDeletionServerScope {
  AccountDeletionServerScope._();

  /// Live decision. Under test, [ClientAuthDeletionPolicy.debugOverride]
  /// maps true → production and false → an isolated QA build; a release
  /// build ignores it.
  static AccountDeletionScope get current {
    final seam = ClientAuthDeletionPolicy.testSeamDecision;
    if (seam != null) {
      return seam
          ? AccountDeletionScope.production
          : AccountDeletionScope.isolatedNonProduction;
    }
    return evaluate(
      rawAppEnv: OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.appEnv),
      releaseLocked: kReleaseMode,
    );
  }

  static bool get allowsServerDelete => current != AccountDeletionScope.refused;

  /// Pure decision over the registered contract inputs.
  static AccountDeletionScope evaluate({
    required String? rawAppEnv,
    required bool releaseLocked,
    OraclyRuntimeConfig? config,
  }) {
    final resolved =
        config ?? OraclyRuntimeConfig.resolve(releaseLocked: releaseLocked);
    if (ClientAuthDeletionPolicy.evaluate(
      rawAppEnv: rawAppEnv,
      releaseLocked: releaseLocked,
      config: resolved,
    )) {
      return AccountDeletionScope.production;
    }
    final proxy = resolved.aiProxyUrl;
    final env = resolved.environment;
    if (env.isPlayQa && PlayQaEndpoint.accepted(proxy) != null) {
      return AccountDeletionScope.isolatedNonProduction;
    }
    if (env.isDevelopment &&
        !releaseLocked &&
        !resolved.releaseLocked &&
        DevBackendAllowlist.allows(proxy)) {
      return AccountDeletionScope.isolatedNonProduction;
    }
    return AccountDeletionScope.refused;
  }
}
