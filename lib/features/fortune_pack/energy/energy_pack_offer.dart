/// The three energy store products with their approved amounts and store
/// price, shown in the existing pack screen. Purchase opens only through
/// `EnergyPackStore`; [EnergyPackOffer.open] is the informational view.
library;

import 'package:flutter/material.dart';
import 'package:in_app_purchase/in_app_purchase.dart';

import '../../../core/l10n/l10n.dart';
import '../entry/fortune_pack_entry_binding.dart';
import '../offer/fortune_pack_offer.dart';
import '../offer/fortune_pack_offer_screen.dart';
import '../offer/fortune_pack_offer_variant.dart';
import '../purchase/fortune_pack_play_buy.dart';
import '../purchase/fortune_pack_store_query.dart';
import 'energy_balance.dart';

abstract final class EnergyPackOffer {
  EnergyPackOffer._();

  static const _sizes = [
    ('small', FortunePackEmphasis.quiet),
    ('medium', FortunePackEmphasis.steady),
    ('large', FortunePackEmphasis.lasting),
  ];

  static String _t(String key) => OraclyL10n.t(key);

  /// Store prices of the energy products, through the pack store query.
  static Future<FortunePackStoreListing> loadStore(
    Future<ProductDetailsResponse> Function(Set<String> ids) query,
  ) {
    return queryStoreListing(query, EnergyRules.packs.keys.toSet());
  }

  /// [buyOpen] only from the live, server-bound host (`EnergyPackStore`).
  static FortunePackOfferVariant variant({
    FortunePackStoreListing listing = const FortunePackStoreListing(),
    bool buyOpen = false,
  }) {
    return FortunePackOfferVariant(
      title: _t('energy.pack.title'),
      intro: _t(buyOpen ? 'energy.pack.intro_open' : 'energy.pack.intro'),
      closed: _t('energy.pack.closed'),
      trust: [
        (_t('energy.pack.trust_where_q'), _t('energy.pack.trust_where_a')),
        (_t('energy.pack.trust_credits_q'), _t('energy.pack.trust_credits_a')),
        (_t('energy.pack.trust_refund_q'), _t('energy.pack.trust_refund_a')),
      ],
      offers: [
        for (final (i, entry) in EnergyRules.packs.entries.indexed)
          _energy(entry.key, entry.value, _sizes[i], listing, buyOpen),
      ],
    );
  }

  static FortunePackOffer _energy(
    String productId,
    int amount,
    (String, FortunePackEmphasis) size,
    FortunePackStoreListing listing,
    bool buyOpen,
  ) {
    final (name, emphasis) = size;
    final readings = amount ~/ EnergyRules.coffeeCost;
    return FortunePackOffer(
      productId: productId,
      units: amount,
      title: _t('energy.pack.$name'),
      detail: _t('energy.pack.detail_$name').replaceAll('{k}', '$readings'),
      emphasis: emphasis,
      storePrice: fortunePackStorePrice(fortunePackListedProduct(
        productId: productId,
        products: listing.products,
        notFoundIds: listing.notFoundIds,
      )),
      text: FortunePackCardText(
        eyebrow: _t('energy.pack.eyebrow_$name'),
        badge: _t('energy.pack.amount').replaceAll('{n}', '$amount'),
        priceWaiting: _t('energy.pack.price_waiting'),
        buyClosed: _t('energy.pack.buy_closed'),
        buyOpen: buyOpen,
      ),
    );
  }

  /// Target of the energy screen's pack option (its `onOpenPacks`).
  static Future<void> open(
    BuildContext context, {
    FortunePackStoreListing listing = const FortunePackStoreListing(),
  }) {
    return Navigator.of(context).push(
      MaterialPageRoute<void>(
        builder: (_) => FortunePackOfferScreen(variant: variant(listing: listing)),
      ),
    );
  }
}
