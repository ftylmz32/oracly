/// Coffee opens Luna, then the pack chamber, then the existing photos.
/// Purchase stays closed until a store price exists.
library;

import 'package:flutter/foundation.dart';
import 'package:flutter/material.dart';

import '../../coffee/coffee_v2/presentation/coffee_v2_entry_gate.dart';
import '../offer/fortune_pack_gold_button.dart';
import '../offer/fortune_pack_luna_note_screen.dart';
import '../offer/fortune_pack_offer.dart';
import '../offer/fortune_pack_offer_screen.dart';

class CoffeeFortuneChamber extends StatefulWidget {
  const CoffeeFortuneChamber({super.key, this.operationId});

  final String? operationId;

  @override
  State<CoffeeFortuneChamber> createState() => _CoffeeFortuneChamberState();
}

enum _CoffeeFortuneStep { luna, packs, photos }

/// Local QA may open the existing photo chamber.
/// A release build does not, so this door cannot start a free fortune.
bool coffeePhotoPreviewContinue({required bool debugPreview}) => debugPreview;

class _CoffeeFortuneChamberState extends State<CoffeeFortuneChamber> {
  late _CoffeeFortuneStep _step =
      widget.operationId == null ? _CoffeeFortuneStep.luna : _CoffeeFortuneStep.photos;

  @override
  Widget build(BuildContext context) {
    return switch (_step) {
      _CoffeeFortuneStep.luna => FortunePackLunaNoteScreen(
          onContinue: () => setState(() => _step = _CoffeeFortuneStep.packs),
        ),
      _CoffeeFortuneStep.packs => FortunePackOfferScreen(
          flagEnabled: true,
          offers: FortunePackOfferCatalog.preview(),
          footer: coffeePhotoPreviewContinue(debugPreview: kDebugMode)
              ? FortunePackGoldButton(
                  label: 'Fotoğrafa geç',
                  onTap: () => setState(() => _step = _CoffeeFortuneStep.photos),
                )
              : null,
        ),
      _CoffeeFortuneStep.photos => CoffeeV2EntryGate(operationId: widget.operationId),
    };
  }
}
