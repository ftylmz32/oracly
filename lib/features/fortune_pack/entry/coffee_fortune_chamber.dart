/// Coffee opens Luna, then the pack chamber, then the existing photos.
/// Purchase stays closed until a store price exists.
library;

import 'dart:async';

import 'package:flutter/material.dart';
import 'coffee_pack_store.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../coffee/coffee_v2/presentation/coffee_v2_entry_gate.dart';
import '../../coffee/coffee_v3/controllers/coffee_v3_flow_controller.dart';
import '../../coffee/coffee_v3/models/coffee_v3_submission_record.dart';
import '../../coffee/coffee_v3/providers/coffee_v3_providers.dart';
import '../energy/energy_providers.dart';
import 'coffee_energy_lobby_screen.dart';
import '../free_access/free_fortune_access_entry.dart';
import 'daily_ritual_allowance.dart';
import '../../reading_operation/models/reading_operation_status.dart';
import 'fortune_pack_entry_provider.dart';
import 'paid_fortune_create_mode.dart';
import '../offer/fortune_pack_gold_button.dart';
import '../offer/fortune_pack_luna_note_screen.dart';

class CoffeeFortuneChamber extends ConsumerStatefulWidget {
  const CoffeeFortuneChamber({super.key, this.operationId});

  final String? operationId;

  @override
  ConsumerState<CoffeeFortuneChamber> createState() =>
      _CoffeeFortuneChamberState();
}

enum _CoffeeFortuneStep { luna, packs, photos }

/// The existing photo chamber stays on this route.
/// Purchase buttons stay closed until a store price exists.
bool coffeePhotoChamberReachable() => true;

/// A Coffee V3 operation already bound on this device that is still owed to
/// the person: in flight, or its result not yet acknowledged. It is recovered
/// on entry instead of behind the new-reading allowance, which may already
/// show the next Turkey day. A settled failure (upload data released, no
/// result pending) stays on the lobby, where a new reading acknowledges it.
bool coffeeV3RecoveryOwed(CoffeeV3SubmissionRecord? record) =>
    record != null &&
    record.isActive &&
    (record.resultPendingAcknowledgement || record.hasAnyAsset);

/// The recovered operation has been handed off ("Yeni fincan"): nothing is
/// bound and no result is on screen. A recovery entry never passed the
/// free-reading gate, so it must not continue into a new capture.
bool coffeeV3RecoveryHandedOff({
  required bool available,
  required bool booted,
  required bool recordActive,
  required bool hasReading,
}) => available && booted && !recordActive && !hasReading;

class _CoffeeFortuneChamberState extends ConsumerState<CoffeeFortuneChamber> {
  late _CoffeeFortuneStep _step;
  ProviderSubscription<CoffeeV3FlowController>? _recovery;

  Object? _paidChoice;
  late final _choice = ref.read(selectedFortuneReadingProvider.notifier);
  @override
  void initState() {
    super.initState();
    final recovering = widget.operationId == null && _localV3RecoveryOwed();
    _step = widget.operationId != null || recovering
        ? _CoffeeFortuneStep.photos
        : _CoffeeFortuneStep.luna;
    if (recovering) _watchRecoveryHandoff();
    Future.microtask(() {
      if (mounted) _choice.state = null;
    });
  }

  /// After a recovery entry, "Yeni fincan" returns to the fortune rights,
  /// where the free photo step follows today's server allowance.
  void _watchRecoveryHandoff() {
    try {
      _recovery = ref.listenManual<CoffeeV3FlowController>(
        coffeeV3FlowControllerProvider,
        (_, controller) {
          final done = coffeeV3RecoveryHandedOff(
            available: controller.available,
            booted: controller.booted,
            recordActive: controller.available && controller.record.isActive,
            hasReading: controller.reading != null,
          );
          if (!done || !mounted) return;
          _recovery?.close();
          _recovery = null;
          setState(() => _step = _energyLive ? _CoffeeFortuneStep.luna : _CoffeeFortuneStep.packs);
        },
      );
    } catch (_) {
      // Controller unavailable: the photo step keeps its own recovery.
    }
  }

  /// Play QA energy spend: the server picks first free, weekly free, a fortune
  /// right or energy at create, so no pack or allowance step comes first.
  bool get _energyLive => ref.read(energyBalanceProvider).valueOrNull?.known == true;

  /// Local read only: no server call, nothing spent or re-sent.
  bool _localV3RecoveryOwed() {
    try {
      return coffeeV3RecoveryOwed(
        ref.read(coffeeV3SubmissionStoreProvider).load(),
      );
    } catch (_) {
      // Owner/storage unavailable: keep the normal entry.
      return false;
    }
  }

  @override
  void dispose() {
    _recovery?.close();
    final choice = _paidChoice;
    Future.microtask(() {
      if (choice != null && identical(_choice.state, choice)) {
        _choice.state = null;
      }
    });
    super.dispose();
  }

  /// A new reading never reopens a Coffee V3 operation that already failed:
  /// that settled failure is acknowledged first (no server call, nothing
  /// re-sent), then the photo step opens on a clean draft.
  Future<void> _openNewReadingPhotos() async {
    if (widget.operationId == null) {
      try {
        await ref
            .read(coffeeV3FlowControllerProvider)
            .releaseSettledFailureForNewReading();
      } catch (_) {
        // Owner/storage unavailable: the photo step keeps its own recovery.
      }
    }
    if (!mounted) return;
    setState(() => _step = _CoffeeFortuneStep.photos);
  }

  @override
  Widget build(BuildContext context) {
    // Only today's server answer counts: while it loads, after a network
    // failure, or once the Turkey day has turned, the free photo step stays
    // closed. A bound reading is recovered on entry, not through this gate.
    final allowance = ref.watch(dailyRitualAllowanceProvider).today;
    final coffeeSpent =
        allowance?.confirmed == true && (allowance?.coffeeRemaining ?? 0) <= 0;
    final freeReady =
        allowance != null &&
        allowance.confirmed &&
        (allowance.coffeeRemaining ?? 0) > 0 &&
        allowance.rewardsReadyFor('coffee');
    // One photo step for both entries: "Fotoğrafa geç" and the lobby's
    // "Ücretsiz falı aç". Opening it spends nothing.
    final photosOpen = coffeePhotoChamberReachable() && !coffeeSpent && freeReady;
    void openPhotos() {
      if (!mounted) return;
      ref.read(selectedFortuneReadingProvider.notifier).state = null;
      unawaited(_openNewReadingPhotos());
    }

    final hasLegacyRight = fortuneSelectionCovers(
      ref.watch(selectedFortuneReadingProvider),
      readingType: ReadingType.coffee,
      accountId: ref.watch(fortunePackEntryBindingProvider).accountId,
    );

    return switch (_step) {
      _CoffeeFortuneStep.luna => FortunePackLunaNoteScreen(
        onContinue: () => setState(() => _step = _CoffeeFortuneStep.packs),
      ),
      _CoffeeFortuneStep.packs => energyLiveBuild()
          ? CoffeeEnergyLobbyScreen(
              onStartReading: openPhotos,
              freeReady: photosOpen,
              hasLegacyRight: hasLegacyRight,
            )
          : CoffeePackStore(
        onPaidContinue: () {
          _paidChoice = _choice.state;
          setState(() => _step = _CoffeeFortuneStep.photos);
        },
        flagEnabled: true,
        footer: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const DailyRitualAllowanceLine(kind: 'coffee'),
            FreeFortuneAccessEntry(
              kind: 'coffee',
              paidReading: fortuneSelectionCovers(
                ref.watch(selectedFortuneReadingProvider),
                readingType: ReadingType.coffee,
                accountId: ref.watch(fortunePackEntryBindingProvider).accountId,
              ),
              onReadingOpen: photosOpen ? openPhotos : null,
            ),
            if (photosOpen)
              FortunePackGoldButton(
                label: 'Fotoğrafa geç',
                onTap: openPhotos,
              ),
          ],
        ),
      ),
      _CoffeeFortuneStep.photos => CoffeeV2EntryGate(
        operationId: widget.operationId,
      ),
    };
  }
}
