/// Durable, account-scoped proofs. Only the backend can grant balance.
library;

import 'dart:async';
import 'dart:convert';
import 'package:in_app_purchase/in_app_purchase.dart';
import '../../../core/storage/secure_storage.dart';
import '../offer/fortune_pack_offer.dart';
import 'fortune_pack_purchase_flow.dart';
import 'fortune_pack_store_port.dart';

class FortunePackRecovery {
  FortunePackRecovery({
    required this.store,
    required this.server,
    required this.storage,
    required this.currentUid,
    required this.platform,
    required this.onChanged,
    this.restore,
    this.productIds = ids,
    this.storageKey = 'fortune_pack_unfinished_v1',
  });
  final Future<void> Function()? restore;

  /// Only these products are settled here; every other purchase is left
  /// untouched for its own owner.
  final Set<String> productIds;
  final String storageKey;
  String? _restoredUid;
  final FortunePackStorePort store;
  final FortunePackServer server;
  final SecureStorage storage;
  final String? Function() currentUid;
  final String platform;
  final void Function() onChanged;
  StreamSubscription<List<PurchaseDetails>>? _sub;
  Timer? _timer;
  Future<void> _queue = Future.value();
  Completer<FortunePackPurchaseOutcome>? _wait;
  String? _expected;
  bool _disposed = false;
  static const ids = {
    FortunePackOfferCatalog.singleId,
    FortunePackOfferCatalog.threeId,
    FortunePackOfferCatalog.tenId,
  };

  void start() {
    _sub ??= store.purchaseStream.listen(
      (batch) {
        final uid = currentUid()?.trim() ?? '';
        for (final p in batch.where((p) => productIds.contains(p.productID))) {
          _enqueue(() => _accept(p, uid));
        }
      },
      onError: (Object _) =>
          _complete(const FortunePackPurchaseOutcome('recoverable')),
    );
    retry();
    _timer ??= Timer.periodic(const Duration(seconds: 30), (_) => retry());
  }

  void _enqueue(Future<void> Function() work) {
    _queue = _queue
        .then<void>((_) async {
          if (!_disposed) await work();
        })
        .catchError(
          (Object _) =>
              _complete(const FortunePackPurchaseOutcome('recoverable')),
        );
  }

  Future<FortunePackPurchaseOutcome> buy(
    ProductDetails p,
    Future<bool> Function() launch,
  ) async {
    if (_wait != null) return const FortunePackPurchaseOutcome('pending');
    final wait = Completer<FortunePackPurchaseOutcome>();
    _wait = wait;
    _expected = p.id;
    try {
      if (!await launch()) return const FortunePackPurchaseOutcome('failed');
      return await wait.future.timeout(
        const Duration(minutes: 2),
        onTimeout: () => const FortunePackPurchaseOutcome('pending'),
      );
    } catch (_) {
      return const FortunePackPurchaseOutcome('recoverable');
    } finally {
      _wait = null;
      _expected = null;
    }
  }

  String _key(String uid) => '$storageKey.$uid';
  Future<List<dynamic>> _load(String uid) async {
    final raw = await storage.read(_key(uid));
    return raw == null ? [] : jsonDecode(raw) as List<dynamic>;
  }

  void retry() => _enqueue(() async {
    final uid = currentUid()?.trim() ?? '';
    if (uid.isEmpty) return;
    if (_restoredUid != uid && restore != null) {
      await restore!();
      _restoredUid = uid;
    }
    for (final row in await _load(uid)) {
      if (currentUid()?.trim() != uid) return;
      final p = PurchaseDetails(
        productID: row['product'] as String,
        purchaseID: row['id'] as String?,
        transactionDate: null,
        verificationData: PurchaseVerificationData(
          localVerificationData: '',
          serverVerificationData: row['token'] as String,
          source: platform,
        ),
        status: PurchaseStatus.restored,
      );
      await _accept(p, uid);
    }
  });

  Future<void> _accept(PurchaseDetails p, String uid) async {
    if (uid.isEmpty ||
        currentUid()?.trim() != uid ||
        !productIds.contains(p.productID)) {
      return;
    }
    if (p.status == PurchaseStatus.purchased ||
        p.status == PurchaseStatus.restored) {
      final token = p.verificationData.serverVerificationData.trim();
      if (token.isEmpty) return;
      final rows = await _load(uid);
      rows.removeWhere((r) => r['token'] == token);
      rows.add({'product': p.productID, 'token': token, 'id': p.purchaseID});
      // Persist before verify: the server may consume even if its reply is lost.
      await storage.write(_key(uid), jsonEncode(rows));
    }
    final result = await FortunePackPurchaseFlow(
      enabled: true,
      store: store,
      server: server,
      currentUid: currentUid,
    ).settle(p, uidAtStart: uid, platform: platform);
    // Clear local proof after credit OR permanent reject — never finish the
    // store on reject (settle already left the iOS transaction open).
    if (result.status == 'granted' ||
        result.status == 'replayed' ||
        result.status == 'revoked' ||
        result.status == 'rejected') {
      final rows = await _load(uid);
      rows.removeWhere(
        (r) => r['token'] == p.verificationData.serverVerificationData.trim(),
      );
      await storage.write(_key(uid), jsonEncode(rows));
      if (result.status != 'rejected' &&
          currentUid()?.trim() == uid &&
          !_disposed) {
        onChanged();
      }
    }
    if (p.productID == _expected) _complete(result);
  }

  void _complete(FortunePackPurchaseOutcome result) {
    final wait = _wait;
    if (wait != null && !wait.isCompleted) wait.complete(result);
  }

  void dispose() {
    _disposed = true;
    _timer?.cancel();
    unawaited(_sub?.cancel());
    _complete(const FortunePackPurchaseOutcome('recoverable'));
  }
}
