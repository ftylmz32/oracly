/// TAROT V2 — deck confirm; Deep Tarot is gated on active Premium here.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../../app/providers/app_providers.dart';
import '../../../../core/first_session/first_session_intent.dart';
import '../../../../core/navigation/oracly_navigation_service.dart';
import '../../economy/tarot_premium_gate.dart';
import '../../first_session/tarot_first_reading.dart';
import '../../../companion/services/first_reading_or_deepen.dart';
import '../../shared/tarot_scope.dart';
import '../widgets/deck_selection/deck_selection_data.dart';
import '../widgets/deck_selection/deck_selection_premium_gate.dart';

abstract final class DeckSelectionStart {
  DeckSelectionStart._();

  static Future<bool> confirm({
    required BuildContext context,
    required WidgetRef ref,
    required String deckId,
    bool openShuffleRoute = true,
  }) async {
    var stage = 'gate';
    try {
      final chosen = TarotDeckCatalogue.decks
          .where((d) => d.id == deckId)
          .firstOrNull;
      if (chosen == null ||
          !TarotDeckCatalogue.isSelectable(deckId) ||
          !DeckSelectionPremiumGate.allow(context, chosen)) {
        return false;
      }
      final scope = TarotScope.maybeOf(context);
      if (scope == null) {
        throw StateError(
          'TarotScope missing at deck confirm — route was opened outside '
          'the nested TarotModuleNavigator (check daily-card / bridge push)',
        );
      }
      // Flow controller is authoritative after applySpread / user selection.
      // Do not let a stale selectedSpreadProvider override a free single-card
      // ritual into a paid multi-card spread.
      final spreadType = scope.flow.spread;
      ref.read(selectedSpreadProvider.notifier).state = spreadType.label;
      // Deep Tarot is a Premium privilege (no Gem price, no Gem confirm);
      // the server re-checks the membership before producing the reading.
      stage = 'premium';
      if (!await TarotPremiumGate.allow(context, spreadType) || !context.mounted) {
        return false;
      }
      stage = 'analytics';
      ref
          .read(analyticsServiceProvider)
          .logTarotStarted(spreadType: spreadType.name);

      stage = 'selectDeck';
      ref.read(selectedDeckProvider.notifier).state = deckId;
      await ref.read(tarotServiceProvider).selectDeck(deckId);
      if (!context.mounted) return false;

      stage = 'beginSession';
      await scope.reading.beginSession(
        spread: spreadType,
        deckId: deckId,
        intention: scope.flow.intention,
      );
      stage = 'advanceToShuffle';
      await scope.reading.advanceToShuffle();
      if (!context.mounted) return false;

      // First-session single card: capture OR deepen eligibility, then consume
      // the pending Home CTA intent (intent is gone by reading result time).
      if (spreadType == TarotFirstReading.spread) {
        stage = 'firstSession';
        final storage = ref.read(localStorageProvider);
        if (FirstSessionIntent.isPending(storage)) {
          final sessionId = scope.reading.session?.id;
          if (sessionId != null) {
            await FirstReadingOrDeepen.markEligible(storage, sessionId);
          }
          await FirstSessionIntent.consumePendingFirstReading(storage);
          ref.read(firstReadingPendingProvider.notifier).state = false;
        }
      }
      if (!context.mounted) return false;

      if (openShuffleRoute) {
        stage = 'openShuffle';
        OraclyNavigationService.openShuffle(context);
      }
      return true;
    } catch (e, st) {
      debugPrint('[DeckSelectionStart] failed at stage=$stage: $e\n$st');
      rethrow;
    }
  }
}