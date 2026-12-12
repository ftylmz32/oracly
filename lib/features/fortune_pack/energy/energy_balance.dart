/// Energy shown on the ritual screen. Only a server-verified balance is a number.
library;

/// PO 09.12.2026 pilot rules, shown as copy only; the server decides every
/// charge, reward and refund.
abstract final class EnergyRules {
  EnergyRules._();

  static const coffeeCost = 20;
  static const adReward = 5;
  /// ENERGY-AD-LIMIT-04 (PO): up to 4 rewarded ads a day, 20 energy max.
  /// Copy only; the server enforces the limit and rejects the 5th ad.
  static const dailyAds = 4;

  /// PO-approved energy store products (FIX 15), small → large. The fortune
  /// pack products stay fortune rights.
  static const packs = <String, int>{
    'app.oracly.energy.small': 20,
    'app.oracly.energy.medium': 60,
    'app.oracly.energy.large': 200,
  };
}

enum EnergyAdStatus { available, pendingVerification, dailyLimit, unavailable }

class EnergyBalance {
  const EnergyBalance.unavailable()
    : verified = null,
      adRewardOpen = false,
      adRewardStatus = EnergyAdStatus.unavailable,
      firstFreeAvailable = false,
      weeklyFreeAvailable = false;

  const EnergyBalance.verified(
    int this.verified, {
    this.adRewardOpen = false,
    EnergyAdStatus? adRewardStatus,
    this.firstFreeAvailable = false,
    this.weeklyFreeAvailable = false,
  }) : assert(verified >= 0),
       adRewardStatus = adRewardStatus ??
           (adRewardOpen ? EnergyAdStatus.available : EnergyAdStatus.unavailable);

  /// Server-verified energy; null until the energy backend answers.
  final int? verified;

  /// The server can verify a rewarded ad (AdMob SSV) for this account right now.
  final bool adRewardOpen;

  /// Authoritative daily rewarded-ad state from the server.
  final EnergyAdStatus adRewardStatus;

  /// Authoritative first-free coffee reading availability from the server.
  final bool firstFreeAvailable;

  /// Authoritative weekly-free coffee reading availability (Monday Istanbul reset).
  final bool weeklyFreeAvailable;

  bool get known => verified != null;

  bool get freeCoffeeAvailable => firstFreeAvailable || weeklyFreeAvailable;

  /// Energy still missing for one coffee reading; null when unknown.
  int? get missingForCoffee {
    final value = verified;
    if (value == null) return null;
    final missing = EnergyRules.coffeeCost - value;
    return missing > 0 ? missing : 0;
  }
}
