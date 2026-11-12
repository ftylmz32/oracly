/// Legal / store policy readiness — URLs, disclosures, manage, restore copy.
library;

import 'dart:convert';
import 'dart:io';

import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/copy/premium_copy.dart';
import 'package:oracly_new/core/domain/models/premium_plan.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/core/legal/legal_copy.dart';
import 'package:oracly_new/core/legal/legal_document_kind.dart';
import 'package:oracly_new/core/legal/legal_document_launcher.dart';
import 'package:oracly_new/core/legal/oracly_legal_urls.dart';
import 'package:oracly_new/core/legal/store_subscription_management.dart';
import 'package:oracly_new/core/config/release_endpoint_policy.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_legal_disclosure.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_reference_cta.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() {
    OraclyL10n.bind('en');
    OraclyLegalUrls.testEnv = null;
  });

  tearDown(() => OraclyLegalUrls.testEnv = null);

  test('monthly disclosure is recurring', () {
    final text = LegalCopy.planDisclosure(PremiumPlanKind.monthly);
    expect(text.toLowerCase(), contains('auto-renew'));
    expect(text.toLowerCase(), contains('monthly'));
    expect(
      PremiumPlanKind.monthly.periodLabel.toLowerCase(),
      contains('auto-renew'),
    );
  });

  test('yearly disclosure is recurring', () {
    final text = LegalCopy.planDisclosure(PremiumPlanKind.yearly);
    expect(text.toLowerCase(), contains('auto-renew'));
    expect(text.toLowerCase(), contains('yearly'));
    expect(
      PremiumPlanKind.yearly.periodLabel.toLowerCase(),
      contains('auto-renew'),
    );
  });

  test('lifetime wording is non-recurring', () {
    final text = LegalCopy.planDisclosure(PremiumPlanKind.lifetime);
    expect(text.toLowerCase(), contains('one-time'));
    expect(text.toLowerCase(), isNot(contains('auto-renew')));
    expect(
      PremiumPlanKind.lifetime.periodLabel.toLowerCase(),
      contains('does not renew'),
    );
  });

  test('missing real Privacy/Terms/Data-Deletion URL fails honestly', () async {
    OraclyLegalUrls.testEnv = null;
    expect(OraclyLegalUrls.hasPrivacyPolicy, isFalse);
    expect(OraclyLegalUrls.hasTermsOfUse, isFalse);
    expect(OraclyLegalUrls.hasDataDeletion, isFalse);
    expect(
      await LegalDocumentLauncher.open(LegalDocumentKind.privacyPolicy),
      LegalOpenResult.missingUrl,
    );
    expect(
      await LegalDocumentLauncher.open(LegalDocumentKind.termsOfUse),
      LegalOpenResult.missingUrl,
    );
    expect(
      await LegalDocumentLauncher.open(LegalDocumentKind.dataDeletion),
      LegalOpenResult.missingUrl,
    );
  });

  test('placeholder and http URLs are rejected', () {
    OraclyLegalUrls.testEnv = {
      OraclyLegalUrls.privacyPolicyEnvKey: 'https://example.com/privacy',
      OraclyLegalUrls.termsOfUseEnvKey: 'http://insecure.oracly.app/terms',
      OraclyLegalUrls.dataDeletionEnvKey:
          'https://REPLACE_WITH_PUBLIC_HOST/data-deletion',
    };
    expect(OraclyLegalUrls.privacyPolicyUrl, isNull);
    expect(OraclyLegalUrls.termsOfUseUrl, isNull);
    expect(OraclyLegalUrls.dataDeletionUrl, isNull);
  });

  test('configured HTTPS URLs are accepted', () {
    OraclyLegalUrls.testEnv = {
      OraclyLegalUrls.privacyPolicyEnvKey: 'https://oracly.app/privacy',
      OraclyLegalUrls.termsOfUseEnvKey: 'https://oracly.app/terms',
      OraclyLegalUrls.dataDeletionEnvKey: 'https://oracly.app/data-deletion',
    };
    expect(OraclyLegalUrls.hasPrivacyPolicy, isTrue);
    expect(OraclyLegalUrls.hasTermsOfUse, isTrue);
    expect(OraclyLegalUrls.hasDataDeletion, isTrue);
    expect(OraclyLegalUrls.privacyPolicyUri?.host, 'oracly.app');
    expect(OraclyLegalUrls.dataDeletionUri?.host, 'oracly.app');
  });

  test('production config has canonical HTTPS legal documents', () {
    final config = jsonDecode(
      File('tool/dart_defines.production.json').readAsStringSync(),
    ) as Map<String, dynamic>;
    expect(config.containsKey(OraclyLegalUrls.privacyPolicyEnvKey), isTrue);
    expect(config.containsKey(OraclyLegalUrls.termsOfUseEnvKey), isTrue);
    expect(config.containsKey(OraclyLegalUrls.dataDeletionEnvKey), isTrue);

    final privacy = Uri.parse(
      config[OraclyLegalUrls.privacyPolicyEnvKey] as String,
    );
    final terms = Uri.parse(
      config[OraclyLegalUrls.termsOfUseEnvKey] as String,
    );
    final dataDeletion = Uri.parse(
      config[OraclyLegalUrls.dataDeletionEnvKey] as String,
    );
    expect(
      privacy.toString(),
      'https://github.com/ftylmz32/oracly/blob/main/docs/privacy-policy.md',
    );
    expect(
      terms.toString(),
      'https://github.com/ftylmz32/oracly/blob/main/docs/terms-of-use.md',
    );
    // v13: the deletion link opens the web page that also accepts a
    // deletion code (uninstalled-app path), not the GitHub document.
    expect(
      dataDeletion.toString(),
      'https://oracly-7f613.web.app/data-deletion/',
    );
    for (final uri in [privacy, terms, dataDeletion]) {
      expect(uri.scheme, 'https');
      expect(
        ReleaseEndpointPolicy.sanitize(
          raw: uri.toString(),
          isDevelopment: false,
          releaseLocked: true,
        ),
        isNotNull,
        reason: '$uri must survive release sanitization, not just parse',
      );
    }

    final launcher =
        File('lib/core/legal/legal_document_launcher.dart').readAsStringSync();
    expect(launcher, contains('LaunchMode.externalApplication'));
    expect(launcher, contains('catch (_)'));
    expect(launcher, contains('LegalDocumentKind.dataDeletion'));
  });

  test(
    'a release build using the old placeholder legal URLs would fail this guard',
    () {
      final oldPlaceholderConfig = <String, dynamic>{
        'APP_ENV': 'production',
        OraclyLegalUrls.privacyPolicyEnvKey:
            'https://REPLACE_WITH_PUBLIC_HOST/privacy',
        OraclyLegalUrls.termsOfUseEnvKey:
            'https://REPLACE_WITH_PUBLIC_HOST/terms',
        OraclyLegalUrls.dataDeletionEnvKey:
            'https://REPLACE_WITH_PUBLIC_HOST/data-deletion',
      };
      OraclyLegalUrls.testEnv =
          oldPlaceholderConfig.map((k, v) => MapEntry(k, '$v'));
      expect(OraclyLegalUrls.hasPrivacyPolicy, isFalse);
      expect(OraclyLegalUrls.hasTermsOfUse, isFalse);
      expect(OraclyLegalUrls.hasDataDeletion, isFalse);
    },
  );

  test('Settings/About Data Deletion tile uses the authoritative runtime config', () {
    final aboutSection = File(
      'lib/screens/about/about_legal_section.dart',
    ).readAsStringSync();
    expect(aboutSection, contains('LegalDocumentKind.dataDeletion'));
    expect(aboutSection, contains('OraclyLegalUrls.hasDataDeletion'));
    // Must route through the shared launcher/runtime-config, never a
    // hardcoded literal URL competing with OraclyRuntimeConfig.
    expect(aboutSection, isNot(matches(RegExp(r'https?://'))));
  });

  test('manage-subscription URIs are official store endpoints', () {
    final ios = StoreSubscriptionManagement.uriFor(platform: TargetPlatform.iOS);
    final android =
        StoreSubscriptionManagement.uriFor(platform: TargetPlatform.android);
    expect(ios.host, 'apps.apple.com');
    expect(ios.path, contains('subscriptions'));
    expect(android.host, 'play.google.com');
    expect(android.queryParameters['package'], 'app.oracly');
    expect(
      StoreSubscriptionManagement.isAvailable(platform: TargetPlatform.iOS),
      isTrue,
    );
    expect(
      StoreSubscriptionManagement.isAvailable(platform: TargetPlatform.android),
      isTrue,
    );
  });

  testWidgets('restore purchases remains visible on configured CTA',
      (tester) async {
    var restoreTaps = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PremiumReferenceCta(
            isPremium: false,
            purchaseConfigured: true,
            onActivate: () {},
            onRestore: () => restoreTaps++,
          ),
        ),
      ),
    );
    expect(find.text(PremiumCopy.ctaRestore), findsOneWidget);
    await tester.tap(find.text(PremiumCopy.ctaRestore));
    expect(restoreTaps, 1);
  });

  testWidgets('legal disclosure shows plan + manage + privacy/terms',
      (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: PremiumLegalDisclosure(
            selectedPlan: PremiumPlanKind.monthly,
          ),
        ),
      ),
    );
    expect(
      find.text(LegalCopy.planDisclosure(PremiumPlanKind.monthly)),
      findsOneWidget,
    );
    expect(find.text(LegalCopy.manageSubscription), findsOneWidget);
    expect(find.text(LegalCopy.privacyPolicy), findsOneWidget);
    expect(find.text(LegalCopy.termsOfUse), findsOneWidget);
    expect(find.text(LegalCopy.cancelNote), findsOneWidget);
    expect(find.text(LegalCopy.restoreNote), findsOneWidget);
  });

  testWidgets('lifetime disclosure hides cancel auto-renew note', (tester) async {
    await tester.pumpWidget(
      const MaterialApp(
        home: Scaffold(
          body: PremiumLegalDisclosure(
            selectedPlan: PremiumPlanKind.lifetime,
          ),
        ),
      ),
    );
    expect(find.text(LegalCopy.cancelNote), findsNothing);
    expect(
      find.text(LegalCopy.planDisclosure(PremiumPlanKind.lifetime)),
      findsOneWidget,
    );
  });
}
