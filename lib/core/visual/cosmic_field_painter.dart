import 'dart:math' as math;

import 'package:flutter/material.dart';

import 'oracly_palette.dart';

/// Static nebula and stars. No animation, no backdrop blur.
class CosmicField extends StatelessWidget {
  const CosmicField({super.key, this.child, this.opaque = true});

  final Widget? child;
  final bool opaque;

  @override
  Widget build(BuildContext context) {
    return RepaintBoundary(
      child: CustomPaint(
        painter: CosmicFieldPainter(opaque: opaque),
        child: child,
      ),
    );
  }
}

class CosmicFieldPainter extends CustomPainter {
  const CosmicFieldPainter({this.opaque = true});

  final bool opaque;

  static final List<Offset> _stars = List<Offset>.generate(48, (i) {
    final angle = i * 2.399;
    return Offset((math.sin(angle) * 0.5 + 0.5), (math.cos(angle * 1.7) * 0.5 + 0.5));
  });

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    if (opaque) {
      canvas.drawRect(
        rect,
        Paint()
          ..shader = const LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [
              Color(0xFF1A0C30),
              OraclyPalette.deepViolet,
              OraclyPalette.ground,
            ],
            stops: [0.0, 0.42, 1.0],
          ).createShader(rect),
      );
    }
    canvas.drawCircle(
      Offset(size.width * 0.2, size.height * 0.18),
      size.shortestSide * 0.55,
      Paint()
        ..shader = RadialGradient(
          colors: [
            OraclyPalette.nebula.withValues(alpha: 0.55),
            OraclyPalette.nebula.withValues(alpha: 0),
          ],
        ).createShader(
          Rect.fromCircle(
            center: Offset(size.width * 0.2, size.height * 0.18),
            radius: size.shortestSide * 0.55,
          ),
        ),
    );
    final star = Paint()..color = OraclyPalette.gleam;
    for (var i = 0; i < _stars.length; i++) {
      final p = _stars[i];
      star.color = OraclyPalette.gleam.withValues(alpha: 0.18 + (i % 5) * 0.08);
      canvas.drawCircle(
        Offset(p.dx * size.width, p.dy * size.height),
        i % 7 == 0 ? 1.15 : 0.55,
        star,
      );
    }
  }

  @override
  bool shouldRepaint(CosmicFieldPainter oldDelegate) =>
      oldDelegate.opaque != opaque;
}
