/// Eight intentions in the reference panel. Home stays one quiet control.
library;

import 'package:flutter/material.dart';

import '../../../core/visual/metal_frame_painter.dart';
import '../models/user_intent.dart';
import 'intent_choice_panel.dart';

Future<void> openIntentChoices({
  required BuildContext context,
  required ValueChanged<UserIntent> onSelect,
}) {
  return showGeneralDialog<void>(
    context: context,
    barrierDismissible: true,
    barrierLabel: MaterialLocalizations.of(context).modalBarrierDismissLabel,
    barrierColor: const Color(0x66100618),
    pageBuilder: (context, animation, secondary) {
      final media = MediaQuery.of(context);
      return Align(
        alignment: Alignment.bottomCenter,
        child: Padding(
          padding: EdgeInsets.only(bottom: media.viewInsets.bottom),
          child: ClipRRect(
            borderRadius: const BorderRadius.vertical(top: Radius.circular(28)),
            child: DecoratedBox(
              decoration: const BoxDecoration(
                gradient: LinearGradient(
                  begin: Alignment.topCenter,
                  end: Alignment.bottomCenter,
                  colors: [Color(0xFF2A1846), Color(0xFF160C28), Color(0xFF0C0816)],
                ),
              ),
              child: CustomPaint(
                foregroundPainter: const MetalFramePainter(radius: 28),
                child: Material(
                  type: MaterialType.transparency,
                  child: SafeArea(
                    top: false,
                    child: Padding(
                      padding: const EdgeInsets.fromLTRB(14, 18, 14, 12),
                      child: IntentChoicePanel(onSelect: onSelect),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    },
  );
}
