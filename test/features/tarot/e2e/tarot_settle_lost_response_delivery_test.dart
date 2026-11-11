/// WAVE 1.5 — the server settled (debited) a Tarot reading but the success
/// response never reached the client. Retrying the SAME reading must reach
/// the server's idempotent settle (same operation id → replay, no second
/// debit) and complete, even though the wallet now shows 0 gems.
/// A new / different reading with too few gems must still be refused.
///
/// Production-faithful wiring: real TarotReadingCharge →
/// PaidAiOperationCoordinator → GemWalletService → GemWalletGateway, against
/// FakeGemAuthority (mirrors backend: replay checked before balance).
/// REAL PROVIDER CALLS = 0.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/data/datasources/local_storage.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/ai/production/ai_outcome.dart';
import 'package:oracly_new/features/gems/data/gem_wallet_store.dart';
import 'package:oracly_new/features/gems/data/paid_ai_operation_store.dart';
import 'package:oracly_new/features/gems/economy/gem_economy.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_gateway.dart';
import 'package:oracly_new/features/gems/services/gem_wallet_service.dart';
import 'package:oracly_new/features/gems/services/paid_ai_operation_id.dart';
import 'package:oracly_new/features/reading_operation/services/reading_operation_gateway.dart';
import 'package:oracly_new/features/tarot/domain/models/reading_session.dart';
import 'package:oracly_new/features/tarot/domain/models/tarot_spread.dart';
import 'package:oracly_new/features/tarot/economy/tarot_economy.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_charge.dart';
import 'package:oracly_new/features/tarot/economy/tarot_reading_completion.dart';
import 'package:oracly_new/features/tarot/narrative/live/narrative_tarot_live_interpreter.dart';
import 'package:oracly_new/features/tarot/presentation/widgets/ai_reading/ai_reading_content.dart';
import 'package:oracly_new/features/tarot/services/tarot_interpretation_service.dart';
import 'package:oracly_new/features/tarot/services/tarot_reading_load_path.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../../../support/fake_gem_authority.dart';
import '../narrative_history/tarot_4c_test_support.dart';
import '../narrative_live/phase6f1_billing_boundary_test.dart'
    show threeContrastSession;
import '../narrative_live/phase6f_live_support.dart';

/// Transport in front of the server: the server fully processes every
/// request; only the client-side delivery of one settle response can be lost.
class _LossyTransport {
  _LossyTransport(this.server);

  final FakeGemAuthority server;
  bool loseNextSettleResponse = false;
  bool dropNextSettleRequest = false;
  final Map<String, int> settlePosts = <String, int>{};
  int debits = 0;

  Future<ReadingOperationWire?> send(
    String method,
    String path,
    Map<String, Object>? body,
  ) async {
    final isSettle =
        path.startsWith('/v1/gems/tarot/') && path.endsWith('/settle');
    if (isSettle && dropNextSettleRequest) {
      dropNextSettleRequest = false;
      return null; // never reached the server: no debit happened
    }
    final wire = await server.send(method, path, body);
    if (!isSettle) return wire;
    final op = path.split('/')[4];
    settlePosts[op] = (settlePosts[op] ?? 0) + 1;
    final data = wire?.json?['data'];
    if (wire?.statusCode == 200 && data is Map && data['idempotent'] == false) {
      debits += 1;
    }
    if (loseNextSettleResponse) {
      loseNextSettleResponse = false;
      return null; // server debited; the response never arrived
    }
    return wire;
  }

  int postsFor(String sessionId) =>
      settlePosts[PaidAiOperationId.fromExisting('tarot', sessionId)] ?? 0;
}

class _World {
  _World._(this.storage, this.server, this.transport, this.wallet, this.charge);

  final LocalStorage storage;
  final FakeGemAuthority server;
  final _LossyTransport transport;
  final GemWalletService wallet;
  final TarotReadingCharge charge;
  late final Phase4cHarness harness = Phase4cHarness(storage);

  static Future<_World> create({required int gems, bool premium = true}) async {
    SharedPreferences.setMockInitialValues({});
    OraclyL10n.bind('en');
    final storage = LocalStorage(await SharedPreferences.getInstance());
    return onStorage(storage, gems: gems, premium: premium);
  }

  /// A second account/device: own server balance, same local storage.
  static Future<_World> onStorage(
    LocalStorage storage, {
    required int gems,
    bool premium = true,
  }) async {
    final server = FakeGemAuthority(balance: gems);
    final transport = _LossyTransport(server);
    final wallet = GemWalletService(
      GemWalletStore(storage),
      gateway: GemWalletGateway(transport.send),
    );
    await wallet.refresh();
    return _World._(
      storage,
      server,
      transport,
      wallet,
      TarotReadingCharge(wallet, storage, premiumActive: () => premium),
    );
  }

  TarotInterpretationService interpretation(ScriptedNarrativeAi ai) =>
      TarotInterpretationService(
        narrativeInterpreter: NarrativeTarotLiveInterpreter(
          ai: ai,
          historyLoader: harness.loader(),
          cache: CountingInterpretationCache(),
          clock: () => DateTime.utc(2026, 10, 4, 20),
        ),
        allowLocalFallback: false,
      );

  /// Production load path (same entry the reading screen uses).
  Future<AiReadingContent?> open(
    ReadingSession session,
    TarotInterpretationService interp,
  ) =>
      TarotReadingLoadPath.resolve(
        session: session,
        charge: charge,
        completion: TarotReadingCompletion(
          charge: charge,
          interpretation: interp,
        ),
        generate: () => interp.generateContent(session, language: 'en'),
        shouldCommit: () => true,
      );
}

ScriptedNarrativeAi _ai([int replies = 3]) => ScriptedNarrativeAi([
      for (var i = 0; i < replies; i++)
        AiOutcome.success(cloneSolThreeForEmptySession()),
    ]);

/// 2026-11-10: Deep Tarot is an active-Premium privilege and nothing is
/// priced in Gems. New readings never send a Tarot settle, so the "lost
/// settle response" hazard this file used to pin cannot occur any more.
/// Each former guard is kept below as its new-contract equivalent.
const _seed = 20;

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  test('precondition: no Tarot spread has a Gem price', () {
    expect(TarotEconomy.costFor(TarotSpreadType.threeCard), isNull);
    expect(TarotEconomy.requiresPremium(TarotSpreadType.threeCard), isTrue);
    expect(GemEconomy.surfaced, isFalse);
  });

  test('Premium Deep Tarot: delivered with NO settle request and NO debit '
      '(the lost-settle-response hazard is gone)', () async {
    final w = await _World.create(gems: _seed);
    final session = threeContrastSession(id: 'wave15_premium');
    w.transport.loseNextSettleResponse = true; // would only bite a settle
    final result = await w.open(session, w.interpretation(_ai()));
    expect(result, isNotNull);
    expect(result!.deliveryKind, TarotReadingDeliveryKind.interpretation);
    expect(w.transport.postsFor(session.id), 0);
    expect(w.transport.debits, 0);
    expect(w.server.balance, _seed);
    expect(w.charge.alreadyCharged(session.id), isFalse);
  });

  group('guards', () {
    test('A. NEW Deep Tarot by a non-member: refused, no settle, no provider',
        () async {
      final w = await _World.create(gems: 500, premium: false);
      final session = threeContrastSession(id: 'wave15_new_non_member');
      final ai = _ai();

      final result = await w.open(session, w.interpretation(ai));

      expect(result, isNull);
      expect(ai.callCount, 0);
      expect(w.transport.postsFor(session.id), 0);
      expect(w.transport.debits, 0);
      expect(w.server.balance, 500, reason: 'Gems never buy Deep Tarot');
    });

    test('C. reopening the same Premium reading never debits anything',
        () async {
      final w = await _World.create(gems: _seed * 3);
      final session = threeContrastSession(id: 'wave15_reopen');
      final first = await w.open(session, w.interpretation(_ai()));
      final retry = await w.open(session, w.interpretation(_ai()));
      final again = await w.open(session, w.interpretation(_ai()));

      expect(first, isNotNull);
      expect(retry, isNotNull);
      expect(again, isNotNull);
      expect(w.transport.debits, 0);
      expect(w.transport.postsFor(session.id), 0);
      expect(w.server.balance, _seed * 3);
    });

    test('D. normal Premium path: delivered, no Gem record, no settle',
        () async {
      final w = await _World.create(gems: _seed);
      final session = threeContrastSession(id: 'wave15_normal');

      final result = await w.open(session, w.interpretation(_ai()));

      expect(result, isNotNull);
      expect(w.charge.alreadyCharged(session.id), isFalse);
      expect(w.transport.postsFor(session.id), 0);
      expect(w.transport.debits, 0);
      expect(w.server.balance, _seed);
    });

    test('CASE 2. a non-settled record left by an older build does not open '
        'Deep Tarot for a non-member: no reading, no debit, no provider call',
        () async {
      final w = await _World.create(gems: _seed, premium: false);
      final session = threeContrastSession(id: 'wave15_legacy_abandoned');
      final ai = _ai();
      final retry = await w.open(session, w.interpretation(ai));

      expect(retry, isNull);
      expect(ai.callCount, 0);
      expect(w.transport.postsFor(session.id), 0);
      expect(w.transport.debits, 0);
      expect(w.server.balance, _seed);
      expect(w.charge.alreadyCharged(session.id), isFalse);
    });

    test('provider failure before delivery: no record, no settle, no charge',
        () async {
      final w = await _World.create(gems: _seed);
      final session = threeContrastSession(id: 'wave15_provider_fail');
      final completion = TarotReadingCompletion(
        charge: w.charge,
        interpretation: w.interpretation(_ai()),
      );

      final result = await completion.complete(
        session,
        load: () async => throw StateError('provider down'),
      );

      expect(result, isNull);
      expect(w.transport.postsFor(session.id), 0);
      expect(w.transport.debits, 0);
      expect(w.server.balance, _seed);
      expect(
        PaidAiOperationStore(w.storage)
            .byId(PaidAiOperationId.fromExisting('tarot', session.id)),
        isNull,
      );
    });

    test('a delivered Premium reading is final: reopening never refunds or '
        'debits', () async {
      final w = await _World.create(gems: _seed);
      final session = threeContrastSession(id: 'wave15_final');
      expect(await w.open(session, w.interpretation(_ai())), isNotNull);

      final reopened = await w.open(session, w.interpretation(_ai()));
      await w.wallet.refresh();

      expect(reopened, isNotNull);
      expect(w.transport.postsFor(session.id), 0);
      expect(w.transport.debits, 0);
      expect(w.server.balance, _seed);
      expect(w.wallet.balance, _seed);
    });

    test('E. a DIFFERENT reading by a non-member stays refused', () async {
      final w = await _World.create(gems: _seed, premium: false);
      final other = threeContrastSession(id: 'wave15_other_reading');

      final result = await w.open(other, w.interpretation(_ai()));

      expect(result, isNull);
      expect(w.transport.postsFor(other.id), 0);
      expect(w.charge.alreadyCharged(other.id), isFalse);
      expect(w.transport.debits, 0);
    });

    test("F. owner isolation: user-a's Premium reading never opens for a "
        'non-member user-b on the same device', () async {
      final a = await _World.create(gems: _seed);
      final session = threeContrastSession(id: 'wave15_owner_a');
      expect(await a.open(session, a.interpretation(_ai())), isNotNull);

      final b = await _World.onStorage(a.storage, gems: 0, premium: false);
      final bAi = _ai();
      final asB = await b.open(session, b.interpretation(bAi));

      expect(asB, isNull, reason: 'user-b is not a Premium member');
      expect(bAi.callCount, 0, reason: 'refused before any provider call');
      expect(b.charge.alreadyCharged(session.id), isFalse);
      expect(b.transport.debits, 0);
      expect(a.transport.debits, 0);
    });
  });
}
