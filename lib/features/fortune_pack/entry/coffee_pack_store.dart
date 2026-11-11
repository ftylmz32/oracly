/// Store-backed data for the existing approved pack chamber.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../offer/fortune_pack_offer.dart';
import '../offer/fortune_pack_offer_screen.dart';
import '../offer/fortune_pack_gold_button.dart';
import '../purchase/fortune_pack_store_query.dart';
import 'fortune_pack_access.dart';
import 'fortune_pack_entry_binding.dart';
import 'fortune_pack_entry_provider.dart';
import 'fortune_pack_verified_balance.dart';
import 'paid_fortune_create_mode.dart';
import 'fortune_pack_live_binding.dart';
import '../../reading_operation/models/reading_operation_status.dart';

class CoffeePackStore extends ConsumerStatefulWidget {
  const CoffeePackStore({
    super.key,
    required this.footer,
    required this.onPaidContinue,
    this.flagEnabled = true,
  });
  final Widget footer;
  final VoidCallback onPaidContinue;
  final bool flagEnabled;
  @override
  ConsumerState<CoffeePackStore> createState() => _CoffeePackStoreState();
}

class _CoffeePackStoreState extends ConsumerState<CoffeePackStore> {
  FortunePackAccess _access = FortunePackAccess.blocked;
  FortunePackStoreListing _store = const FortunePackStoreListing();
  String? _notice;
  bool _busy = false;
  String _uid = '';
  int _generation = 0;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final generation = ++_generation;
    final binding = ref.read(fortunePackEntryBindingProvider);
    final uid = binding.accountId;
    try {
      final access = await binding.loadAccess();
      final store = access.purchaseOpen
          ? await binding.loadStore()
          : const FortunePackStoreListing();
      if (!mounted || generation != _generation || uid != binding.accountId) {
        return;
      }
      setState(() {
        _uid = uid;
        _access = access;
        _store = store;
      });
    } catch (_) {
      if (!mounted || generation != _generation) return;
      setState(() {
        _access = FortunePackAccess.blocked;
        _store = const FortunePackStoreListing();
      });
    }
  }

  Future<void> _buy(FortunePackOffer offer) async {
    if (_busy || !_access.purchaseOpen) return;
    final binding = ref.read(fortunePackEntryBindingProvider);
    final uid = binding.accountId;
    if (uid.isEmpty || uid != _uid) return;
    final product = fortunePackListedProduct(
      productId: offer.productId,
      products: _store.products,
      notFoundIds: _store.notFoundIds,
    );
    if (product == null) return;
    setState(() => _busy = true);
    try {
      final result = await binding.buy(
        product: product,
        platform: Theme.of(context).platform == TargetPlatform.iOS
            ? 'ios'
            : 'android',
      );
      if (!mounted || uid != binding.accountId) return;
      setState(
        () => _notice = result.units > 0
            ? null
            : fortunePurchaseNotice(result.status),
      );
      await _load();
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    ref.listen(fortunePackBalanceEpochProvider, (_, _) => _load());
    final binding = ref.watch(fortunePackEntryBindingProvider);
    final sameAccount =
        binding.accountId.isNotEmpty && binding.accountId == _uid;
    final offers = sameAccount && _access.purchaseOpen && !_busy
        ? FortunePackOfferCatalog.fromStore(
            products: _store.products,
            notFoundIds: _store.notFoundIds,
          )
        : FortunePackOfferCatalog.unavailable();
    return FortunePackOfferScreen(
      flagEnabled: widget.flagEnabled,
      offers: offers,
      onPurchase: _buy,
      notice:
          _notice ??
          (!LiveFortunePackEntryBinding.checkoutReady
              ? 'Satın alma, mağaza ve sunucu testleri tamamlanana kadar kapalı.'
              : !_access.budgetOpen
              ? 'Yorum hizmeti geçici olarak kapalı. Hakların hesabında korunuyor.'
              : !_access.purchaseOpen
              ? 'Mağaza veya sunucu satın almaya hazır değil.'
              : _store.products.isEmpty
              ? 'Mağazadan etkin ürün ve fiyat alınamadı.'
              : null),
      verifiedBalance: sameAccount ? fortuneVerifiedBalance(_access) : null,
      footer: Column(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (sameAccount && _access.status != 'off' && _access.mayEnter)
            FortunePackGoldButton(
              label: 'Satın alınan hakla devam et',
              onTap: () {
                ref.read(verifiedFortuneAccessProvider.notifier).state =
                    FortuneAccessVerification(accountId: _uid, access: _access);
                ref.read(selectedFortuneReadingProvider.notifier).state = (
                  accountId: _uid,
                  readingType: ReadingType.coffee,
                );
                widget.onPaidContinue();
              },
            ),
          widget.footer,
        ],
      ),
    );
  }
}
