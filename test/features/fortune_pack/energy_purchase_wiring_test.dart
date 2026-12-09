import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:in_app_purchase/in_app_purchase.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_balance.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_copy.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_credit_link.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_pack_offer.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_pack_server.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_providers.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_ritual_entry.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_ritual_screen.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_gold_button.dart';
import 'package:oracly_new/features/fortune_pack/offer/fortune_pack_offer_screen.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_recovery.dart';
import 'package:oracly_new/features/fortune_pack/purchase/fortune_pack_store_port.dart';
import 'package:oracly_new/features/reading_commerce/presentation/reading_credit_link.dart';

import 'fortune_pack_recovery_test.dart' show Disk, Store, flush;

http.Response _ok(Map<String, Object?> data) => http.Response(jsonEncode({'success': true, 'data': data}), 200);

HttpEnergyPackServer _server(Future<http.Response> Function(http.Request) handler) => HttpEnergyPackServer(
      accessToken: () async => 'id-token',
      appCheckToken: () async => 'app-check',
      client: MockClient(handler),
    );

PurchaseDetails _iosPurchase(String product) => PurchaseDetails(
      productID: product,
      purchaseID: 'tx-1',
      transactionDate: null,
      verificationData: PurchaseVerificationData(localVerificationData: '', serverVerificationData: 'jws', source: 'app_store'),
      status: PurchaseStatus.purchased,
    )..pendingCompletePurchase = true;

void main() {
  setUp(() async {
    OraclyL10n.bind('tr');
    await AppConfig.initialize(EnvironmentConfig.fromEnv({'APP_ENV': 'production'}));
  });
  tearDown(AppConfig.reset);

  test('verify: platform body, delivered is the only credit, pending consume recovers', () async {
    final bodies = <Map<String, dynamic>>[];
    final paths = <String>[];
    var deliver = _ok({'status': 'delivered', 'amount': 20, 'created': true, 'storeFinish': 'pending'});
    var recover = _ok({'status': 'recovered', 'storeFinish': 'done'});
    final server = _server((r) async {
      paths.add(r.url.path);
      bodies.add(r.method == 'POST' ? jsonDecode(r.body) as Map<String, dynamic> : {});
      expect(r.headers['X-Firebase-AppCheck'], 'app-check');
      if (r.url.path.endsWith('/purchases/recover')) return recover;
      return deliver;
    });
    final android = await server.verify(platform: 'android', productId: 'app.oracly.energy.small', purchaseToken: 't');
    expect((android.status, android.units, android.storeFinish), ('granted', 20, 'finished'));
    expect(bodies.first, {'platform': 'android', 'productId': 'app.oracly.energy.small', 'purchaseToken': 't'});
    expect(bodies[1], {'platform': 'android', 'productId': 'app.oracly.energy.small', 'purchaseToken': 't'});
    expect(paths.where((p) => p.endsWith('/purchases/recover')), hasLength(1));
    recover = _ok({'status': 'recovered', 'storeFinish': 'pending'});
    final stillPending = await server.verify(platform: 'android', productId: 'app.oracly.energy.small', purchaseToken: 't');
    expect(stillPending.storeFinish, 'pending');
    deliver = _ok({
      'status': 'delivered',
      'amount': 60,
      'created': false,
      'storeFinish': 'not_required',
      'finishTransaction': true,
    });
    final ios = await server.verify(platform: 'ios', productId: 'app.oracly.energy.medium', purchaseToken: 'jws');
    expect((ios.status, ios.credited, ios.storeFinish, ios.mayFinishIos), ('replayed', true, 'finished', true));
    expect(bodies.last, {'platform': 'ios', 'productId': 'app.oracly.energy.medium', 'signedTransaction': 'jws'});
    final calls = bodies.length;
    await server.verify(platform: 'ios', productId: 'x', purchaseToken: 'jws', clientFinished: true);
    expect(bodies.length, calls);
  });

  test('pending, rejected and transient answers never credit; transient is not a rejection', () async {
    Future<FortunePackServerReceipt> receipt(http.Response r) =>
        _server((_) async => r).verify(platform: 'ios', productId: 'p', purchaseToken: 'j');
    final pending = await receipt(_ok({'status': 'pending', 'reason': 'product_pending', 'finishTransaction': false}));
    expect((pending.status, pending.mayFinishIos), ('pending', false));
    final rejected = await receipt(_ok({'status': 'rejected', 'reason': 'signature_unverified', 'finishTransaction': false}));
    expect((rejected.status, rejected.mayFinishIos), ('rejected', false));
    for (final code in [503, 500, 429, 401]) {
      expect((await receipt(http.Response('{"success":false}', code))).status, 'error');
    }
    expect(await (_server((_) async => throw http.ClientException('lost')))
        .verify(platform: 'ios', productId: 'p', purchaseToken: 'j').then((r) => r.status), 'error');
  });

  test('purchase binding carries both store account tags', () async {
    final tag = await _server((r) async {
      expect(r.url.path, endsWith('/energy/purchase-binding'));
      return _ok({'androidAccountTag': 'a' * 64, 'appleAppAccountToken': '00000000-0000-4000-8000-000000000000'});
    }).accountTag();
    expect(tag.androidTag, 'a' * 64);
    expect(tag.appleAccountToken, '00000000-0000-4000-8000-000000000000');
  });

  test('iOS recovery: transient keeps the transaction open; delivered finishes it once', () async {
    final store = Store();
    final disk = Disk();
    var reply = http.Response('', 503);
    var changes = 0;
    final recovery = FortunePackRecovery(
      store: store,
      server: _server((_) async => reply),
      storage: disk,
      currentUid: () => 'alice',
      platform: 'ios',
      onChanged: () => changes++,
      productIds: EnergyRules.packs.keys.toSet(),
      storageKey: 'energy_pack_unfinished_v1',
    )..start();
    store.events.add([_iosPurchase('app.oracly.energy.small'), _iosPurchase('app.oracly.fortune.single')]);
    await flush();
    expect(store.finished, 0);
    expect(disk.data.keys.single, 'energy_pack_unfinished_v1.alice');
    expect(disk.data.values.single, contains('app.oracly.energy.small'));
    expect(disk.data.values.single, isNot(contains('fortune')));
    reply = _ok({'status': 'rejected', 'reason': 'signature_unverified', 'finishTransaction': false});
    store.events.add([_iosPurchase('app.oracly.energy.small')]);
    await flush();
    expect(store.finished, 0);
    expect(disk.data.values.single, '[]');
    reply = _ok({
      'status': 'delivered',
      'amount': 20,
      'created': true,
      'storeFinish': 'not_required',
      'finishTransaction': true,
    });
    store.events.add([_iosPurchase('app.oracly.energy.small')]);
    await flush();
    expect(store.finished, 1);
    expect(changes, 1);
    expect(disk.data.values.single, '[]');
    recovery.dispose();
    await store.events.close();
  });

  testWidgets('a live host opens the energy buy buttons; the default view stays closed', (tester) async {
    final bought = <String>[];
    final listing = await EnergyPackOffer.loadStore((ids) async => ProductDetailsResponse(productDetails: [
          for (final id in ids) ProductDetails(id: id, title: id, description: '', price: '₺9', rawPrice: 9, currencyCode: 'TRY'),
        ], notFoundIDs: []));
    await tester.binding.setSurfaceSize(const Size(411, 1500));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(MaterialApp(home: FortunePackOfferScreen(
      flagEnabled: true,
      variant: EnergyPackOffer.variant(listing: listing, buyOpen: true),
      onPurchase: (o) => bought.add(o.productId),
    )));
    await tester.tap(find.widgetWithText(FortunePackGoldButton, 'Satın al').first);
    expect(bought, ['app.oracly.energy.small']);
    expect(EnergyPackOffer.variant(listing: listing).offers.every((o) => !o.buyOpen), isTrue);
  });

  Widget scope(Widget child, {required bool signedIn, EnergyBalance balance = const EnergyBalance.verified(10)}) =>
      ProviderScope(overrides: [
        energyBalanceProvider.overrideWith((ref) async => balance),
        energySignedInProvider.overrideWithValue(() => signedIn),
      ], child: MaterialApp(home: child));

  testWidgets('a guest sees the server balance and both options open the sign-in flow', (tester) async {
    await tester.binding.setSurfaceSize(const Size(411, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(scope(const EnergyRitualEntry(), signedIn: false));
    await tester.pumpAndSettle();
    final screen = tester.widget<EnergyRitualScreen>(find.byType(EnergyRitualScreen));
    expect(screen.balance.verified, 10);
    expect(screen.onWatchAd, isNotNull);
    expect(screen.onOpenPacks, isNotNull);
    expect(screen.notice, EnergyCopy.accountRequired);
    expect(find.text(EnergyCopy.accountRequired), findsOneWidget);
  });

  testWidgets('a credit refusal opens the energy screen once with a live balance', (tester) async {
    await tester.binding.setSurfaceSize(const Size(411, 1600));
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(scope(const Scaffold(body: CoffeeEnergyCreditLink()), signedIn: true));
    await tester.pumpAndSettle();
    expect(find.byType(EnergyRitualScreen), findsOneWidget);
    tester.state<NavigatorState>(find.byType(Navigator)).pop();
    await tester.pumpAndSettle();
    await tester.pump();
    expect(find.byType(EnergyRitualScreen), findsNothing);
    await tester.tap(find.text(EnergyCopy.open));
    await tester.pumpAndSettle();
    expect(find.byType(EnergyRitualScreen), findsOneWidget);
  });

  testWidgets('without a server balance the existing credit link stays', (tester) async {
    await tester.pumpWidget(scope(const Scaffold(body: CoffeeEnergyCreditLink()),
        signedIn: true, balance: const EnergyBalance.unavailable()));
    await tester.pumpAndSettle();
    expect(find.byType(ReadingCreditLink), findsOneWidget);
    expect(find.byType(EnergyRitualScreen), findsNothing);
  });
}
