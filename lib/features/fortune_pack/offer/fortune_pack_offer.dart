// One fortune pack as the offer screen may show it.
// A store price is the only price that can open purchase.
import 'package:in_app_purchase/in_app_purchase.dart';

import '../purchase/fortune_pack_play_buy.dart';
import '../purchase/fortune_pack_store_query.dart';
import 'fortune_pack_offer_variant.dart';

enum FortunePackEmphasis { quiet, steady, lasting }

class FortunePackOffer {
  const FortunePackOffer({
    required this.productId,
    required this.units,
    required this.title,
    required this.detail,
    required this.emphasis,
    this.storePrice,
    this.previewPrice,
    this.text,
  });

  final String productId;
  final int units;
  final String title;
  final String detail;
  final FortunePackEmphasis emphasis;
  final String? storePrice;
  final String? previewPrice;

  /// Card labels of a variant; null → the fortune-right labels.
  final FortunePackCardText? text;

  bool get canPurchase {
    final price = storePrice?.trim() ?? '';
    return price.isNotEmpty;
  }

  /// A store price, and for a variant card an explicitly opened buy button.
  bool get buyOpen => canPurchase && (text?.buyOpen ?? true);

  String get priceLine {
    if (canPurchase) return storePrice!.trim();
    final preview = previewPrice?.trim() ?? '';
    if (preview.isEmpty) return '';
    return preview;
  }

  bool get showsPreview => !canPurchase && priceLine.isNotEmpty;
}

abstract final class FortunePackOfferCatalog {
  FortunePackOfferCatalog._();

  static const singleId = 'app.oracly.fortune.single';
  static const threeId = 'app.oracly.fortune.three';
  static const tenId = 'app.oracly.fortune.ten';

  static List<FortunePackOffer> unavailable() => const [
        FortunePackOffer(
          productId: singleId,
          units: 1,
          title: 'Tek fal',
          detail: 'Bir hak. Kahve falında veya el falında bir okuma.',
          emphasis: FortunePackEmphasis.quiet,
        ),
        FortunePackOffer(
          productId: threeId,
          units: 3,
          title: '3 fal',
          detail: 'Üç hak. Her biri kahve falında veya el falında.',
          emphasis: FortunePackEmphasis.steady,
        ),
        FortunePackOffer(
          productId: tenId,
          units: 10,
          title: '10 fal',
          detail: 'On hak. Kahve falında veya el falında, ayrı okumalar.',
          emphasis: FortunePackEmphasis.lasting,
        ),
      ];

  /// Test and design preview only. These figures are not store prices.
  static List<FortunePackOffer> preview() => [
        _withPreview(unavailable()[0], '19,90 TL'),
        _withPreview(unavailable()[1], '49,90 TL'),
        _withPreview(unavailable()[2], '129,90 TL'),
      ];

  static FortunePackOffer _withPreview(FortunePackOffer offer, String price) {
    return FortunePackOffer(
      productId: offer.productId,
      units: offer.units,
      title: offer.title,
      detail: offer.detail,
      emphasis: offer.emphasis,
      previewPrice: price,
    );
  }

  static List<FortunePackOffer> fromStore({
    required Iterable<ProductDetails> products,
    Iterable<String> notFoundIds = const [],
  }) {
    return [
      for (final base in unavailable())
        FortunePackOffer(
          productId: base.productId,
          units: base.units,
          title: base.title,
          detail: base.detail,
          emphasis: base.emphasis,
          storePrice: fortunePackStorePrice(
            fortunePackListedProduct(
              productId: base.productId,
              products: products,
              notFoundIds: notFoundIds,
            ),
          ),
        ),
    ];
  }
}
