/// Host for the lobby. A seen test reward does not change progress.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../ads/ads_environment.dart';
import '../../ads/debug/debug_ad_attempt.dart';
import '../../ads/ritual_rewarded_unit.dart';
import '../entry/daily_ritual_allowance.dart';
import 'free_fortune_access_copy.dart';
import 'free_fortune_access_view.dart';
import 'free_fortune_developer_ads.dart';
import 'free_fortune_progress.dart';
import 'free_fortune_watch.dart';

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

  String? get _releaseUnit => RitualRewardedUnit.forWatch(
    releaseMode: kReleaseMode,
    platform: defaultTargetPlatform,
    releaseApproved: AdsEnvironment.releaseApprovedDefine,
  );

  Future<void> _watch() async {
    if (_busy || widget.paidReading || (kReleaseMode && _releaseUnit == null)) {
      return;
    }
    setState(() => _busy = true);
    final note = await watchFreeFortuneStep(
      ref,
      kind: widget.kind,
      paidReading: widget.paidReading,
      attempt: _attempt,
      mounted: () => mounted,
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
    final allowance = ref.watch(dailyRitualAllowanceProvider).today;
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
      onWatch: widget.paidReading || _busy || (kReleaseMode && _releaseUnit == null)
          ? null
          : _watch,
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
