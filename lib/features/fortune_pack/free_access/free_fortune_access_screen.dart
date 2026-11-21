/// Host for the lobby. A seen test reward does not change progress.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/auth/firebase/firebase_app_check_token.dart';
import '../../ads/ads_request_policy.dart';
import '../../ads/debug/debug_ad_attempt.dart';
import '../../ads/debug/debug_fullscreen_show.dart';
import '../../ads/providers/ads_providers.dart';
import '../../premium/providers/premium_providers.dart';
import '../entry/daily_ritual_allowance.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_access_view.dart';
import 'free_fortune_developer_ads.dart';
import 'free_fortune_progress.dart';
import 'free_fortune_reward_client.dart';

class FreeFortuneAccessScreen extends ConsumerStatefulWidget {
  const FreeFortuneAccessScreen({
    super.key,
    this.paidReading = false,
    this.kind = 'coffee',
    this.onReadingOpen,
  });

  final bool paidReading;
  final String kind;

  /// The host's existing photo step. Called after this lobby closes, only
  /// when the server reports all six ads. Navigation spends nothing: the
  /// free grant is admitted later by the server worker.
  final VoidCallback? onReadingOpen;

  @override
  ConsumerState<FreeFortuneAccessScreen> createState() =>
      _FreeFortuneAccessScreenState();
}

class _FreeFortuneAccessScreenState
    extends ConsumerState<FreeFortuneAccessScreen> with WidgetsBindingObserver {
  final _attempt = DebugAdAttempt();
  int? _preview;
  var _busy = false;
  String? _note;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _attempt.onLifecycle(state);
  }

  Future<void> _watch() async {
    if (_busy || widget.paidReading || kReleaseMode) return;
    setState(() => _busy = true);
    final gate = ref.read(adsGateProvider);
    if (!gate.canRequestAds) await gate.prepare(userInitiated: true);
    if (!mounted) return;
    _attempt.begin();
    final note = await settleFreeFortuneWatch(
      attempt: () => issueFreeFortuneAttempt(
        kind: widget.kind == 'palm' ? 'palm' : 'coffee',
        accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
        appCheckToken: FirebaseAppCheckToken.current,
      ),
      show: (customData) => showDebugFullscreenAd(
        format: OraclyDebugAdFormat.rewarded,
        ritualQaUnit: true,
        canRequestAds: ref.read(adsGateProvider).canRequestAds,
        premium: ref.read(premiumStatusProvider).isPremium,
        paidReading: widget.paidReading,
        abandoned: () => _attempt.abandonedBeforeShow,
        markShowing: () => _attempt.showing = true,
        serverCustomData: customData,
      ),
      completed: () async {
        ref.invalidate(dailyRitualAllowanceProvider);
        final allowance = await ref.read(dailyRitualAllowanceProvider.future);
        return widget.kind == 'palm'
            ? allowance.palmReward.completed
            : allowance.coffeeReward.completed;
      },
    );
    if (!mounted) return;
    setState(() {
      _busy = false;
      _note = note;
    });
  }

  VoidCallback? _openFor(FreeFortuneProgress progress) {
    final open = widget.onReadingOpen;
    if (open == null || widget.paidReading || _busy) return null;
    if (!progress.readingOpen || progress.preview) return null;
    return () {
      Navigator.of(context).pop();
      open();
    };
  }

  @override
  Widget build(BuildContext context) {
    final allowance = ref.watch(dailyRitualAllowanceProvider).asData?.value;
    final palm = widget.kind == 'palm';
    final reward = palm
        ? (allowance?.palmReward ?? RitualRewardProgress.unconfirmed)
        : (allowance?.coffeeReward ?? RitualRewardProgress.unconfirmed);
    final progress = FreeFortuneProgress.resolve(
      releaseMode: kReleaseMode,
      previewCompleted: _preview,
      premium: false,
      paidReading: widget.paidReading,
      serverReady: reward.confirmed,
      serverCompleted: reward.completed,
    );
    final lines = [
      if (palm) FreeFortuneAccessCopy.palmSession,
      FreeFortuneAccessCopy.allowance,
      FreeFortuneAccessCopy.adSupport,
      if (allowance != null &&
          allowance.confirmed &&
          allowance.coffeeRemaining != null &&
          allowance.palmRemaining != null)
        FreeFortuneAccessCopy.confirmedBalance(
          coffee: allowance.coffeeRemaining!,
          palm: allowance.palmRemaining!,
        ),
    ];
    return FreeFortuneAccessView(
      progress: progress,
      lines: lines,
      note: _note ?? FreeFortuneAccessCopy.statusFor(progress),
      previewSelected: _preview,
      onWatch: kReleaseMode || widget.paidReading || _busy ? null : _watch,
      onOpen: _openFor(progress),
      onPreview: kReleaseMode ? null : (value) => setState(() => _preview = value),
      onDeveloper: kReleaseMode
          ? null
          : () => Navigator.of(context).push(
              MaterialPageRoute<void>(
                builder: (_) => const FreeFortuneDeveloperAds(),
              ),
            ),
    );
  }
}
