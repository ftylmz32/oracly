/// D-199 — may this build delete its own Firebase Auth user?
///
/// The in-app server deletion route (`POST /v1/account/deletion`) removes
/// owner data only; it never deletes the Firebase Auth user. In production
/// the client therefore still deletes its own identity after the server
/// accepted. Every other build shares the Auth project with production
/// (Play QA, internal, staging, development), so a client-side
/// `user.delete()` there would remove a real shared Auth user.
///
/// Fail closed: identity deletion is allowed ONLY when every part of the
/// registered environment contract agrees on production —
///  * release-locked build (`kReleaseMode`; dotenv is never loaded there),
///  * `APP_ENV` explicitly `production` / `prod` (a missing value does not
///    count, even though release startup defaults it to production),
///  * [OraclyRuntimeConfig.resolve] resolves production and its mandatory
///    release endpoints are complete ([ReleaseEndpointPolicy] rejects any
///    qa / staging host, so a production label over QA endpoints is a
///    contradiction and is refused).
/// QA, unknown and contradictory environments → no identity deletion.
library;

import 'package:flutter/foundation.dart';

import '../config/oracly_runtime_config.dart';
import '../config/oracly_runtime_keys.dart';

abstract final class ClientAuthDeletionPolicy {
  ClientAuthDeletionPolicy._();

  /// Test seam: replaces the whole decision. App code never sets it, and a
  /// release build ignores it.
  @visibleForTesting
  static bool Function()? debugOverride;

  /// The test seam's decision; always null in a release build.
  static bool? get testSeamDecision =>
      kReleaseMode ? null : debugOverride?.call();

  /// Live decision for this process.
  static bool get allowsIdentityDelete {
    final seam = testSeamDecision;
    if (seam != null) return seam;
    return evaluate(
      rawAppEnv: OraclyRuntimeConfig.readRaw(OraclyRuntimeKeys.appEnv),
      releaseLocked: kReleaseMode,
    );
  }

  /// Pure decision over the registered contract inputs.
  static bool evaluate({
    required String? rawAppEnv,
    required bool releaseLocked,
    OraclyRuntimeConfig? config,
  }) {
    if (!releaseLocked) return false;
    final raw = rawAppEnv?.trim().toLowerCase();
    if (raw != 'production' && raw != 'prod') return false;
    final resolved =
        config ?? OraclyRuntimeConfig.resolve(releaseLocked: releaseLocked);
    if (!resolved.releaseLocked) return false;
    if (!resolved.environment.isProduction) return false;
    return resolved.isReleaseConfigComplete;
  }
}
