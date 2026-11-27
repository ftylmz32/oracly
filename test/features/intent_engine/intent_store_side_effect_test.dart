import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/modules/oracly_feature_id.dart';
import 'package:oracly_new/features/intent_engine/models/user_intent.dart';
import 'package:oracly_new/features/intent_engine/services/intent_store.dart';
import 'package:shared_preferences/shared_preferences.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('select, start, and clear touch only intent memory', () async {
    SharedPreferences.setMockInitialValues({
      UserLocalDataIsolation.ownerKey: 'intent-side-effect',
    });
    final storage = await LocalStorage.open();
    final before = storage.keys;
    final store = IntentStore(storage);

    await store.select(UserIntent.love);
    expect(storage.keys.difference(before), {IntentStore.key});

    await store.markStarted(
      OraclyFeatureId.coffee,
      '2026-11-27',
      const [],
    );
    expect(storage.keys.difference(before), {IntentStore.key});

    await store.clear();
    expect(storage.keys.difference(before), isEmpty);
    expect(storage.getString(IntentStore.key), isNull);
  });
}
