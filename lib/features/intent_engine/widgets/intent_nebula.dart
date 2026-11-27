import 'package:flutter/material.dart';

/// Local violet wash behind the home intention crescent.
class IntentNebulaPainter extends CustomPainter {
  const IntentNebulaPainter();

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    canvas.drawRect(rect, Paint()..color = const Color(0xFF1A0C2E));
    canvas.drawCircle(
      Offset(size.width * 0.16, size.height * 0.5),
      size.height * 0.72,
      Paint()
        ..shader = const RadialGradient(
          colors: [Color(0xFF542080), Color(0x00542080)],
        ).createShader(
          Rect.fromCircle(
            center: Offset(size.width * 0.16, size.height * 0.5),
            radius: size.height * 0.72,
          ),
        ),
    );
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
