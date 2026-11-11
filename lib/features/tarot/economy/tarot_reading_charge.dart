/// Tarot reading access + legacy charge record. Since 2026-11-10 nothing is
/// priced in Gems: Deep Tarot (more than one card) requires active Premium,
/// verified again by the server. The Gem journal below stays inert (cost 0)
/// so readings recorded by older builds keep their recovery semantics.
library;

// ignore_for_file: prefer_initializing_formals

import '../../../core/data/datasources/local_storage.dart';
import '../../../core/services/analytics_service.dart';
import '../../gems/copy/gems_copy.dart';
import '../../gems/models/paid_ai_operation.dart';
import '../../gems/services/gem_wallet_service.dart';
import '../../gems/services/paid_ai_operation_coordinator.dart';
import '../../gems/services/paid_ai_operation_id.dart';
import '../domain/models/tarot_spread.dart';
import 'tarot_economy.dart';

class TarotReadingCharge {
  TarotReadingCharge(
    GemWalletService wallet,
    LocalStorage storage, {
    AnalyticsService? analytics,
    bool Function()? premiumActive,
    bool Function()? passAvailable,
  }) : _ops = PaidAiOperationCoordinator(wallet: wallet, storage: storage),
       _analytics = analytics,
       _premiumActive = premiumActive,
       _passAvailable = passAvailable;

  static const _key = 'tarot_gem_charged_sessions';

  final PaidAiOperationCoordinator _ops;
  final AnalyticsService? _analytics;

  /// Active-Premium check for Deep Tarot. Absent → not Premium (fail closed).
  final bool Function()? _premiumActive;

  /// The server holds a Deep Tarot pass for this account (last known count).
  /// Only lets the client TRY; the server reserves the pass or refuses.
  final bool Function()? _passAvailable;

  String _opId(String sessionId) =>
      PaidAiOperationId.fromExisting('tarot', sessionId);

  bool alreadyCharged(String sessionId) {
    final id = _opId(sessionId);
    return _ops.store.byId(id)?.status == PaidAiOperationStatus.settled;
  }

  /// May this reading be produced? The one-card reading always; Deep Tarot
  /// only for an active Premium member (or a reading an older build already
  /// paid for). Never a Gem balance check any more.
  bool canAfford(TarotSpreadType spread, {required String sessionId}) {
    if (alreadyCharged(sessionId)) return true;
    if (!TarotEconomy.requiresPremium(spread)) return true;
    if (_premiumActive?.call() ?? false) return true;
    return _passAvailable?.call() ?? false;
  }

  /// Same-reading recovery when the wallet can no longer afford [sessionId]:
  /// a payment record for THIS reading exists but is not settled locally
  /// (e.g. the settle response was lost, then the attempt was abandoned).
  /// Replays the server's idempotent settle for the same operation id. Never
  /// grants locally — true only when the server confirms the settlement.
  Future<bool> recoverSettlement(
    String sessionId, {
    required TarotSpreadType spread,
  }) async {
    final cost = TarotEconomy.costFor(spread);
    if (cost == null || cost <= 0) return false;
    final op = _ops.store.byId(_opId(sessionId));
    if (op == null || op.feature != PaidAiFeature.tarot || !op.isBillable) {
      return false;
    }
    try {
      return await _ops.settle(op);
    } catch (_) {
      return false;
    }
  }

  /// Provider produced usable content — persist before settle for resume.
  Future<void> markProviderOk(
    String sessionId, {
    required TarotSpreadType spread,
  }) async {
    final cost = TarotEconomy.costFor(spread);
    if (cost == null || cost <= 0) return;
    final op = await _ops.begin(
      feature: PaidAiFeature.tarot,
      ledgerKey: _key,
      reason: GemsCopy.reasonTarot,
      cost: cost,
      existingId: sessionId,
    );
    await _ops.markProviderOk(op.id);
  }

  /// Cancel without charge when content was never delivered.
  Future<void> abandon(
    String sessionId, {
    required TarotSpreadType spread,
  }) async {
    final cost = TarotEconomy.costFor(spread);
    if (cost == null || cost <= 0) return;
    final id = _opId(sessionId);
    await _ops.abandon(id);
  }

  /// No [spread] → listed paid price (tests and explicit paid settle).
  Future<bool> commit(String sessionId, {TarotSpreadType? spread}) async {
    final cost = spread == null
        ? TarotEconomy.readingCost
        : TarotEconomy.costFor(spread);
    final firstCharge = !alreadyCharged(sessionId);
    final op = await _ops.begin(
      feature: PaidAiFeature.tarot,
      ledgerKey: _key,
      reason: GemsCopy.reasonTarot,
      cost: cost,
      existingId: sessionId,
    );
    final ok = await _ops.completeAfterProvider(op);
    if (ok && firstCharge && cost != null && cost > 0 && op.isBillable) {
      _analytics?.logGemPurchaseSuccess(reason: 'tarot');
    }
    return ok;
  }
}
