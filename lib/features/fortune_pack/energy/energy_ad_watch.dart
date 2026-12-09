/// One energy ad: server attempt → start → ad with SSV custom data → the
/// server balance. The SDK reward never adds energy; only a higher server
/// balance (after the Google-signed SSV callback) is reported as a gain.
library;

import '../../ads/ads_request_policy.dart';
import 'energy_balance.dart';
import 'energy_copy.dart';
import 'energy_wallet_client.dart';

/// Waits between balance reads while the SSV callback reaches the server.
const energySsvPolls = [Duration(seconds: 2), Duration(seconds: 3), Duration(seconds: 5)];

Future<String> watchEnergyAd({
  required EnergyWalletClient wallet,
  required String adUnitId,
  required Future<DebugAdObservation> Function(String customData) show,
  required bool Function() mounted,
  List<Duration> polls = energySsvPolls,
}) async {
  final before = await wallet.balance();
  if (before == null || !before.adRewardOpen) return EnergyCopy.unavailable;
  final attempt = await wallet.issueAdAttempt(adUnitId);
  switch (attempt.refusal) {
    case EnergyAdRefusal.dailyLimit:
      return EnergyCopy.adLimit;
    case EnergyAdRefusal.accountRequired:
      return EnergyCopy.accountRequired;
    case EnergyAdRefusal.unavailable:
      return EnergyCopy.unavailable;
    case null:
      break;
  }
  if (!attempt.issued || !mounted()) return EnergyCopy.unavailable;
  if (!await wallet.startAdAttempt(attempt.attemptId!)) return EnergyCopy.unavailable;
  if (!mounted()) return EnergyCopy.adNotDone;
  final seen = await show(attempt.customData!);
  if (seen != DebugAdObservation.rewardSeen) return EnergyCopy.adNotDone;
  for (final wait in polls) {
    await Future<void>.delayed(wait);
    if (!mounted()) break;
    final after = await wallet.balance();
    final gained = energyGain(before, after);
    if (gained > 0) return EnergyCopy.adCredited(gained);
  }
  return EnergyCopy.adVerifying;
}

int energyGain(EnergyBalance before, EnergyBalance? after) {
  final was = before.verified;
  final now = after?.verified;
  if (was == null || now == null) return 0;
  return now > was ? now - was : 0;
}
