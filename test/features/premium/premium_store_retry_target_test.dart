import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/premium/presentation/reference/premium_reference_store_retry.dart';

void main() {
  testWidgets('store retry keeps a full touch height', (tester) async {
    var taps = 0;
    await tester.pumpWidget(
      MaterialApp(
        home: Scaffold(
          body: PremiumReferenceStoreRetry(onRetry: () => taps += 1),
        ),
      ),
    );
    final box = tester.getSize(find.byType(PremiumReferenceStoreRetry));
    expect(box.height, greaterThanOrEqualTo(48));
    await tester.tap(find.byType(PremiumReferenceStoreRetry));
    expect(taps, 1);
  });
}
