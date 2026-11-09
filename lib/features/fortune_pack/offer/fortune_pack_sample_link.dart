/// Opens the marked sample. It does not start payment.
library;

import 'package:flutter/material.dart';

import '../../../core/theme/reading_typography.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'fortune_pack_luna_note_screen.dart';
import 'fortune_pack_offer_copy.dart';

class FortunePackSampleLink extends StatelessWidget {
  const FortunePackSampleLink({super.key, this.atmosphere, this.label, this.onOpen});

  final Gradient? atmosphere;
  final String? label;
  final VoidCallback? onOpen;

  @override
  Widget build(BuildContext context) {
    final text = label ?? FortunePackOfferCopy.sampleLink;
    return Semantics(
      button: true,
      label: text,
      child: OraclyPressable(
        onTap: () {
          final open = onOpen;
          if (open != null) {
            open();
            return;
          }
          Navigator.of(context).push(
            MaterialPageRoute<void>(
              builder: (_) => FortunePackLunaNoteScreen(atmosphere: atmosphere),
            ),
          );
        },
        child: ConstrainedBox(
          constraints: const BoxConstraints(minHeight: 48),
          child: Align(
            alignment: label == null ? Alignment.center : Alignment.centerLeft,
            child: Text(
              text,
              textAlign: label == null ? TextAlign.center : TextAlign.start,
              style: ReadingTypography.sectionLabel(fontSize: 13),
            ),
          ),
        ),
      ),
    );
  }
}
