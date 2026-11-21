/// Debug-only Google test ads. No credit and no reading starts here.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../ads/ads_request_policy.dart';
import '../../ads/debug/debug_ad_attempt.dart';
import '../../ads/debug/debug_fullscreen_show.dart';
import '../../ads/debug/debug_native_show.dart';
import '../../ads/debug/debug_sample_rewarded.dart';
import '../../ads/providers/ads_providers.dart';
import '../../premium/providers/premium_providers.dart';

class DebugAdMobTestColumn extends ConsumerStatefulWidget {
  const DebugAdMobTestColumn({super.key, required this.paidReading});

  final bool paidReading;

  @override
  ConsumerState<DebugAdMobTestColumn> createState() =>
      _DebugAdMobTestColumnState();
}

class _DebugAdMobTestColumnState extends ConsumerState<DebugAdMobTestColumn>
    with WidgetsBindingObserver {
  final _attempt = DebugAdAttempt();
  var _busy = false;
  String? _note;
  NativeAd? _native;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _native?.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    _attempt.onLifecycle(state);
    if (!_attempt.abandonedBeforeShow || !_busy || !mounted) return;
    _native?.dispose();
    _native = null;
    setState(() {
      _busy = false;
      _note = adsObservationNote(DebugAdObservation.interrupted);
    });
  }

  Future<void> _run(OraclyDebugAdFormat format) async {
    if (_busy || kReleaseMode || widget.paidReading) return;
    final diagnostic = format == OraclyDebugAdFormat.rewarded &&
        defaultTargetPlatform == TargetPlatform.android;
    if (!diagnostic && ref.read(premiumStatusProvider).isPremium) return;
    setState(() {
      _busy = true;
      _note = 'Test reklamı hazırlanıyor…';
    });
    _native?.dispose();
    _native = null;
    if (diagnostic) {
      _attempt.begin();
      _settle(await showAndroidDebugSampleRewarded(
        abandoned: () => _attempt.abandonedBeforeShow,
        markShowing: () => _attempt.showing = true,
      ));
      return;
    }
    final gate = ref.read(adsGateProvider);
    if (!gate.canRequestAds) {
      await gate.prepare(userInitiated: true);
    }
    if (!mounted) return;
    final open = ref.read(adsGateProvider).canRequestAds;
    _attempt.begin();
    final observation = format == OraclyDebugAdFormat.native
        ? await showDebugNativeAd(
            canRequestAds: open,
            premium: ref.read(premiumStatusProvider).isPremium,
            paidReading: widget.paidReading,
            abandoned: () => _attempt.abandonedBeforeShow,
            onVisible: (ad) {
              if (mounted) setState(() => _native = ad);
            },
          )
        : await showDebugFullscreenAd(
            format: format,
            canRequestAds: open,
            premium: ref.read(premiumStatusProvider).isPremium,
            paidReading: widget.paidReading,
            abandoned: () => _attempt.abandonedBeforeShow,
            markShowing: () => _attempt.showing = true,
          );
    _settle(observation);
  }

  void _settle(DebugAdObservation observation) {
    if (!mounted) return;
    setState(() {
      _busy = false;
      _note = adsObservationNote(observation);
    });
  }

  @override
  Widget build(BuildContext context) {
    if (kReleaseMode || widget.paidReading) return const SizedBox.shrink();
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        _button('Ödüllü test reklamı', OraclyDebugAdFormat.rewarded),
        _button('Geçiş test reklamı', OraclyDebugAdFormat.interstitial),
        _button('Ödüllü geçiş testi', OraclyDebugAdFormat.rewardedInterstitial),
        _button('Açılış test reklamı', OraclyDebugAdFormat.appOpen),
        _button('Yerel test reklamı', OraclyDebugAdFormat.native),
        if (_native != null)
          SizedBox(height: 90, child: AdWidget(ad: _native!)),
        if (_note != null)
          Text(
            _note!,
            style: ReadingTypography.footnote(),
            textAlign: TextAlign.center,
          ),
      ],
    );
  }

  Widget _button(String label, OraclyDebugAdFormat format) {
    return OraclyPressable(
      onTap: _busy ? null : () => _run(format),
      child: ConstrainedBox(
        constraints: const BoxConstraints(minHeight: 44),
        child: Center(
          child: Text(label, style: ReadingTypography.sectionLabel(fontSize: 12)),
        ),
      ),
    );
  }
}
