/// Live host of the energy view of the existing pack screen: store prices,
/// the existing purchase flow, and the server balance after every outcome.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/navigation/oracly_routes.dart';
import '../entry/fortune_pack_entry_binding.dart';
import '../offer/fortune_pack_offer.dart';
import '../offer/fortune_pack_offer_screen.dart';
import '../purchase/fortune_pack_store_query.dart';
import 'energy_copy.dart';
import 'energy_pack_offer.dart';
import 'energy_providers.dart';
import 'energy_purchases.dart';

class EnergyPackStore extends ConsumerStatefulWidget {
  const EnergyPackStore({super.key, required this.purchases});

  final EnergyPurchases purchases;

  static Future<void> open(BuildContext context, EnergyPurchases purchases) {
    return Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => EnergyPackStore(purchases: purchases)),
    );
  }

  @override
  ConsumerState<EnergyPackStore> createState() => _EnergyPackStoreState();
}

class _EnergyPackStoreState extends ConsumerState<EnergyPackStore> {
  FortunePackStoreListing _listing = const FortunePackStoreListing();
  String? _notice;
  bool _help = false;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    try {
      final listing = await widget.purchases.loadStore();
      if (mounted) setState(() => _listing = listing);
    } catch (_) {
      // Store unavailable: prices stay waiting and every buy stays closed.
    }
  }

  Future<void> _buy(FortunePackOffer offer) async {
    if (_busy) return;
    final product = fortunePackListedProduct(
      productId: offer.productId,
      products: _listing.products,
      notFoundIds: _listing.notFoundIds,
    );
    if (product == null) return;
    setState(() {
      _busy = true;
      _notice = null;
    });
    try {
      final outcome = await widget.purchases.buy(
        product: product,
        platform: defaultTargetPlatform == TargetPlatform.iOS ? 'ios' : 'android',
      );
      if (outcome.units > 0) ref.invalidate(energyBalanceProvider);
      if (!mounted) return;
      setState(() {
        _notice = EnergyCopy.purchase(outcome.status, outcome.units);
        _help = outcome.units == 0 && outcome.status == 'rejected';
      });
    } catch (_) {
      if (mounted) setState(() => _notice = EnergyCopy.purchase('recoverable', 0));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final signedIn = ref.watch(energySignedInProvider)();
    final balance = ref.watch(energyBalanceProvider).valueOrNull?.verified;
    return FortunePackOfferScreen(
      flagEnabled: true,
      variant: EnergyPackOffer.variant(listing: _listing, buyOpen: signedIn && !_busy),
      onPurchase: _buy,
      notice: _notice ?? (signedIn ? null : EnergyCopy.accountRequired),
      verifiedBalance: balance == null ? null : EnergyCopy.have(balance),
      onHelp: _help ? () => Navigator.of(context).pushNamed(OraclyRoutes.help) : null,
    );
  }
}
