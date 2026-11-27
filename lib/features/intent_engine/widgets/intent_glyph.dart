import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../../core/visual/oracly_palette.dart';
import '../models/user_intent.dart';

/// Line symbols for the eight intentions. Not Material icons.
class IntentGlyph extends StatelessWidget {
  const IntentGlyph({
    super.key,
    required this.intent,
    this.size = 22,
    this.color = OraclyPalette.brightGold,
  });

  final UserIntent intent;
  final double size;
  final Color color;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      size: Size.square(size),
      painter: _GlyphPainter(intent, color),
    );
  }
}

class _GlyphPainter extends CustomPainter {
  const _GlyphPainter(this.intent, this.color);

  final UserIntent intent;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.stroke
      ..strokeWidth = (size.shortestSide * 0.062).clamp(1.35, 1.7)
      ..strokeCap = StrokeCap.round
      ..strokeJoin = StrokeJoin.round;
    final c = Offset(size.width / 2, size.height / 2);
    final r = size.shortestSide * 0.36;
    switch (intent) {
      case UserIntent.love:
        _heart(canvas, c, r, paint);
      case UserIntent.peace:
        _petals(canvas, c, r, paint);
      case UserIntent.future:
        _spark(canvas, c, r, paint);
      case UserIntent.direction:
        _compass(canvas, c, r, paint);
      case UserIntent.selfDiscovery:
        _figure(canvas, c, r, paint);
      case UserIntent.beginning:
        _sunrise(canvas, c, r, paint);
      case UserIntent.dreams:
        _moon(canvas, c, r, paint);
      case UserIntent.open:
        canvas.drawCircle(c, r * 0.85, paint);
        canvas.drawCircle(c, r * 0.28, paint..style = PaintingStyle.fill);
    }
  }

  void _heart(Canvas canvas, Offset c, double r, Paint paint) {
    final path = Path()
      ..moveTo(c.dx, c.dy + r * 0.85)
      ..cubicTo(c.dx - r * 1.5, c.dy + r * 0.1, c.dx - r * 0.9, c.dy - r, c.dx, c.dy - r * 0.25)
      ..cubicTo(c.dx + r * 0.9, c.dy - r, c.dx + r * 1.5, c.dy + r * 0.1, c.dx, c.dy + r * 0.85);
    canvas.drawPath(path, paint);
  }

  void _petals(Canvas canvas, Offset c, double r, Paint paint) {
    for (var i = 0; i < 3; i++) {
      canvas.save();
      canvas.translate(c.dx, c.dy);
      canvas.rotate(-math.pi / 2 + i * (math.pi * 2 / 3));
      canvas.drawOval(
        Rect.fromCenter(center: Offset(r * 0.35, 0), width: r * 0.85, height: r * 0.42),
        paint,
      );
      canvas.restore();
    }
  }

  void _spark(Canvas canvas, Offset c, double r, Paint paint) {
    for (var i = 0; i < 8; i++) {
      final a = i * math.pi / 4;
      final d = Offset(math.cos(a), math.sin(a));
      final reach = i.isEven ? r : r * 0.55;
      canvas.drawLine(c + d * r * 0.2, c + d * reach, paint);
    }
    canvas.drawCircle(c, 1.2, paint..style = PaintingStyle.fill);
    paint.style = PaintingStyle.stroke;
  }

  void _compass(Canvas canvas, Offset c, double r, Paint paint) {
    canvas.drawCircle(c, r, paint);
    final needle = Path()
      ..moveTo(c.dx, c.dy - r * 0.72)
      ..lineTo(c.dx + r * 0.22, c.dy)
      ..lineTo(c.dx, c.dy + r * 0.72)
      ..lineTo(c.dx - r * 0.22, c.dy)
      ..close();
    canvas.drawPath(needle, Paint()..color = color);
  }

  void _figure(Canvas canvas, Offset c, double r, Paint paint) {
    canvas.drawCircle(c.translate(0, -r * 0.55), r * 0.32, paint);
    canvas.drawArc(
      Rect.fromCenter(center: c.translate(0, r * 0.45), width: r * 1.3, height: r * 1.1),
      math.pi, math.pi, false, paint,
    );
  }

  void _sunrise(Canvas canvas, Offset c, double r, Paint paint) {
    canvas.drawLine(c.translate(-r, r * 0.35), c.translate(r, r * 0.35), paint);
    canvas.drawArc(
      Rect.fromCircle(center: c.translate(0, r * 0.35), radius: r * 0.62),
      math.pi, math.pi, false, paint,
    );
    canvas.drawLine(c.translate(0, -r * 0.15), c.translate(0, -r * 0.85), paint);
  }

  void _moon(Canvas canvas, Offset c, double r, Paint paint) {
    final moon = Path()..addOval(Rect.fromCircle(center: c, radius: r * 0.75));
    final bite = Path()
      ..addOval(Rect.fromCircle(center: c.translate(r * 0.35, -r * 0.05), radius: r * 0.58));
    canvas.drawPath(Path.combine(PathOperation.difference, moon, bite), paint..style = PaintingStyle.fill);
    paint.style = PaintingStyle.stroke;
  }

  @override
  bool shouldRepaint(_GlyphPainter oldDelegate) =>
      oldDelegate.intent != intent || oldDelegate.color != color;
}
