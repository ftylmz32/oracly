import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/auth/user_local_data_wipe.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/core/modules/oracly_feature_id.dart';
import 'package:oracly_new/core/navigation/oracly_route_generator.dart';
import 'package:oracly_new/core/navigation/oracly_routes.dart';
import 'package:oracly_new/core/storage/in_memory_secure_storage.dart';
import 'package:oracly_new/features/companion/services/or_context_selection_engine.dart';
import 'package:oracly_new/features/intent_engine/models/intent_plan.dart';
import 'package:oracly_new/features/intent_engine/models/user_intent.dart';
import 'package:oracly_new/features/intent_engine/services/intent_engine.dart';
import 'package:oracly_new/features/intent_engine/services/intent_luna_note.dart';
import 'package:oracly_new/features/intent_engine/services/intent_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  const ownerA = 'intent-owner-a';
  const ownerB = 'intent-owner-b';

  setUp(() => OraclyL10n.bind(AppLocale.tr));

  Future<LocalStorage> storageFor(String owner) async {
    SharedPreferences.setMockInitialValues({
      UserLocalDataIsolation.ownerKey: owner,
    });
    return LocalStorage.open();
  }

  IntentPlan fresh(UserIntent intent) => IntentEngine.recommend(
        intent: intent,
        useHistory: false,
        today: '2026-11-26',
      );

  test('every intention has one stable door and an alternative', () {
    const expected = {
      UserIntent.love: (OraclyFeatureId.soulMate, OraclyFeatureId.tarot),
      UserIntent.peace: (OraclyFeatureId.coffee, OraclyFeatureId.dream),
      UserIntent.future: (OraclyFeatureId.astrology, OraclyFeatureId.starMap),
      UserIntent.direction: (OraclyFeatureId.tarot, OraclyFeatureId.starMap),
      UserIntent.selfDiscovery: (OraclyFeatureId.palm, OraclyFeatureId.starMap),
      UserIntent.beginning: (OraclyFeatureId.tarot, OraclyFeatureId.coffee),
      UserIntent.dreams: (OraclyFeatureId.dream, OraclyFeatureId.tarot),
      UserIntent.open: (OraclyFeatureId.coffee, OraclyFeatureId.palm),
    };
    for (final intent in UserIntent.values) {
      final first = fresh(intent);
      final second = fresh(intent);
      expect(first.primary, expected[intent]!.$1);
      expect(first.alternative, expected[intent]!.$2);
      expect(second.primary, first.primary);
      expect(second.reason, IntentReason.fresh);
    }
  });

  test('history and a prior day change the plan without a model', () {
    final after = IntentEngine.recommend(
      intent: UserIntent.love,
      useHistory: true,
      today: '2026-11-26',
      completed: {OraclyFeatureId.soulMate},
    );
    expect(after.primary, OraclyFeatureId.tarot);
    expect(after.reason, IntentReason.afterCompleted);

    final again = IntentEngine.recommend(
      intent: UserIntent.peace,
      useHistory: true,
      today: '2026-11-26',
      completed: {OraclyFeatureId.coffee, OraclyFeatureId.dream},
    );
    expect(again.reason, IntentReason.revisit);
    expect(again.primary, OraclyFeatureId.coffee);

    final cont = IntentEngine.recommend(
      intent: UserIntent.dreams,
      useHistory: false,
      today: '2026-11-26',
      lastFeature: OraclyFeatureId.dream,
      lastDay: '2026-11-25',
    );
    expect(cont.reason, IntentReason.continuePrior);
    expect(cont.primary, OraclyFeatureId.dream);
  });

  test('seven discovery routes still resolve', () {
    const routes = [
      OraclyRoutes.coffee,
      OraclyRoutes.palm,
      OraclyRoutes.tarot,
      OraclyRoutes.starMap,
      OraclyRoutes.astrology,
      OraclyRoutes.dream,
      OraclyRoutes.soulMate,
    ];
    for (final name in routes) {
      expect(
        OraclyRouteGenerator.onGenerateRoute(RouteSettings(name: name)),
        isNotNull,
        reason: name,
      );
    }
  });

  test('luna note is absent until an intention is chosen', () async {
    final storage = await storageFor(ownerA);
    expect(IntentLunaNote.forStorage(storage), isNull);
    await IntentStore(storage).select(UserIntent.peace);
    expect(IntentLunaNote.forStorage(storage), contains('Huzur'));
    final hint = OrContextSelectionEngine.styleHint(
      currentMessage: 'bugün nasılım',
      recentMessages: const [],
      sharedIntention: IntentLunaNote.forStorage(storage),
    );
    expect(hint, contains('PREFERENCE'));
    expect(hint, contains('Huzur'));
    final plain = OrContextSelectionEngine.styleHint(
      currentMessage: 'bugün nasılım',
      recentMessages: const [],
    );
    expect(plain.contains('Huzur'), isFalse);
  });

  test('store isolates accounts, skip, change, and wipe', () async {
    final storage = await storageFor(ownerA);
    final store = IntentStore(storage);
    await store.select(UserIntent.love);
    await store.select(UserIntent.dreams);
    expect(store.load().pastIntents, [UserIntent.love]);
    await store.skip();
    expect(store.load().status, IntentStatus.skipped);
    expect(store.load().intent, isNull);
    await storage.setString(UserLocalDataIsolation.ownerKey, ownerB);
    expect(IntentStore(storage).load().status, IntentStatus.unset);
    await storage.setString(UserLocalDataIsolation.ownerKey, ownerA);
    expect(IntentStore(storage).load().pastIntents, [UserIntent.love]);
    await UserLocalDataWipe.run(
      storage,
      secureStorage: InMemorySecureStorage(),
    );
    expect(storage.getString(IntentStore.key), isNull);
  });
}
