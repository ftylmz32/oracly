/// Debug-only Google test rewarded ad. Proves the AdMob SDK path without
/// touching daily quota or Premium policy. Hidden in release.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../ads/services/ads_paid_event_log.dart';

const _androidTestRewarded = 'ca-app-pub-3940256099942544/5224354917';

class QaTestRewardedAdButton extends StatefulWidget {
  const QaTestRewardedAdButton({super.key});

  @override
  State<QaTestRewardedAdButton> createState() => _QaTestRewardedAdButtonState();
}

class _QaTestRewardedAdButtonState extends State<QaTestRewardedAdButton> {
  var _busy = false;
  String? _note;
  RewardedAd? _ad;

  @override
  void dispose() {
    _ad?.dispose();
    super.dispose();
  }

  Future<void> _show() async {
    if (_busy || kReleaseMode) return;
    setState(() {
      _busy = true;
      _note = 'Test reklamı yükleniyor…';
    });
    await MobileAds.instance.initialize();
    await RewardedAd.load(
      adUnitId: _androidTestRewarded,
      request: const AdRequest(),
      rewardedAdLoadCallback: RewardedAdLoadCallback(
        onAdLoaded: (ad) async {
          _ad = ad;
          ad.onPaidEvent = (paid, micros, precision, currency) {
            AdsPaidEventLog.record(
              placement: 'qa_test_rewarded',
              adUnitId: _androidTestRewarded,
              valueMicros: micros,
              precision: precision,
              currencyCode: currency,
            );
          };
          ad.fullScreenContentCallback = FullScreenContentCallback(
            onAdDismissedFullScreenContent: (dismissed) {
              dismissed.dispose();
              _ad = null;
              if (mounted) {
                setState(() {
                  _busy = false;
                  _note = 'Test reklamı kapandı. Kota değişmedi.';
                });
              }
            },
            onAdFailedToShowFullScreenContent: (failed, err) {
              failed.dispose();
              _ad = null;
              if (mounted) {
                setState(() {
                  _busy = false;
                  _note = 'Test reklamı gösterilemedi.';
                });
              }
            },
          );
          await ad.show(onUserEarnedReward: (ad, reward) {
            if (mounted) setState(() => _note = 'Test ödülü alındı (kota yok).');
          });
        },
        onAdFailedToLoad: (err) {
          if (!mounted) return;
          setState(() {
            _busy = false;
            _note = 'Test reklamı yüklenemedi: ${err.message}';
          });
        },
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    if (kReleaseMode) return const SizedBox.shrink();
    return Column(
      children: [
        OraclyPressable(
          onTap: _busy ? null : _show,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 44),
            child: Center(
              child: Text(
                _busy ? 'Bekleniyor…' : 'QA: Google test reklamı',
                style: ReadingTypography.sectionLabel(fontSize: 12),
              ),
            ),
          ),
        ),
        if (_note != null)
          Text(
            _note!,
            style: ReadingTypography.footnote(),
            textAlign: TextAlign.center,
          ),
      ],
    );
  }
}
