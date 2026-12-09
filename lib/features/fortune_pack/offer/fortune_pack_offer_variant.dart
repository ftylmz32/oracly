/// Copy and packs that replace the fortune-right defaults of the offer screen
/// (energy naming). A variant opens purchase only for cards with `buyOpen`.
library;

import 'fortune_pack_offer.dart';

/// Labels of a variant card. A card with these labels shows its store price
/// and opens its buy button only when [buyOpen] (a live, server-bound host).
class FortunePackCardText {
  const FortunePackCardText({
    required this.eyebrow,
    required this.badge,
    required this.priceWaiting,
    required this.buyClosed,
    this.buyOpen = false,
  });

  final String eyebrow;
  final String badge;
  final String priceWaiting;
  final String buyClosed;
  final bool buyOpen;
}

class FortunePackOfferVariant {
  const FortunePackOfferVariant({
    required this.title,
    required this.intro,
    required this.closed,
    required this.trust,
    required this.offers,
  });

  final String title;
  final String intro;
  final String closed;
  final List<(String, String)> trust;
  final List<FortunePackOffer> offers;
}
