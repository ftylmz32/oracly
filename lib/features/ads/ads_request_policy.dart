/// Whether a debug test ad may be requested.
/// A client observation never grants a reading.
library;

enum OraclyDebugAdFormat {
  banner,
  interstitial,
  rewarded,
  rewardedInterstitial,
  native,
  appOpen,
}

enum DebugAdObservation {
  blocked,
  failedToLoad,
  failedToShow,
  dismissed,
  rewardSeen,
  interrupted,
  visible,
}

/// Release, Premium, a closed gate, or a paid reading: no request.
bool adsRequestAllowed({
  required bool releaseMode,
  required bool premium,
  required bool canRequestAds,
  required bool paidReading,
}) {
  if (releaseMode || premium || paidReading || !canRequestAds) return false;
  return true;
}

/// The SDK can report a reward. That report does not write a credit.
bool adsObservationGrantsCredit(DebugAdObservation observation) => false;

String adsObservationNote(DebugAdObservation observation) => switch (observation) {
  DebugAdObservation.blocked => 'Reklam açılmadı. Hak yazılmadı.',
  DebugAdObservation.failedToLoad => 'Reklam bulunamadı. Hak yazılmadı.',
  DebugAdObservation.failedToShow => 'Reklam gösterilemedi. Hak yazılmadı.',
  DebugAdObservation.dismissed => 'Reklam kapandı. Hak yazılmadı.',
  DebugAdObservation.rewardSeen =>
    'Ödül görüldü. Sunucu doğrulaması sürüyor. Hak yazılmadı.',
  DebugAdObservation.interrupted =>
    'Uygulama arka plandayken reklam açılmadı. Hak yazılmadı.',
  DebugAdObservation.visible => 'Test reklamı göründü. Hak yazılmadı.',
};
