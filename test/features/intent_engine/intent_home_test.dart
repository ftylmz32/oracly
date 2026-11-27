import 'dart:io';
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/auth/user_local_data_isolation.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/core/modules/oracly_feature_id.dart';
import 'package:oracly_new/core/theme/app_theme.dart';
import 'package:oracly_new/features/home/copy/home_discovery_copy.dart';
import 'package:oracly_new/features/home/master/home_master_page.dart';
import 'package:oracly_new/features/intent_engine/copy/intent_copy.dart';
import 'package:oracly_new/features/intent_engine/models/user_intent.dart';
import 'package:oracly_new/features/intent_engine/services/intent_store.dart';
import 'package:oracly_new/features/intent_engine/widgets/intent_home_section.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../test_helpers/provider_scope_harness.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  setUp(() => OraclyL10n.bind(AppLocale.tr));

  Future<LocalStorage> storageFor() async {
    SharedPreferences.setMockInitialValues({
      UserLocalDataIsolation.ownerKey: 'intent-owner-a',
    });
    return LocalStorage.open();
  }

  test('english copy is not the turkish label', () {
    OraclyL10n.bind(AppLocale.en);
    expect(IntentCopy.label(UserIntent.love), 'Love and relationships');
    expect(IntentCopy.title, contains('spirit'));
    OraclyL10n.bind(AppLocale.tr);
    expect(IntentCopy.label(UserIntent.love), 'Aşk ve ilişkiler');
  });

  testWidgets('home offers every intention and can skip', (tester) async {
    await tester.binding.setSurfaceSize(const Size(414, 896));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: await storageFor(),
        child: const MaterialApp(home: HomeMasterPage()),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 200));
    expect(tester.takeException(), isNull);
    expect(find.text(IntentCopy.title), findsOneWidget);
    expect(find.text(IntentCopy.choose), findsOneWidget);
    await tester.tap(find.text(IntentCopy.choose));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text('Aşk ve ilişkiler'), findsOneWidget);
    expect(find.text('Belirli bir niyetim yok'), findsOneWidget);
    await tester.tapAt(const Offset(10, 10));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(
      find.text(HomeDiscoveryCopy.title(OraclyFeatureId.dream)),
      findsOneWidget,
    );
    await tester.tap(
      find.descendant(
        of: find.byKey(const ValueKey('intent-picker')),
        matching: find.text(IntentCopy.skip),
      ),
    );
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.text(IntentCopy.skipped), findsOneWidget);
    expect(find.text('Kahve Falı ile başla'), findsNothing);
  });

  testWidgets('choosing peace recommends coffee and can be cleared', (
    tester,
  ) async {
    final storage = await storageFor();
    await tester.binding.setSurfaceSize(const Size(390, 844));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: storage,
        child: const MaterialApp(
          home: Scaffold(
            body: SingleChildScrollView(child: IntentHomeSection()),
          ),
        ),
      ),
    );
    await tester.pump();
    await tester.tap(find.text(IntentCopy.choose));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.tap(find.text('Huzur ve içsel denge'));
    await tester.pump();
    await tester.tap(find.text(IntentCopy.begin));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 50));
    expect(find.textContaining('Kahve Falı'), findsWidgets);
    expect(find.text(IntentCopy.luna), findsOneWidget);
    expect(find.textContaining('sessiz bir eşik'), findsOneWidget);
    await tester.tap(find.text(IntentCopy.clear));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    expect(find.text(IntentCopy.subtitle), findsOneWidget);
    expect(IntentStore(storage).load().status, IntentStatus.unset);
  });

  testWidgets('section captures picker and recommendation', (tester) async {
    await tester.binding.setSurfaceSize(const Size(390, 900));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      buildProviderScopeHarness(
        storage: await storageFor(),
        child: MaterialApp(
          theme: AppTheme.dark,
          darkTheme: AppTheme.dark,
          themeMode: ThemeMode.dark,
          home: const Scaffold(
            backgroundColor: Color(0xFF07060C),
            body: SingleChildScrollView(child: IntentHomeSection()),
          ),
        ),
      ),
    );
    await tester.pump();
    await _shot(tester, '01_intent_picker');
    await tester.tap(find.text(IntentCopy.choose));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 400));
    await tester.tap(find.text('Rüyalarını anlamlandırma'));
    await tester.pump();
    await tester.tap(find.text(IntentCopy.begin));
    await tester.pump();
    await tester.pump(const Duration(milliseconds: 40));
    await _shot(tester, '02_luna_recommendation');
    expect(find.text(IntentCopy.luna), findsOneWidget);
  });
}

Future<void> _shot(WidgetTester tester, String name) async {
  await tester.runAsync(() async {
    final boundary = tester.renderObject<RenderRepaintBoundary>(
      find.byType(RepaintBoundary).first,
    );
    final image = await boundary.toImage(pixelRatio: 2);
    final bytes = await image.toByteData(format: ui.ImageByteFormat.png);
    final file = File('artifacts/intent-engine-v1/$name.png');
    await file.parent.create(recursive: true);
    await file.writeAsBytes(bytes!.buffer.asUint8List());
  });
}
