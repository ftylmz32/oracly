/// One fortune-step watch. Release uses the approved iOS unit only.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/auth/firebase/firebase_app_check_token.dart';
import '../../ads/ads_environment.dart';
import '../../ads/ads_request_policy.dart';
import '../../ads/debug/debug_ad_attempt.dart';
import '../../ads/debug/debug_fullscreen_show.dart';
import '../../ads/providers/ads_providers.dart';
import '../../ads/ritual_rewarded_show.dart';
import '../../premium/providers/premium_providers.dart';
import '../entry/daily_ritual_allowance.dart';
import 'free_fortune_reward_client.dart';

Future<String?> watchFreeFortuneStep(
  WidgetRef ref, {
  required String kind,
  required bool paidReading,
  required DebugAdAttempt attempt,
  required bool Function() mounted,
}) async {
  if (paidReading) return null;
  final gate = ref.read(adsGateProvider);
  if (!gate.canRequestAds) await gate.prepare(userInitiated: true);
  if (!mounted()) return null;
  attempt.begin();
  return settleFreeFortuneWatch(
    attempt: () => issueFreeFortuneAttempt(
      kind: kind == 'palm' ? 'palm' : 'coffee',
      accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
      appCheckToken: FirebaseAppCheckToken.current,
    ),
    show: (customData) => showFortuneStepAd(
      releaseMode: kReleaseMode,
      platform: defaultTargetPlatform,
      releaseApproved: AdsEnvironment.releaseApprovedDefine,
      canRequestAds: ref.read(adsGateProvider).canRequestAds,
      premium: ref.read(premiumStatusProvider).isPremium,
      paidReading: paidReading,
      customData: customData,
      abandoned: () => attempt.abandonedBeforeShow,
      markShowing: () => attempt.showing = true,
      debugShow: () => showDebugFullscreenAd(
        format: OraclyDebugAdFormat.rewarded,
        ritualQaUnit: true,
        canRequestAds: ref.read(adsGateProvider).canRequestAds,
        premium: ref.read(premiumStatusProvider).isPremium,
        paidReading: paidReading,
        abandoned: () => attempt.abandonedBeforeShow,
        markShowing: () => attempt.showing = true,
        serverCustomData: customData,
      ),
    ),
    completed: () async {
      ref.invalidate(dailyRitualAllowanceProvider);
      final allowance = await ref.read(dailyRitualAllowanceProvider.future);
      return kind == 'palm'
          ? allowance.palmReward.completed
          : allowance.coffeeReward.completed;
    },
  );
}
