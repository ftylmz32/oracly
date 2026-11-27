import 'package:flutter/material.dart';

import 'oracly_palette.dart';

/// Stroke that gathers light at the corners, not evenly around the rim.
class MetalFramePainter extends CustomPainter {
  const MetalFramePainter({this.radius = 18, this.hot = false});

  final double radius;
  final bool hot;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final shape = RRect.fromRectAndRadius(rect.deflate(1.2), Radius.circular(radius));
    if (hot) {
      canvas.drawRRect(
        shape.inflate(1.4),
        Paint()
          ..style = PaintingStyle.stroke
          ..strokeWidth = 2.4
          ..color = OraclyPalette.warmGold.withValues(alpha: 0.22)
          ..maskFilter = const MaskFilter.blur(BlurStyle.normal, 2.4),
      );
    }
    canvas.drawRRect(
      shape,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = hot ? 1.5 : 1
        ..shader = SweepGradient(
          colors: hot
              ? const [
                  OraclyPalette.gleam,
                  OraclyPalette.warmGold,
                  OraclyPalette.nebula,
                  OraclyPalette.shadowGold,
                  OraclyPalette.brightGold,
                  OraclyPalette.gleam,
                ]
              : const [
                  OraclyPalette.brightGold,
                  OraclyPalette.shadowGold,
                  OraclyPalette.nebula,
                  OraclyPalette.warmGold,
                  OraclyPalette.brightGold,
                ],
        ).createShader(rect),
    );
  }

  @override
  bool shouldRepaint(MetalFramePainter oldDelegate) =>
      oldDelegate.hot != hot || oldDelegate.radius != radius;
}
