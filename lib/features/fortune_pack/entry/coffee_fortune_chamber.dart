/// Coffee opens Luna, then the pack chamber, then the existing photos.
/// Purchase stays closed until a store price exists.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';
import 'coffee_pack_store.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../coffee/coffee_v2/presentation/coffee_v2_entry_gate.dart';
import 'daily_ritual_allowance.dart';
import 'free_reading_rewarded_button.dart';
import 'qa_fortune_pack_grant_button.dart';
import 'qa_test_rewarded_ad_button.dart';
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

class _CoffeeFortuneChamberState extends ConsumerState<CoffeeFortuneChamber> {
  late _CoffeeFortuneStep _step = widget.operationId == null
      ? _CoffeeFortuneStep.luna
      : _CoffeeFortuneStep.photos;

  @override
  Widget build(BuildContext context) {
    final allowance = ref.watch(dailyRitualAllowanceProvider).asData?.value;
    final coffeeSpent =
        allowance?.confirmed == true && (allowance?.coffeeRemaining ?? 0) <= 0;
    final freeReady =
        allowance == null ||
        !allowance.confirmed ||
        ((allowance.coffeeRemaining ?? 0) > 0 && allowance.rewardsReady);
    return switch (_step) {
      _CoffeeFortuneStep.luna => FortunePackLunaNoteScreen(
        onContinue: () => setState(() => _step = _CoffeeFortuneStep.packs),
      ),
      _CoffeeFortuneStep.packs => CoffeePackStore(
        onPaidContinue: () => setState(() => _step = _CoffeeFortuneStep.photos),
        flagEnabled: true,
        footer: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            const DailyRitualAllowanceLine(kind: 'coffee'),
            const FreeReadingRewardedButton(),
            if (!kReleaseMode) const QaTestRewardedAdButton(),
            if (!kReleaseMode) const QaFortunePackGrantButton(),
            if (coffeePhotoChamberReachable() && !coffeeSpent && freeReady)
              FortunePackGoldButton(
                label: 'Fotoğrafa geç',
                onTap: () => setState(() => _step = _CoffeeFortuneStep.photos),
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
