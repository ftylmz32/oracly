import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'oracly_palette.dart';

/// Drawn crescent and rays. Not a Material icon.
class CrescentMark extends StatelessWidget {
  const CrescentMark({super.key, this.size = 32});

  final double size;

  @override
  Widget build(BuildContext context) {
    return RepaintBoundary(
      child: CustomPaint(
        size: Size.square(size),
        painter: const _CrescentPainter(),
      ),
    );
  }
}

class _CrescentPainter extends CustomPainter {
  const _CrescentPainter();

  @override
  void paint(Canvas canvas, Size size) {
    final center = Offset(size.width * 0.44, size.height * 0.52);
    final radius = size.shortestSide * 0.30;
    final moon = Path()..addOval(Rect.fromCircle(center: center, radius: radius));
    final bite = Path()
      ..addOval(
        Rect.fromCircle(
          center: center.translate(radius * 0.46, -radius * 0.06),
          radius: radius * 0.78,
        ),
      );
    final crescent = Path.combine(PathOperation.difference, moon, bite);
    final bounds = Rect.fromCircle(center: center, radius: radius);
    canvas.drawPath(
      crescent,
      Paint()
        ..shader = const LinearGradient(
          begin: Alignment.topLeft,
          end: Alignment.bottomRight,
          colors: [
            OraclyPalette.gleam,
            OraclyPalette.brightGold,
            OraclyPalette.shadowGold,
          ],
        ).createShader(bounds),
    );
    final ray = Paint()
      ..color = OraclyPalette.brightGold.withValues(alpha: 0.7)
      ..strokeWidth = 1
      ..strokeCap = StrokeCap.round;
    for (var i = 0; i < 5; i++) {
      final angle = -2.5 + i * 0.32;
      final dir = Offset(math.cos(angle), math.sin(angle));
      canvas.drawLine(
        center + dir * radius * 1.2,
        center + dir * radius * (1.55 + (i % 2) * 0.18),
        ray,
      );
    }
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
