/// One energy ad: server attempt → load & show (start-ack only on real show) →
/// server balance after Google-signed SSV. Failed/dismissed ads release their
/// server slot via `/cancel` so the daily right is never consumed without reward.
library;

import 'dart:async';

import '../../ads/ads_request_policy.dart';
import 'energy_balance.dart';
import 'energy_copy.dart';
import 'energy_wallet_client.dart';

/// Waits between balance reads while the SSV callback reaches the server.
const energySsvPolls = [Duration(seconds: 2), Duration(seconds: 3), Duration(seconds: 5)];

Future<String> watchEnergyAd({
  required EnergyWalletClient wallet,
  required String adUnitId,
  required Future<DebugAdObservation> Function(
    String customData,
    void Function() onShowing,
  ) show,
  required bool Function() mounted,
  List<Duration> polls = energySsvPolls,
}) async {
  final before = await wallet.balance();
  if (before == null) return EnergyCopy.unavailable;
  switch (before.adRewardStatus) {
    case EnergyAdStatus.dailyLimit:
      return EnergyCopy.adLimit;
    case EnergyAdStatus.pendingVerification:
      return EnergyCopy.adVerifying;
    case EnergyAdStatus.unavailable:
      return EnergyCopy.unavailable;
    case EnergyAdStatus.available:
      break;
  }
  final attempt = await wallet.issueAdAttempt(adUnitId);
  switch (attempt.refusal) {
    case EnergyAdRefusal.dailyLimit:
      return EnergyCopy.adLimit;
    case EnergyAdRefusal.pendingVerification:
      return EnergyCopy.adVerifying;
    case EnergyAdRefusal.accountRequired:
      return EnergyCopy.accountRequired;
    case EnergyAdRefusal.unavailable:
      return EnergyCopy.unavailable;
    case null:
      break;
  }
  final attemptId = attempt.attemptId;
  final customData = attempt.customData;
  if (attemptId == null || customData == null || !mounted()) {
    if (attemptId != null) await wallet.cancelAdAttempt(attemptId);
    return EnergyCopy.unavailable;
  }
  Future<bool>? startCall;
  final seen = await show(
    customData,
    () => startCall ??= wallet.startAdAttempt(attemptId),
  );
  if (startCall != null) await startCall;
  if (seen != DebugAdObservation.rewardSeen) {
    await wallet.cancelAdAttempt(attemptId);
    return switch (seen) {
      DebugAdObservation.blocked ||
      DebugAdObservation.failedToLoad ||
      DebugAdObservation.failedToShow =>
        EnergyCopy.adLoadFailed,
      DebugAdObservation.dismissed ||
      DebugAdObservation.interrupted ||
      DebugAdObservation.visible ||
      DebugAdObservation.rewardSeen =>
        EnergyCopy.adNotDone,
    };
  }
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
