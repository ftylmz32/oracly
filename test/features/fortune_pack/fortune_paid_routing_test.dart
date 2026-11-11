import 'package:flutter/material.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_gate.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:in_app_purchase_android/in_app_purchase_android.dart';
import 'package:in_app_purchase_android/billing_client_wrappers.dart';
import 'package:oracly_new/features/fortune_pack/account/fortune_account_tag.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_access.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_entry_provider.dart';
import 'package:oracly_new/features/fortune_pack/entry/fortune_pack_live_binding.dart';
import 'package:oracly_new/features/fortune_pack/entry/paid_fortune_create_mode.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_purchase_flow.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';
import 'package:oracly_new/features/reading_operation/models/reading_operation_status.dart';
import 'package:oracly_new/features/reading_operation/services/reading_operation_gateway.dart';
import 'package:oracly_new/features/reading_operation/services/reading_live_flow.dart';
import 'package:oracly_new/features/reading_operation/services/reading_acceleration_client.dart';
import 'fortune_pack_recovery_test.dart' as fixtures;

class Binding extends ClosedFortunePackEntryBinding {
  Binding();
  String uid = 'alice';
  @override
  String get accountId => uid;
}

class ReadyBinding extends Binding {
  @override Future<FortunePackAccess> loadAccess() async => const FortunePackAccess(
    status: 'ready', creditsRequired: true, listed: false, available: 1, reserved: 0, held: 0);
}
class ReadyServer extends fixtures.Server {
  @override
  Future<FortunePackServerReceipt> accountTag() async =>
      FortunePackServerReceipt(
        status: 'ready',
        androidTag: androidObfuscatedAccountId('alice'),
        appleAccountToken: '11111111-1111-1111-1111-111111111111',
      );
}

class CapturingStore extends fixtures.Store {
  GooglePlayPurchaseParam? last;
  bool? auto;
  @override
  Future<bool> buyConsumable({
    required PurchaseParam purchaseParam,
    required bool autoConsume,
  }) async {
    last = purchaseParam as GooglePlayPurchaseParam;
    auto = autoConsume;
    return true;
  }
}

GooglePlayProductDetails product({
  String option = 'buy',
  String token = 'offer-token',
  String price = 'TRY 42.00 fixture',
}) {
  final offer = OneTimePurchaseOfferDetailsWrapper(
    formattedPrice: price,
    priceAmountMicros: 42000000,
    priceCurrencyCode: 'TRY',
    offerToken: token,
    purchaseOptionId: option,
  );
  return GooglePlayProductDetails.fromProductDetails(
    ProductDetailsWrapper(
      description: 'fixture',
      name: 'fixture',
      productId: FortunePackOfferCatalog.singleId,
      productType: ProductType.inapp,
      title: 'fixture',
      oneTimePurchaseOfferDetails: offer,
      oneTimePurchaseOfferDetailsList: [offer],
    ),
  ).single;
}

void main() {
  for (final type in [ReadingType.coffee, ReadingType.palm]) {
    for (final mode in [
      PaidFortuneCreateMode.off,
      PaidFortuneCreateMode.required,
      PaidFortuneCreateMode.unverified,
    ]) {
      test('$type $mode uses only its authorized create endpoint', () async {
        final paths = <String>[];
        Map<String, Object>? body;
        Future<ReadingOperationWire?> send(
          String method,
          String path,
          Map<String, Object>? data,
        ) async {
          paths.add(path);
          body = data;
          return null;
        }

        final flow = ReadingLiveFlow(
          operations: ReadingOperationGateway(send: send),
          acceleration: ReadingAccelerationClient(send: send),
          send: send,
          purchaseMode: (_) => mode,
        );
        await flow.begin(readingType: type, sourceRequestId: 'same-source-001');
        if (mode == PaidFortuneCreateMode.unverified) {
          expect(paths, isEmpty);
        } else {
          expect(paths, [
            mode == PaidFortuneCreateMode.required
                ? '/v1/reading-operations/paid'
                : '/v1/reading-operations',
          ]);
          expect(body!['sourceRequestId'], 'same-source-001');
        }
      });
    }
  }
  test(
    'balance alone stays free; explicit paid choice is account and reading-type bound',
    () {
      final binding = Binding();
      final c = ProviderContainer(
        overrides: [fortunePackEntryBindingProvider.overrideWithValue(binding)],
      );
      addTearDown(c.dispose);
      PaidFortuneCreateMode mode(ReadingType type) =>
          c.read(Provider((ref) => readPaidFortuneCreateMode(ref, type)));
      c
          .read(verifiedFortuneAccessProvider.notifier)
          .state = const FortuneAccessVerification(
        accountId: 'alice',
        access: FortunePackAccess(
          status: 'ready',
          creditsRequired: true,
          listed: false,
          available: 10,
          reserved: 0,
          held: 0,
        ),
      );
      expect(mode(ReadingType.coffee), PaidFortuneCreateMode.off);
      c.read(selectedFortuneReadingProvider.notifier).state = (
        accountId: 'alice',
        readingType: ReadingType.coffee,
      );
      expect(mode(ReadingType.coffee), PaidFortuneCreateMode.required);
      expect(mode(ReadingType.palm), PaidFortuneCreateMode.off);
      binding.uid = 'bob';
      expect(mode(ReadingType.coffee), PaidFortuneCreateMode.unverified);
      c.read(selectedFortuneReadingProvider.notifier).state = null;
      expect(mode(ReadingType.coffee), PaidFortuneCreateMode.off);
    },
  );
  test(
    'only the real base buy price opens an offer; previews, rent and missing token stay closed',
    () {
      expect(
        FortunePackOfferCatalog.preview().every(
          (p) => !p.canPurchase && p.showsPreview,
        ),
        isTrue,
      );
      for (final invalid in [
        product(option: 'rent'),
        product(token: ''),
        product(price: ''),
      ]) {
        expect(
          FortunePackOfferCatalog.fromStore(
            products: [invalid],
          ).first.canPurchase,
          isFalse,
        );
      }
      expect(
        FortunePackOfferCatalog.fromStore(
          products: [product()],
        ).first.storePrice,
        'TRY 42.00 fixture',
      );
      expect(LiveFortunePackEntryBinding.checkoutReady, isFalse);
    },
  );
  test(
    'actual Play param carries buy offer token/account tag and leaves autoConsume off for repurchase',
    () async {
      final store = CapturingStore();
      addTearDown(store.events.close);
      final flow = FortunePackPurchaseFlow(
        enabled: true,
        store: store,
        server: ReadyServer(),
        currentUid: () => 'alice',
        waitForResult: (_, launch) async {
          expect(await launch(), isTrue);
          return const FortunePackPurchaseOutcome('pending');
        },
      );
      for (var i = 0; i < 2; i++) {
        await flow.buy(product: product(), platform: 'android');
        expect(store.auto, isFalse);
        expect(store.last!.offerToken, 'offer-token');
        expect(
          store.last!.applicationUserName,
          androidObfuscatedAccountId('alice'),
        );
      }
    },
  );
  test(
    'a generic preview ProductDetails cannot launch Android checkout',
    () async {
      final store = CapturingStore();
      addTearDown(store.events.close);
      final flow = FortunePackPurchaseFlow(
        enabled: true,
        store: store,
        server: ReadyServer(),
        currentUid: () => 'alice',
      );
      final result = await flow.buy(
        platform: 'android',
        product: ProductDetails(
          id: FortunePackOfferCatalog.singleId,
          title: 'preview',
          description: '',
          price: '19.90',
          rawPrice: 19.90,
          currencyCode: 'TRY',
        ),
      );
      expect(result.status, 'product_unavailable');
      expect(store.last, isNull);
    },
  );
  testWidgets('the existing paid palm gate selects palm and clears that choice on exit', (tester) async {
    final c = ProviderContainer(overrides: [fortunePackEntryBindingProvider.overrideWithValue(ReadyBinding())]);
    addTearDown(c.dispose);
    await tester.pumpWidget(UncontrolledProviderScope(container: c, child: MaterialApp(
      home: FortunePackEntryGate(readingType: ReadingType.palm, child: Consumer(
        builder: (context, ref, child) => Text(ref.watch(selectedFortuneReadingProvider)?.readingType.name ?? 'none'))))));
    await tester.pumpAndSettle(); expect(find.text('palm'), findsOneWidget);
    expect(c.read(selectedFortuneReadingProvider)?.accountId, 'alice');
    await tester.pumpWidget(const SizedBox.shrink()); await tester.pump();
    expect(c.read(selectedFortuneReadingProvider), isNull);
  });

}
