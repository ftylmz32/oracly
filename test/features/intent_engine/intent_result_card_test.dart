import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/l10n/app_locale.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/intent_engine/copy/intent_copy.dart';
import 'package:oracly_new/features/intent_engine/models/user_intent.dart';
import 'package:oracly_new/features/intent_engine/providers/intent_providers.dart';
import 'package:oracly_new/features/intent_engine/widgets/intent_recommendation_view.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../test_helpers/provider_scope_harness.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  for (final code in AppLocale.productionCodes) {
    testWidgets('$code result card wraps every intention', (tester) async {
      SharedPreferences.setMockInitialValues({});
      OraclyL10n.bind(code);
      for (final width in const [320.0, 375.0, 390.0, 414.0, 430.0]) {
      await tester.binding.setSurfaceSize(Size(width, 900));
      addTearDown(() => tester.binding.setSurfaceSize(null));
      final storage = await LocalStorage.open();
      for (final intent in UserIntent.values) {
        await tester.pumpWidget(
          buildProviderScopeHarness(
            storage: storage,
            child: MaterialApp(
              home: Scaffold(
                body: SingleChildScrollView(child: _Chosen(intent: intent)),
              ),
            ),
          ),
        );
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 30));
        await tester.tap(find.text('apply'));
        await tester.pump();
        await tester.pump(const Duration(milliseconds: 30));
        expect(tester.takeException(), isNull);
        expect(find.text(IntentCopy.label(intent)), findsOneWidget);
        expect(find.text(IntentCopy.today), findsOneWidget);
        expect(find.text(IntentCopy.luna), findsOneWidget);
        expect(find.text(IntentCopy.clear), findsOneWidget);
      }
      }
    });
  }
}

class _Chosen extends ConsumerWidget {
  const _Chosen({required this.intent});

  final UserIntent intent;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    return Column(
      children: [
        TextButton(
          onPressed: () =>
              ref.read(intentControllerProvider.notifier).select(intent),
          child: const Text('apply'),
        ),
        IntentRecommendationView(onChange: () {}),
      ],
    );
  }
}
