import 'package:flutter/material.dart';

import 'oracly_palette.dart';

class OraclyStarRule extends StatelessWidget {
  const OraclyStarRule({super.key, this.width = 72});

  final double width;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: width,
      height: 10,
      child: CustomPaint(painter: const _StarRulePainter()),
    );
  }
}

class _StarRulePainter extends CustomPainter {
  const _StarRulePainter();

  @override
  void paint(Canvas canvas, Size size) {
    final paint = Paint()
      ..color = OraclyPalette.brightGold
      ..strokeWidth = 0.7
      ..strokeCap = StrokeCap.round;
    final y = size.height / 2;
    canvas.drawLine(Offset(0, y), Offset(size.width * 0.36, y), paint);
    canvas.drawLine(Offset(size.width * 0.64, y), Offset(size.width, y), paint);
    final c = Offset(size.width / 2, y);
    final star = Path()
      ..moveTo(c.dx, c.dy - 3.4)
      ..lineTo(c.dx + 1.05, c.dy - 1.05)
      ..lineTo(c.dx + 3.4, c.dy)
      ..lineTo(c.dx + 1.05, c.dy + 1.05)
      ..lineTo(c.dx, c.dy + 3.4)
      ..lineTo(c.dx - 1.05, c.dy + 1.05)
      ..lineTo(c.dx - 3.4, c.dy)
      ..lineTo(c.dx - 1.05, c.dy - 1.05)
      ..close();
    canvas.drawPath(star, Paint()..color = OraclyPalette.gleam);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
