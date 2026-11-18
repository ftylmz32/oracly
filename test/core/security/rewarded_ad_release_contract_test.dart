import 'dart:io';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ads/ads_environment.dart';
import 'package:oracly_new/features/ads/controllers/ads_gate.dart';
import 'package:oracly_new/features/ads/services/ads_sdk_port.dart';
import 'package:oracly_new/features/premium/controllers/premium_status_controller.dart';
import 'package:oracly_new/core/services/premium_service.dart';

class _NeverAdsSdk implements AdsSdkPort {
  int calls = 0;
  @override
  dynamic noSuchMethod(Invocation invocation) {
    calls++;
    throw StateError('Release gate touched SDK: ${invocation.memberName}');
  }
}

class _UnusedPremiumService implements PremiumService {
  @override
  dynamic noSuchMethod(Invocation invocation) => throw StateError(
    'Membership must not run before release configuration gate',
  );
}

/// Rewarded Ads release contract.
///
/// Replaces the older `ad_free_release_contract_test.dart`, which encoded
/// a pre-rewarded-ads product policy ("no rewarded-ad code may exist at
/// all"). That policy is obsolete: rewarded ads are now an intentional
/// ORACLY capability. This test verifies the *safety* contract around
/// them instead of asserting their absence -- see ARCHITECT DECISION 2
/// (canonical reconciliation finalization) for the policy this encodes:
///   - no reachable forced/interstitial/banner ad path in release
///   - explicitly user-initiated only
///   - dormant/no-op without real ad-provider configuration
///   - server-authoritative reward verification (never client-fabricated)
void main() {
  group('Rewarded Ads release contract', () {
    test('release has no reachable forced/interstitial/banner ad integration', () {
      // Scan runtime Dart only. Never concatenate signing properties or build caches.
      const debugBanner =
          'lib/features/ads/presentation/oracly_surface_banner.dart';
      for (final file
          in Directory('lib')
              .listSync(recursive: true)
              .whereType<File>()
              .where((f) => f.path.endsWith('.dart'))) {
        final path = file.path.replaceAll('\\', '/');
        if (path.contains('/features/ads/debug/')) continue;
        final body = file.readAsStringSync().toLowerCase();
        for (final forbidden in [
          'interstitialad',
          'appopenad',
          'admanagerinterstitial',
          'admanagerbanner',
        ]) {
          expect(
            body.contains(forbidden),
            isFalse,
            reason: '$path: $forbidden',
          );
        }
        if (path == debugBanner) {
          final source = file.readAsStringSync();
          final guard = source.indexOf(
            'if (kReleaseMode || defaultTargetPlatform != TargetPlatform.android)',
          );
          final hidden = source.indexOf(
            'return const SizedBox.shrink();',
            guard,
          );
          final gate = source.indexOf('adsGateProvider.select', hidden);
          expect(guard, isNonNegative);
          expect(hidden, greaterThan(guard));
          expect(
            gate,
            greaterThan(hidden),
            reason: 'release exits before a banner can be requested',
          );
        } else {
          expect(body.contains('bannerad'), isFalse, reason: path);
        }
      }
      final launch = File('lib/app/oracly_app.dart').readAsStringSync().toLowerCase();
      expect(launch.contains('appopenad'), isFalse);
      expect(launch.contains('interstitialad'), isFalse);
      for (final file
          in Directory('lib/features/ads/debug').listSync().whereType<File>()) {
        final source = file.readAsStringSync();
        if (!source.contains('google_mobile_ads')) continue;
        expect(source, contains('kReleaseMode'));
      }
      final release = File(
        'android/app/src/release/AndroidManifest.xml',
      ).readAsStringSync();
      for (final entry in [
        'com.google.android.gms.ads.MobileAdsInitProvider',
        'com.google.android.gms.ads.APPLICATION_ID',
      ]) {
        expect(
          RegExp(
            'android:name="' +
                RegExp.escape(entry) +
                '"[\\s\\S]*?tools:node="remove"',
          ).hasMatch(release),
          isTrue,
          reason: 'release must not auto-start the ads SDK',
        );
      }
    });

    test(
      'rewarded-ad provider is dormant/no-op without explicit configuration',
      () async {
        // Installed SDK presence is not permission to use it. Exercise the real gate,
        // even with rollout on and a user tap, for both production mobile platforms.
        for (final platform in [TargetPlatform.android, TargetPlatform.iOS]) {
          final port = _NeverAdsSdk();
          final premium = PremiumStatusController(_UnusedPremiumService());
          final environment = AdsEnvironment.resolve(
            platform: platform,
            web: false,
            releaseMode: true,
          );
          final gate = AdsGate(
            port: port,
            premium: premium,
            rolloutEnabled: () => true,
            environment: environment,
          );
          try {
            expect(environment.usable, isFalse);
            expect(
              await gate.prepare(userInitiated: true),
              AdsGateStatus.notConfigured,
            );
            expect(gate.canRequestAds, isFalse);
            expect(
              port.calls,
              0,
              reason:
                  'no consent, form, SDK initialization or ad permission request',
            );
          } finally {
            gate.dispose();
            premium.dispose();
          }
        }
      },
    );

    test(
      'gem card hides the rewarded-ad entry point when the provider is null or the user is Premium',
      () {
        final cardSource = File(
          'lib/features/gems/presentation/reference/gems_rewarded_ad_card.dart',
        ).readAsStringSync();
        expect(cardSource, contains('isPremium'));
        expect(cardSource, contains('SizedBox.shrink()'));
      },
    );

    test(
      'the on-screen rewarded-ad control requires an explicit user tap, never auto-triggers',
      () {
        final cardSource = File(
          'lib/features/gems/presentation/reference/gems_rewarded_ad_card.dart',
        ).readAsStringSync();
        // A FilledButton onPressed callback is the only way `service.show`
        // or `service.load` can run from this widget -- there is no
        // initState/build-time auto-invocation anywhere in the card.
        expect(cardSource, contains('onPressed:'));
        expect(cardSource, isNot(contains('initState')));
      },
    );

    test(
      'gem reward requires server-side balance confirmation, not a client-reported flag',
      () {
        final serviceSource = File(
          'lib/features/gems/services/rewarded_ad_service.dart',
        ).readAsStringSync();
        // The client never credits itself -- it polls the authoritative
        // balance and only accepts once the server-reported balance has
        // actually increased.
        expect(serviceSource, contains('_balance()'));
        expect(serviceSource, contains('balance > _baselineBalance'));
        expect(serviceSource, contains('_accept(balance)'));
      },
    );

    test(
      'rewarded-ad claim issuance is authenticated and fails closed without a configured secret',
      () {
        final backendClaimSource = File(
          'backend/src/ads/rewarded-identity-claim.ts',
        ).readAsStringSync();
        expect(backendClaimSource, contains('get configured(): boolean'));
        expect(
          backendClaimSource,
          contains("throw new Error('reward_claim_unconfigured')"),
        );
      },
    );

    test(
      'gem credit for a rewarded ad only happens after independent AdMob SSV + claim signature verification',
      () {
        final backendRouteSource = File(
          'backend/src/routes/rewarded-ads.ts',
        ).readAsStringSync();
        expect(backendRouteSource, contains('verifier.verify(parsed)'));
        expect(backendRouteSource, contains('claims.verify(parsed.customData'));
        expect(backendRouteSource, contains('ledger.credit('));
      },
    );
  });
}
