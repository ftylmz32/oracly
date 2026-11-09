/// User-chosen rewarded ad for the daily free coffee/palm allowance.
/// No reward is kept until the server confirms the completion.
library;

import 'dart:async';
import 'dart:convert';
import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:google_mobile_ads/google_mobile_ads.dart';
import 'package:http/http.dart' as http;

import '../../../app/providers/app_providers.dart';
import '../../../core/api/api_endpoints.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../../ads/providers/ads_providers.dart';
import 'daily_ritual_allowance.dart';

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
    if (!ref.read(adsGateProvider).canRequestAds) {
      setState(() => _note = 'Reklam şu an açılamıyor.');
      return;
    }
    setState(() {
      _busy = true;
      _note = 'Reklam yükleniyor…';
    });
    await RewardedAd.load(
      adUnitId: _androidTestRewarded,
      request: const AdRequest(),
      rewardedAdLoadCallback: RewardedAdLoadCallback(
        onAdLoaded: (ad) async {
          _ad = ad;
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
          await ad.show(onUserEarnedReward: (_, __) {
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
    try {
      final token =
          (await ref.read(tokenManagerProvider).getAccessToken())?.trim() ?? '';
      final headers = <String, String>{'content-type': 'application/json'};
      if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
      final id =
          'qa-${DateTime.now().microsecondsSinceEpoch}-${Random().nextInt(1 << 20)}';
      final response = await http
          .post(
            Uri.parse(ApiEndpoints.ritualRewardedComplete),
            headers: headers,
            body: jsonEncode({'correlationId': id}),
          )
          .timeout(const Duration(seconds: 6));
      if (!mounted) return;
      if (response.statusCode == 200) {
        ref.invalidate(dailyRitualAllowanceProvider);
        setState(() => _note = 'Ödül sunucuda doğrulandı.');
      } else {
        setState(() => _note = 'Ödül doğrulanamadı. Hak yazılmadı.');
      }
    } catch (_) {
      if (mounted) setState(() => _note = 'Bağlantı yok. Hak yazılmadı.');
    } finally {
      if (mounted) setState(() => _busy = false);
    }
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
    final canAsk = ref.watch(adsGateProvider.select((g) => g.canRequestAds));
    return Column(
      children: [
        OraclyPressable(
          onTap: (!canAsk || _busy) ? null : _loadAndShow,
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
          Text(
            _note!,
            style: ReadingTypography.footnote(),
            textAlign: TextAlign.center,
          ),
      ],
    );
  }
}
