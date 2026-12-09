/// Live host of the approved energy screen: server balance, the energy ad and
/// the energy packs. A guest account sees the screen and is sent to the
/// existing profile sign-in before any ad or purchase starts.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/auth/presentation/account_sign_in_sheet.dart';
import '../../ads/ads_request_policy.dart';
import '../../ads/debug/debug_ad_attempt.dart';
import '../../ads/debug/debug_fullscreen_show.dart';
import '../../ads/providers/ads_providers.dart';
import 'energy_ad_watch.dart';
import 'energy_balance.dart';
import 'energy_copy.dart';
import 'energy_pack_store.dart';
import 'energy_providers.dart';
import 'energy_rewarded_show.dart';
import 'energy_rewarded_unit.dart';
import 'energy_ritual_screen.dart';

class EnergyRitualEntry extends ConsumerStatefulWidget {
  const EnergyRitualEntry({super.key});

  static Future<void> open(BuildContext context) {
    return Navigator.of(context).push(
      MaterialPageRoute<void>(builder: (_) => const EnergyRitualEntry()),
    );
  }

  @override
  ConsumerState<EnergyRitualEntry> createState() => _EnergyRitualEntryState();
}

class _EnergyRitualEntryState extends ConsumerState<EnergyRitualEntry>
    with WidgetsBindingObserver {
  final _attempt = DebugAdAttempt();
  String? _notice;
  bool _busy = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    Future.microtask(() {
      if (mounted) ref.invalidate(energyBalanceProvider);
    });
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) => _attempt.onLifecycle(state);

  Future<void> _signIn() async {
    final connected = await AccountSignInSheet.open(context);
    if (!mounted || !connected) return;
    ref.invalidate(energyBalanceProvider);
    setState(() => _notice = null);
  }

  Future<void> _watch(String unit) async {
    final wallet = ref.read(energyWalletProvider);
    if (_busy || wallet == null) return;
    setState(() {
      _busy = true;
      _notice = EnergyCopy.adPreparing;
    });
    final gate = ref.read(adsGateProvider);
    final ready = await gate.prepareVoluntaryRewardedAd();
    if (!mounted) return;
    if (!ready) {
      setState(() {
        _busy = false;
        _notice = EnergyCopy.adLoadFailed;
      });
      return;
    }
    _attempt.begin();
    final note = await watchEnergyAd(
      wallet: wallet,
      adUnitId: unit,
      mounted: () => mounted,
      show: (customData, onShowing) => showEnergyRewardedAd(
        adUnitId: unit,
        releaseMode: kReleaseMode,
        canRequestAds: ready,
        abandoned: () => _attempt.abandonedBeforeShow,
        markShowing: () {
          _attempt.showing = true;
          onShowing();
        },
        customData: customData,
        debugShow: () => showDebugFullscreenAd(
          format: OraclyDebugAdFormat.rewarded,
          canRequestAds: ready,
          premium: false,
          paidReading: false,
          abandoned: () => _attempt.abandonedBeforeShow,
          markShowing: () {
            _attempt.showing = true;
            onShowing();
          },
          serverCustomData: customData,
          rewardedUnit: unit,
        ),
      ),
    );
    if (!mounted) return;
    ref.invalidate(energyBalanceProvider);
    setState(() {
      _busy = false;
      _notice = note;
    });
  }

  @override
  Widget build(BuildContext context) {
    final balance = ref.watch(energyBalanceProvider).valueOrNull ?? const EnergyBalance.unavailable();
    final signedIn = ref.watch(energySignedInProvider)();
    final purchases = ref.watch(energyPurchasesProvider);
    final unit = EnergyRewardedUnit.forWatch(playQaLive: energyLiveBuild());
    final canWatch = signedIn && unit != null && balance.adRewardOpen && ref.watch(energyWalletProvider) != null;
    final serverHint = !signedIn
        ? EnergyCopy.accountRequired
        : switch (balance.adRewardStatus) {
            EnergyAdStatus.dailyLimit => EnergyCopy.adLimit,
            EnergyAdStatus.pendingVerification => EnergyCopy.adVerifying,
            EnergyAdStatus.available || EnergyAdStatus.unavailable => null,
          };
    return EnergyRitualScreen(
      balance: balance,
      notice: _notice ?? serverHint,
      onWatchAd: signedIn ? (canWatch ? () => _watch(unit) : null) : _signIn,
      onOpenPacks: signedIn
          ? (purchases != null
              ? () async {
                  await EnergyPackStore.open(context, purchases);
                  if (mounted) ref.invalidate(energyBalanceProvider);
                }
              : null)
          : _signIn,
    );
  }
}
