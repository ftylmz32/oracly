/// Gold ring: a verified balance against one coffee reading. Unknown → empty ring.
library;

import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import 'energy_balance.dart';
import 'energy_copy.dart';

class EnergyGauge extends StatelessWidget {
  const EnergyGauge({super.key, required this.balance, required this.diameter});

  final EnergyBalance balance;
  final double diameter;

  @override
  Widget build(BuildContext context) {
    final value = balance.verified;
    final fill = value == null ? 0.0 : (value / EnergyRules.coffeeCost).clamp(0.0, 1.0);
    return Semantics(
      container: true,
      label: value == null ? EnergyCopy.gaugeUnknown : EnergyCopy.gauge(value),
      excludeSemantics: true,
      child: SizedBox.square(
        dimension: diameter,
        child: CustomPaint(
          painter: _RingPainter(fill: fill),
          child: Padding(
            padding: EdgeInsets.all(diameter * 0.16),
            child: FittedBox(
              fit: BoxFit.scaleDown,
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  const Icon(Icons.bolt_rounded, color: AppColors.goldLight),
                  Text.rich(
                    TextSpan(
                      text: value == null ? '—' : '$value',
                      style: ReadingTypography.display(color: AppColors.ivory),
                      children: [
                        TextSpan(
                          text: ' / ${EnergyRules.coffeeCost}',
                          style: ReadingTypography.title(color: AppColors.ivory),
                        ),
                      ],
                    ),
                  ),
                  Text(EnergyCopy.unit, style: ReadingTypography.secondary(color: AppColors.ivory)),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _RingPainter extends CustomPainter {
  const _RingPainter({required this.fill});

  final double fill;

  @override
  void paint(Canvas canvas, Size size) {
    final stroke = size.width * 0.07;
    final rect = Offset.zero & size;
    final ring = rect.deflate(stroke / 2);
    canvas.drawCircle(
      rect.center,
      size.width / 2 - stroke,
      Paint()..color = AppColors.nearBlack.withValues(alpha: 0.72),
    );
    canvas.drawArc(
      ring,
      0,
      math.pi * 2,
      false,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = stroke
        ..color = AppColors.goldLight.withValues(alpha: 0.22),
    );
    if (fill <= 0) return;
    canvas.drawArc(
      ring,
      -math.pi / 2,
      math.pi * 2 * fill,
      false,
      Paint()
        ..style = PaintingStyle.stroke
        ..strokeWidth = stroke
        ..strokeCap = StrokeCap.round
        ..color = AppColors.goldLight,
    );
  }

  @override
  bool shouldRepaint(_RingPainter oldDelegate) => oldDelegate.fill != fill;
}
