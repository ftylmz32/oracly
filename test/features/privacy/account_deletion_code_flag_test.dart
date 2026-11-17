/// Stage 0 (RB-001 / RB-002): the v13 web deletion code tile is hard-off until
/// the backend issue/redeem endpoints and the web form exist — remote config
/// and debug overrides cannot turn it on. Hiding it must not disturb in-app
/// account deletion, the other privacy actions, layout or accessibility of
/// the Privacy Control Center.
library;

import 'package:flutter/material.dart';
import 'package:flutter/semantics.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/feature_flags/feature_flag_debug_overrides.dart';
import 'package:oracly_new/core/feature_flags/feature_flag_runtime.dart';
import 'package:oracly_new/core/feature_flags/product_feature_flags.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/privacy/copy/privacy_control_copy.dart';
import 'package:oracly_new/features/privacy/presentation/screens/privacy_control_center_screen.dart';
import 'package:oracly_new/features/privacy/presentation/widgets/privacy_account_deletion_tile.dart';
import 'package:oracly_new/features/privacy/presentation/widgets/privacy_control_actions_section.dart';
import 'package:oracly_new/features/privacy/presentation/widgets/privacy_deletion_code_tile.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../test_helpers/provider_scope_harness.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const remoteKey = 'account_deletion_code';

  setUp(() {
    OraclyL10n.bind('tr');
    FeatureFlagDebugOverrides.clear();
    FeatureFlagRuntime.refreshFromRemote(const {});
  });
  tearDown(() {
    FeatureFlagDebugOverrides.clear();
    FeatureFlagRuntime.refreshFromRemote(const {});
  });

  Future<void> pumpSection(WidgetTester tester) async {
    SharedPreferences.setMockInitialValues({});
    final storage = await LocalStorage.open();
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: storage,
        child: const MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(child: PrivacyControlActionsSection()),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
  }

  Future<void> pumpScreen(
    WidgetTester tester, {
    required Size size,
    double textScale = 1.0,
  }) async {
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    SharedPreferences.setMockInitialValues({});
    final storage = await LocalStorage.open();
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: storage,
        child: MaterialApp(
          builder: (context, child) => MediaQuery(
            data: MediaQuery.of(context).copyWith(
              textScaler: TextScaler.linear(textScale),
            ),
            child: child!,
          ),
          home: const PrivacyControlCenterScreen(),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(seconds: 1));
  }

  Future<void> scrollToAccountDeletion(WidgetTester tester) async {
    await tester.scrollUntilVisible(
      find.byType(PrivacyAccountDeletionTile),
      200,
      scrollable: find.byType(Scrollable).first,
    );
    await tester.pump(const Duration(milliseconds: 500));
  }

  test('the gate is a hard-off constant outside the remote flag catalog', () {
    expect(ProductFeatureFlags.accountDeletionCodeEnabled, isFalse);
    expect(ProductFeatureFlags.definitionFor(remoteKey), isNull);
    expect(ProductFeatureFlags.catalog.map((f) => f.key), isNot(contains(remoteKey)));
    expect(ProductFeatureFlags.defaults().containsKey(remoteKey), isFalse);
  });

  test('remote config and debug overrides cannot enable it', () {
    FeatureFlagRuntime.refreshFromRemote(const {remoteKey: true});
    expect(FeatureFlagRuntime.isEnabled(remoteKey), isFalse);
    expect(FeatureFlagRuntime.isEnabled(remoteKey, fallback: false), isFalse);

    FeatureFlagDebugOverrides.set(remoteKey, true);
    expect(FeatureFlagDebugOverrides.read(remoteKey), isNull);
    FeatureFlagRuntime.refreshFromRemote(const {remoteKey: true});
    expect(FeatureFlagRuntime.isEnabled(remoteKey), isFalse);
    expect(ProductFeatureFlags.accountDeletionCodeEnabled, isFalse);
  });

  testWidgets('default build hides only the deletion code tile', (tester) async {
    await pumpSection(tester);

    expect(find.byType(PrivacyDeletionCodeTile), findsNothing);
    expect(find.text(PrivacyControlCopy.deletionCode), findsNothing);

    // In-app account deletion and every other privacy action stay.
    expect(find.byType(PrivacyAccountDeletionTile), findsOneWidget);
    expect(find.text(PrivacyControlCopy.deleteAccount), findsOneWidget);
    expect(find.text(PrivacyControlCopy.clearHistory), findsOneWidget);
    expect(find.text(PrivacyControlCopy.clearFavorites), findsOneWidget);
    expect(find.text(PrivacyControlCopy.resetMemory), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  testWidgets('remote true still keeps the tile hidden; account deletion stays', (tester) async {
    FeatureFlagRuntime.refreshFromRemote(const {remoteKey: true});
    FeatureFlagDebugOverrides.set(remoteKey, true);
    await pumpSection(tester);

    expect(find.byType(PrivacyDeletionCodeTile), findsNothing);
    expect(find.text(PrivacyControlCopy.deletionCode), findsNothing);
    expect(find.byType(PrivacyAccountDeletionTile), findsOneWidget);
    expect(find.text(PrivacyControlCopy.deleteAccount), findsOneWidget);
    expect(tester.takeException(), isNull);
  });

  for (final c in <(String, Size, double)>[
    ('small phone', const Size(320, 568), 1.0),
    ('regular phone', const Size(390, 844), 1.0),
    ('large text 2.0x', const Size(390, 844), 2.0),
  ]) {
    testWidgets('Privacy Control Center lays out cleanly without the tile (${c.$1})', (tester) async {
      await pumpScreen(tester, size: c.$2, textScale: c.$3);
      expect(tester.takeException(), isNull);

      await scrollToAccountDeletion(tester);
      expect(find.byType(PrivacyAccountDeletionTile), findsOneWidget);
      expect(find.byType(PrivacyDeletionCodeTile), findsNothing);
      expect(tester.takeException(), isNull);
    });
  }

  // Scoped to the privacy action tiles this change touches. Two pre-existing,
  // unrelated findings are reported separately and not asserted here: the
  // header back button is 44x44, and the analytics Switch has no label.
  testWidgets('accessibility: action tiles keep labels and 48dp tap targets without the tile', (tester) async {
    final handle = tester.ensureSemantics();
    await pumpSection(tester);
    await tester.pump(const Duration(seconds: 2)); // staggered entrances settle

    for (final label in [
      PrivacyControlCopy.clearHistory,
      PrivacyControlCopy.clearFavorites,
      PrivacyControlCopy.resetMemory,
      PrivacyControlCopy.deleteAccount,
    ]) {
      final text = find.text(label);
      expect(text, findsOneWidget, reason: label);
      final node = tester.getSemantics(text);
      expect(node.label, contains(label), reason: label);
      expect(node.getSemanticsData().hasAction(SemanticsAction.tap), isTrue, reason: label);
      expect(node.rect.height, greaterThanOrEqualTo(48), reason: label);
      expect(node.rect.width, greaterThanOrEqualTo(48), reason: label);
    }
    expect(find.text(PrivacyControlCopy.deletionCode), findsNothing);
    handle.dispose();
  });
}
