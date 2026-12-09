/// Coffee create refused for want of a spend source (no free right, no
/// fortune right, too little energy). With a live server balance the approved
/// energy screen opens once and this link reopens it; otherwise the existing
/// credit link stays.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../shared/widgets/oracly_quiet_link.dart';
import '../../reading_commerce/presentation/reading_credit_link.dart';
import 'energy_copy.dart';
import 'energy_providers.dart';
import 'energy_ritual_entry.dart';

class CoffeeEnergyCreditLink extends ConsumerStatefulWidget {
  const CoffeeEnergyCreditLink({super.key});

  @override
  ConsumerState<CoffeeEnergyCreditLink> createState() => _CoffeeEnergyCreditLinkState();
}

class _CoffeeEnergyCreditLinkState extends ConsumerState<CoffeeEnergyCreditLink> {
  var _opened = false;

  @override
  Widget build(BuildContext context) {
    final live = ref.watch(energyBalanceProvider).valueOrNull?.known == true;
    if (!live) return const ReadingCreditLink();
    if (!_opened) {
      _opened = true;
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) EnergyRitualEntry.open(context);
      });
    }
    return OraclyQuietLink(
      label: EnergyCopy.open,
      onTap: () => EnergyRitualEntry.open(context),
    );
  }
}
