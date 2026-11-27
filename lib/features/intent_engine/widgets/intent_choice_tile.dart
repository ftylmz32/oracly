import 'package:flutter/material.dart';

import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/metal_frame_painter.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import '../copy/intent_copy.dart';
import '../models/user_intent.dart';
import 'intent_glyph.dart';

class IntentChoiceTile extends StatelessWidget {
  const IntentChoiceTile({
    super.key,
    required this.intent,
    required this.selected,
    required this.onTap,
  });

  final UserIntent intent;
  final bool selected;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return OraclyPressable(
      onTap: onTap,
      label: IntentCopy.label(intent),
      borderRadius: BorderRadius.circular(16),
      child: CustomPaint(
        foregroundPainter: MetalFramePainter(radius: 16, hot: selected),
        child: DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(16),
            gradient: LinearGradient(
              begin: Alignment.topCenter,
              end: Alignment.bottomCenter,
              colors: selected
                  ? const [Color(0xFF2C1A48), Color(0xFF1A102C)]
                  : const [Color(0xFF221838), Color(0xFF140E22)],
            ),
          ),
          child: Padding(
            padding: const EdgeInsets.fromLTRB(5, 8, 5, 7),
            child: LayoutBuilder(
              builder: (context, box) {
                final spoken = IntentCopy.label(intent);
                final base = ReadingTypography.metadata(
                  color: selected ? OraclyPalette.gleam : OraclyPalette.ink,
                );
                final fit = _fitSize(box.maxWidth, spoken, base);
                return Column(
                  mainAxisAlignment: MainAxisAlignment.center,
                  children: [
                    IntentGlyph(
                      intent: intent,
                      size: 26,
                      color: selected
                          ? OraclyPalette.gleam
                          : OraclyPalette.brightGold,
                    ),
                    const SizedBox(height: 6),
                    Text(
                      spoken,
                      textAlign: TextAlign.center,
                      maxLines: 3,
                      overflow: TextOverflow.ellipsis,
                      style: base.copyWith(
                        fontSize: fit,
                        height: 1.12,
                        letterSpacing: 0,
                        fontWeight: selected ? FontWeight.w700 : FontWeight.w600,
                      ),
                    ),
                  ],
                );
              },
            ),
          ),
        ),
      ),
    );
  }
}

double _fitSize(double width, String label, TextStyle base) {
  var size = 11.5;
  while (size > 9.5) {
    if (_widest(label, base.copyWith(fontSize: size, letterSpacing: 0)) <= width) {
      return size;
    }
    size -= 0.25;
  }
  return 9.5;
}

double _widest(String label, TextStyle style) {
  var widest = 0.0;
  for (final word in label.split(RegExp(r'\s+'))) {
    final width = _spanWidth(word, style);
    if (width > widest) widest = width;
  }
  return widest;
}

double _spanWidth(String text, TextStyle style) {
  final painter = TextPainter(
    text: TextSpan(text: text, style: style),
    textDirection: TextDirection.ltr,
    maxLines: 1,
  )..layout();
  final width = painter.width;
  painter.dispose();
  return width;
}
