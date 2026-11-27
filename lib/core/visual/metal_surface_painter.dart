import 'package:flutter/material.dart';

/// Smooth gold metal. No hairlines and no dark lower band.
class MetalSurfacePainter extends CustomPainter {
  const MetalSurfacePainter({this.enabled = true});

  final bool enabled;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final shape = RRect.fromRectAndRadius(
      rect.deflate(1),
      Radius.circular(size.height / 2),
    );
    if (enabled) {
      canvas.drawRRect(
        shape.inflate(1.5),
        Paint()
          ..color = const Color(0x44E8B15A)
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 3.5),
      );
    }
    canvas.drawRRect(
      shape,
      Paint()
        ..shader = LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: enabled
              ? const [
                  Color(0xFFFFECC0),
                  Color(0xFFFFE0A2),
                  Color(0xFFF6C56A),
                  Color(0xFFE8A84A),
                  Color(0xFFE2A24A),
                  Color(0xFFF3C56A),
                ]
              : const [
                  Color(0xFF8A7350),
                  Color(0xFF6A5438),
                  Color(0xFF8A7350),
                ],
          stops: enabled ? const [0.0, 0.16, 0.38, 0.62, 0.82, 1.0] : null,
        ).createShader(rect),
    );
    canvas.drawRRect(
      shape,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = 1.1
        ..shader = const LinearGradient(
          begin: Alignment.topCenter,
          end: Alignment.bottomCenter,
          colors: [Color(0xFFFFF6DE), Color(0xFFE0A04A)],
        ).createShader(rect),
    );
  }

  @override
  bool shouldRepaint(MetalSurfacePainter oldDelegate) =>
      oldDelegate.enabled != enabled;
}
