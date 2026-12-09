/// Fail-closed startup decision for a misconfigured production release.
library;

import 'package:flutter/material.dart';

import 'app_environment.dart';
import 'oracly_runtime_config.dart';
import 'play_qa_endpoint.dart';

enum ReleaseStartupDecision { allow, blockMisconfiguredRelease }

abstract final class ReleaseStartupGate {
  ReleaseStartupGate._();

  /// A release-locked production build still uses the mandatory endpoint
  /// contract. A Play QA build is also blocked until both of its endpoints
  /// are present and outside the production host. Development, internal,
  /// and staging keep their current behaviour.
  ///
  /// D-199: a release-locked build must name its environment explicitly —
  /// a missing, blank or unknown `APP_ENV` would otherwise silently resolve
  /// to production. A target contradiction (production over a qa/staging
  /// host, QA over the production host) already fails the endpoint checks
  /// below. Debug / profile builds are unchanged.
  static ReleaseStartupDecision evaluate(OraclyRuntimeConfig config) {
    if (config.releaseLocked && !AppEnvironment.isKnownRaw(config.rawAppEnv)) {
      return ReleaseStartupDecision.blockMisconfiguredRelease;
    }
    if (config.environment.isPlayQa) {
      final proxy = PlayQaEndpoint.accepted(config.aiProxyUrl);
      final billing = PlayQaEndpoint.accepted(config.billingVerifyUrl);
      return proxy != null && billing != null
          ? ReleaseStartupDecision.allow
          : ReleaseStartupDecision.blockMisconfiguredRelease;
    }
    if (!config.releaseLocked || !config.environment.isProduction) {
      return ReleaseStartupDecision.allow;
    }
    return config.isReleaseConfigComplete
        ? ReleaseStartupDecision.allow
        : ReleaseStartupDecision.blockMisconfiguredRelease;
  }

  /// The root to run instead of the product, or null to start normally.
  static Widget? blockedRoot(OraclyRuntimeConfig config) =>
      evaluate(config) == ReleaseStartupDecision.blockMisconfiguredRelease
          ? const ReleaseConfigFailureApp()
          : null;
}

/// Terminal screen for a build shipped without its mandatory endpoints.
/// No providers, no retry (the values are fixed at build time), and never
/// any configuration value.
class ReleaseConfigFailureApp extends StatelessWidget {
  const ReleaseConfigFailureApp({super.key});

  static const message =
      'Bu sürüm doğru yapılandırılmadı. Lütfen uygulamayı güncelleyin.';

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      debugShowCheckedModeBanner: false,
      theme: ThemeData.dark(),
      home: const Scaffold(
        body: SafeArea(
          child: Center(
            child: Padding(
              padding: EdgeInsets.symmetric(horizontal: 32),
              child: Text(message, textAlign: TextAlign.center),
            ),
          ),
        ),
      ),
    );
  }
}
