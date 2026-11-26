import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/navigation/oracly_routes.dart';
import 'package:oracly_new/features/companion/presentation/reference/companion_reference_screen.dart';
import 'package:oracly_new/features/discovery_journal/presentation/screens/discovery_journal_screen.dart';
import 'package:oracly_new/features/explore/presentation/explore_reference_screen.dart';
import 'package:oracly_new/features/home/master/home_master_page.dart';
import 'package:oracly_new/screens/profile/reference/profile_reference_screen.dart';
import 'package:oracly_new/shared/navigation/oracly_navigation.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../test_helpers/provider_scope_harness.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  testWidgets('twenty local passes stay on one home', (tester) async {
    SharedPreferences.setMockInitialValues({});
    final storage = await LocalStorage.open();
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: storage,
        child: MediaQuery(
          data: MediaQueryData(size: Size(390, 844)),
          child: MaterialApp(
            routes: {
              '/': (_) => const OraclyAppShell(),
              OraclyRoutes.chat: (_) => const CompanionReferenceScreen(),
            },
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));

    Future<void> settle() async {
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 40));
      expect(tester.takeException(), isNull);
    }

    final watch = Stopwatch()..start();
    for (var i = 0; i < 20; i++) {
      final home = tester.element(find.byType(HomeMasterPage));
      OraclyNavigation.switchToTab(home, OraclyTab.astrology);
      await settle();
      expect(find.byType(ExploreReferenceScreen), findsWidgets);
      OraclyNavigation.switchToTab(home, OraclyTab.coffee);
      await settle();
      if (find.byType(CompanionReferenceScreen).evaluate().isNotEmpty) {
        Navigator.of(
          tester.element(find.byType(CompanionReferenceScreen)),
        ).pop();
        await settle();
      }
      OraclyNavigation.switchToTab(home, OraclyTab.starMap);
      await settle();
      expect(find.byType(DiscoveryJournalScreen), findsWidgets);
      OraclyNavigation.switchToTab(home, OraclyTab.profile);
      await settle();
      expect(find.byType(ProfileReferenceScreen), findsWidgets);
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.paused);
      await settle();
      tester.binding.handleAppLifecycleStateChanged(AppLifecycleState.resumed);
      await settle();
      OraclyNavigation.switchToTab(home, OraclyTab.home);
      await settle();
      expect(find.byType(HomeMasterPage), findsOneWidget);
    }
    watch.stop();
    expect(watch.elapsed.inMinutes, lessThan(5));
    expect(find.byType(HomeMasterPage), findsOneWidget);
  });
}
