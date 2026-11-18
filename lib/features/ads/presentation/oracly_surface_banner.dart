/// Home and Keşfet test banner. A release build requests nothing.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../../fortune_pack/entry/paid_fortune_create_mode.dart';
import '../ads_debug_units.dart';
import '../providers/ads_providers.dart';
import '../services/ads_paid_event_log.dart';

/// Google's published Android test banner. Same test publisher as rewarded tests.
const oraclyAndroidTestBannerUnit = OraclyDebugAdUnits.androidBanner;

class OraclySurfaceBanner extends ConsumerStatefulWidget {
  const OraclySurfaceBanner({super.key});

  @override
  ConsumerState<OraclySurfaceBanner> createState() => _OraclySurfaceBannerState();
}

class _OraclySurfaceBannerState extends ConsumerState<OraclySurfaceBanner>
    with WidgetsBindingObserver {
  BannerAd? _ad;
  var _loaded = false;
  var _wanted = false;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _ad?.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    if (state == AppLifecycleState.paused) _clear();
  }

  void _ensure() {
    if (_ad != null) return;
    final ad = BannerAd(
      adUnitId: oraclyAndroidTestBannerUnit,
      size: AdSize.banner,
      request: const AdRequest(),
      listener: BannerAdListener(
        onAdLoaded: (loaded) {
          if (!mounted || _ad != loaded) {
            loaded.dispose();
            return;
          }
          setState(() => _loaded = true);
        },
        onAdFailedToLoad: (failed, _) {
          failed.dispose();
          if (!mounted || _ad != failed) return;
          setState(() {
            _ad = null;
            _loaded = false;
          });
        },
        onPaidEvent: (paid, micros, precision, currency) {
          AdsPaidEventLog.record(
            placement: 'surface_banner',
            adUnitId: oraclyAndroidTestBannerUnit,
            valueMicros: micros,
            precision: precision,
            currencyCode: currency,
          );
        },
      ),
    );
    _ad = ad;
    ad.load();
  }

  void _clear() {
    _ad?.dispose();
    _ad = null;
    if (_loaded && mounted) setState(() => _loaded = false);
    _loaded = false;
  }

  @override
  Widget build(BuildContext context) {
    if (kReleaseMode || defaultTargetPlatform != TargetPlatform.android) {
      return const SizedBox.shrink();
    }
    if (ref.watch(selectedFortuneReadingProvider) != null) {
      return const SizedBox.shrink();
    }
    final allowed = ref.watch(
      adsGateProvider.select((gate) => gate.canRequestAds),
    );
    if (allowed != _wanted) {
      _wanted = allowed;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted) return;
        if (_wanted) {
          _ensure();
        } else {
          _clear();
        }
      });
    }
    final ad = _ad;
    if (!_loaded || ad == null) return const SizedBox.shrink();
    return Padding(
      padding: const EdgeInsets.fromLTRB(24, 12, 24, 8),
      child: Center(
        child: SizedBox(
          width: ad.size.width.toDouble(),
          height: ad.size.height.toDouble(),
          child: AdWidget(ad: ad),
        ),
      ),
    );
  }
}
