/// Small gold crown for the Home Premium pill.
library;

import 'package:flutter/material.dart';

class HomeHeaderCrown extends StatelessWidget {
  const HomeHeaderCrown({super.key, required this.color, this.size = 16});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return CustomPaint(
      size: Size(size, size),
      painter: _CrownPainter(color),
    );
  }
}

class _CrownPainter extends CustomPainter {
  const _CrownPainter(this.color);

  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = color
      ..style = PaintingStyle.fill;
    final w = size.width;
    final h = size.height;
    final path = Path()
      ..moveTo(w * 0.08, h * 0.78)
      ..lineTo(w * 0.16, h * 0.38)
      ..lineTo(w * 0.34, h * 0.58)
      ..lineTo(w * 0.50, h * 0.18)
      ..lineTo(w * 0.66, h * 0.58)
      ..lineTo(w * 0.84, h * 0.38)
      ..lineTo(w * 0.92, h * 0.78)
      ..close();
    canvas.drawPath(path, paint);
  }

  @override
  bool shouldRepaint(covariant _CrownPainter old) => old.color != color;
}
