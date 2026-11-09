/// Night violet light, mist, and a few still stars. No animation loop.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';

class FortunePackAtmosphere extends StatelessWidget {
  const FortunePackAtmosphere({super.key, this.stars = true});

  /// Edge stars stay on the sales chamber. Long reading copy leaves them off.
  final bool stars;

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: Stack(
        fit: StackFit.expand,
        children: [
          const _Wash(Alignment(0, -0.95), 0.72, AppColors.primaryPurple, 0.5),
          const _Wash(Alignment(-0.15, 0.2), 0.8, AppColors.purpleDark, 0.32),
          const _Wash(Alignment(0.7, 0.55), 0.45, AppColors.royalViolet, 0.7),
          const _Wash(Alignment.center, 1.15, AppColors.nearBlack, 0.55, edge: true),
          if (stars) const CustomPaint(painter: _FortunePackStars()),
        ],
      ),
    );
  }
}

class _Wash extends StatelessWidget {
  const _Wash(this.center, this.radius, this.color, this.alpha, {this.edge = false});

  final Alignment center;
  final double radius;
  final Color color;
  final double alpha;
  final bool edge;

  @override
  Widget build(BuildContext context) {
    final ink = color.withValues(alpha: alpha);
    final clear = AppColors.nearBlack.withValues(alpha: 0);
    return DecoratedBox(
      decoration: BoxDecoration(
        gradient: RadialGradient(
          center: center,
          radius: radius,
          colors: edge ? [clear, ink] : [ink, clear],
        ),
      ),
    );
  }
}

class _FortunePackStars extends CustomPainter {
  const _FortunePackStars();

  static const _points = <Offset>[
    Offset(0.05, 0.1),
    Offset(0.95, 0.12),
    Offset(0.04, 0.42),
    Offset(0.96, 0.5),
    Offset(0.08, 0.82),
    Offset(0.93, 0.86),
  ];

  @override
  void paint(Canvas canvas, Size size) {
    final gold = Paint()..color = AppColors.goldLight.withValues(alpha: 0.7);
    for (final point in _points) {
      final center = Offset(point.dx * size.width, point.dy * size.height);
      canvas.drawCircle(center, 1.2, gold);
    }
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}
