/// Premium OR gateway CTA - compact gold pill.
library;

import 'package:flutter/material.dart';

import '../../../core/visual/oracly_palette.dart';
import '../../../shared/widgets/oracly_pressable.dart';

class HomeReferenceOrFlagshipCta extends StatelessWidget {
  const HomeReferenceOrFlagshipCta({
    super.key,
    required this.label,
    required this.onTap,
  });

  final String label;
  final VoidCallback onTap;

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label: label,
      child: OraclyPressable(
        onTap: onTap,
        child: ConstrainedBox(
          constraints: const BoxConstraints(minWidth: 92, minHeight: 36),
          child: DecoratedBox(
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(18),
                color: const Color(0xE6140A24),
                border: Border.all(color: const Color(0xFFE8C872), width: 0.8),
              ),
              child: Padding(
                padding: const EdgeInsets.fromLTRB(12, 7, 13, 7),
                child: Row(
                  mainAxisSize: MainAxisSize.min,
                  children: [
                    const CustomPaint(
                      size: Size(15, 13),
                      painter: _SpeechMarkPainter(),
                    ),
                    const SizedBox(width: 7),
                    Text(
                      label,
                      maxLines: 1,
                      style: const TextStyle(
                        fontSize: 13,
                        fontWeight: FontWeight.w600,
                        letterSpacing: 0,
                        color: OraclyPalette.brightGold,
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        ),
    );
  }
}

class _SpeechMarkPainter extends CustomPainter {
  const _SpeechMarkPainter();

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = OraclyPalette.brightGold
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.15
      ..strokeJoin = StrokeJoin.round
      ..strokeCap = StrokeCap.round;
    final bubble = RRect.fromRectAndRadius(
      Rect.fromLTWH(0.6, 0.6, size.width - 1.2, size.height * 0.72),
      const Radius.circular(3.2),
    );
    final tail = Path()
      ..moveTo(size.width * 0.28, size.height * 0.68)
      ..lineTo(size.width * 0.22, size.height - 0.4)
      ..lineTo(size.width * 0.46, size.height * 0.68);
    canvas.drawRRect(bubble, paint);
    canvas.drawPath(tail, paint);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
