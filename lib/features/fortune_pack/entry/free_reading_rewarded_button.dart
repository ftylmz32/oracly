/// User-chosen rewarded ad for the daily free coffee/palm allowance.
/// No reward is kept until the server confirms the completion.
library;

import 'dart:async';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../ads/providers/ads_providers.dart';
import '../../ads/services/ads_paid_event_log.dart';
import 'daily_ritual_allowance.dart';
import 'free_reading_reward_confirm.dart';

const _androidTestRewarded = 'ca-app-pub-3940256099942544/5224354917';

class FreeReadingRewardedButton extends ConsumerStatefulWidget {
  const FreeReadingRewardedButton({super.key});

  @override
  ConsumerState<FreeReadingRewardedButton> createState() =>
      _FreeReadingRewardedButtonState();
}

class _FreeReadingRewardedButtonState
    extends ConsumerState<FreeReadingRewardedButton> {
  RewardedAd? _ad;
  var _busy = false;
  String? _note;

  @override
  void dispose() {
    _ad?.dispose();
    super.dispose();
  }

  Future<void> _loadAndShow() async {
    if (_busy || kReleaseMode) return;
    setState(() {
      _busy = true;
      _note = 'Reklam hazırlanıyor…';
    });
    final gate = ref.read(adsGateProvider);
    if (!gate.canRequestAds) {
      final status = await gate.prepare(userInitiated: true);
      if (!mounted) return;
      if (!ref.read(adsGateProvider).canRequestAds) {
        setState(() {
          _busy = false;
          _note = 'Reklam şu an açılamıyor (${status.name}).';
        });
        return;
      }
    }
    setState(() => _note = 'Reklam yükleniyor…');
    await RewardedAd.load(
      adUnitId: _androidTestRewarded,
      request: const AdRequest(),
      rewardedAdLoadCallback: RewardedAdLoadCallback(
        onAdLoaded: (ad) async {
          _ad = ad;
          ad.onPaidEvent = (paid, micros, precision, currency) {
            AdsPaidEventLog.record(
              placement: 'free_reading_rewarded',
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
              if (mounted) setState(() => _busy = false);
            },
            onAdFailedToShowFullScreenContent: (failed, _) {
              failed.dispose();
              _ad = null;
              if (mounted) {
                setState(() {
                  _busy = false;
                  _note = 'Reklam gösterilemedi. Hak değişmedi.';
                });
              }
            },
          );
          await ad.show(onUserEarnedReward: (ad, reward) {
            unawaited(_confirm());
          });
        },
        onAdFailedToLoad: (_) {
          if (!mounted) return;
          setState(() {
            _busy = false;
            _note = 'Reklam yüklenemedi. Günlük hak tüketilmedi.';
          });
        },
      ),
    );
  }

  Future<void> _confirm() async {
    final ok = await confirmFreeReadingReward(
      accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
    );
    if (!mounted) return;
    setState(() {
      _busy = false;
      _note = ok
          ? 'Ödül sunucuda doğrulandı.'
          : 'Ödül doğrulanamadı. Hak yazılmadı.';
    });
    if (ok) ref.invalidate(dailyRitualAllowanceProvider);
  }

  @override
  Widget build(BuildContext context) {
    if (kReleaseMode) return const SizedBox.shrink();
    final allowance = ref.watch(dailyRitualAllowanceProvider).asData?.value;
    if (allowance == null ||
        !allowance.confirmed ||
        allowance.rewardAds <= 0 ||
        allowance.rewardsReady) {
      return const SizedBox.shrink();
    }
    return Column(
      children: [
        OraclyPressable(
          onTap: _busy ? null : _loadAndShow,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 48),
            child: Center(
              child: Text(
                _busy ? 'Bekleniyor…' : 'Ödüllü reklamı izle',
                style: ReadingTypography.sectionLabel(fontSize: 13),
              ),
            ),
          ),
        ),
        if (_note != null)
          Text(_note!, style: ReadingTypography.footnote(), textAlign: TextAlign.center),
      ],
    );
  }
}
