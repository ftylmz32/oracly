/// Deep Tarot entry gate (2026-11-11): an active Premium member enters by
/// membership; a non-member enters only while the SERVER holds a Deep Tarot
/// pass for them (preserved value of retired Gems); everyone else sees the
/// existing Premium access sheet — never a Gem screen. The server checks
/// membership / reserves the pass again before any reading is produced.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../premium/services/premium_access.dart';
import '../domain/models/tarot_spread.dart';
import 'deep_tarot_pass_provider.dart';
import 'tarot_economy.dart';

abstract final class TarotPremiumGate {
  TarotPremiumGate._();

  static Future<bool> allow(BuildContext context, TarotSpreadType spread) async {
    if (!TarotEconomy.requiresPremium(spread)) return true;
    if (PremiumAccess.ensure(context)) return true;
    int? passes;
    try {
      final status = ProviderScope.containerOf(context, listen: false)
          .read(deepTarotPassStatusProvider);
      passes = await status.refresh();
    } catch (_) {
      passes = null; // unknown → never assumed
    }
    if (!context.mounted) return false;
    if ((passes ?? 0) > 0) return true;
    PremiumAccess.prompt(context);
    return false;
  }
}
