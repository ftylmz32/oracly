/// Debug-only fake store grant against the local QA verifier.
/// Production builds hide this widget. Never opens a real Play purchase.
library;

import 'dart:math';

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/api/api_endpoints.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'daily_ritual_allowance.dart';
import 'fortune_pack_http_server.dart';
import 'paid_fortune_create_mode.dart';

class QaFortunePackGrantButton extends ConsumerStatefulWidget {
  const QaFortunePackGrantButton({super.key});

  @override
  ConsumerState<QaFortunePackGrantButton> createState() =>
      _QaFortunePackGrantButtonState();
}

class _QaFortunePackGrantButtonState
    extends ConsumerState<QaFortunePackGrantButton> {
  var _busy = false;
  String? _note;

  Future<void> _grant() async {
    if (_busy || kReleaseMode) return;
    setState(() {
      _busy = true;
      _note = 'Sahte mağaza doğrulanıyor…';
    });
    try {
      final server = HttpFortunePackServer(
        verifyUrl: ApiEndpoints.fortunePackVerify,
        accountTagUrl: ApiEndpoints.fortunePackAccountTag,
        accessToken: () => ref.read(tokenManagerProvider).getAccessToken(),
      );
      final tag = await server.accountTag();
      final android = tag.androidTag?.trim() ?? '';
      if (android.length != 64) {
        setState(() => _note = 'Hesap etiketi alınamadı.');
        return;
      }
      final token =
          'qa-$android-${DateTime.now().microsecondsSinceEpoch}-${Random().nextInt(1 << 20)}';
      final result = await server.verify(
        platform: 'android',
        productId: 'app.oracly.fortune.single',
        purchaseToken: token,
      );
      if (!mounted) return;
      if (result.credited) {
        ref.invalidate(dailyRitualAllowanceProvider);
        ref.read(verifiedFortuneAccessProvider.notifier).state = null;
        setState(() => _note = '1 hak hesabına yazıldı.');
      } else {
        setState(
          () => _note =
              'Hak yazılmadı (${result.status}${result.reason == null ? '' : ': ${result.reason}'}).',
        );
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
    return Column(
      children: [
        OraclyPressable(
          onTap: _busy ? null : _grant,
          child: ConstrainedBox(
            constraints: const BoxConstraints(minHeight: 44),
            child: Center(
              child: Text(
                _busy ? 'Bekleniyor…' : 'QA: 1 hak ekle',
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
