/// Canonical gem amounts — one economy, no invented IAP prices.
library;

abstract final class GemEconomy {
  GemEconomy._();

  /// Product decision 2026-11-10: the Gem economy is retired from the app —
  /// no balance capsule, no Gems / Daily Rewards entry points, no Premium Gem
  /// note, no starter grant, and nothing is priced in Gems (Deep Tarot is an
  /// active-Premium privilege). Server ledgers and history are untouched.
  static const bool surfaced = false;

  static const int dailyReward = 25;
  static const int tarotReading = 20;

  /// Exactly one tarot reading. Granted once per device.
  static int get starterGrant => tarotReading;
}
