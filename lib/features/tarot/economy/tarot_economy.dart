/// Tarot access — product decision 2026-11-10: one-card tarot stays free;
/// Deep Tarot (any spread with more than one card) is an ACTIVE PREMIUM
/// privilege. Gems are no longer a price for anything; the server enforces
/// the Premium gate on its own (`/v1/ai/complete`), this is only the UI hint.
library;

import '../domain/models/tarot_spread.dart';

abstract final class TarotEconomy {
  TarotEconomy._();

  /// Gem price of a reading: none any more (the Gem economy is retired).
  static int get readingCost => 0;

  /// No spread has a Gem price. Kept so older call sites stay inert.
  static int? costFor(TarotSpreadType spread) => null;

  /// Free without membership: the one-card reading.
  static bool isFree(TarotSpreadType spread) => !requiresPremium(spread);

  static bool get hasCost => false;

  /// Deep Tarot = more than one card = active Premium membership.
  static bool requiresPremium(TarotSpreadType spread) => spread.cardCount > 1;
}
