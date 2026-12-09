/// Energy shown on the ritual screen. Only a server-verified balance is a number.
library;

/// PO 09.12.2026 pilot rules, shown as copy only; the server decides every
/// charge, reward and refund.
abstract final class EnergyRules {
  EnergyRules._();

  static const coffeeCost = 20;
  static const adReward = 5;
  static const dailyAds = 1;

  /// PO-approved energy store products (FIX 15), small → large. The fortune
  /// pack products stay fortune rights.
  static const packs = <String, int>{
    'app.oracly.energy.small': 20,
    'app.oracly.energy.medium': 60,
    'app.oracly.energy.large': 200,
  };
}

class EnergyBalance {
  const EnergyBalance.unavailable() : verified = null, adRewardOpen = false;

  const EnergyBalance.verified(int this.verified, {this.adRewardOpen = false})
    : assert(verified >= 0);

  /// Server-verified energy; null until the energy backend answers.
  final int? verified;

  /// The server can verify a rewarded ad (AdMob SSV) for this account.
  final bool adRewardOpen;

  bool get known => verified != null;

  /// Energy still missing for one coffee reading; null when unknown.
  int? get missingForCoffee {
    final value = verified;
    if (value == null) return null;
    final missing = EnergyRules.coffeeCost - value;
    return missing > 0 ? missing : 0;
  }
}
