/// Reference home atmosphere — delegates to canonical cosmic background.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/oracly_cosmic_background.dart';
import '../../../core/visual/cosmic_field_painter.dart';

class HomeReferenceBackground extends StatelessWidget {
  const HomeReferenceBackground({
    super.key,
    required this.child,
    this.homeAtmosphere = false,
  });

  final Widget child;

  /// Extra violet radial — Home page only (other screens keep base cosmic).
  final bool homeAtmosphere;

  @override
  Widget build(BuildContext context) {
    final light = Theme.of(context).brightness == Brightness.light;
    if (light || !homeAtmosphere) {
      return OraclyCosmicBackground(
        showDust: !homeAtmosphere,
        child: child,
      );
    }
    // One cosmic stack only — atmosphere radial lives inside the same tree.
    return OraclyCosmicBackground(
      showDust: false,
      child: Stack(
        fit: StackFit.expand,
        children: [
          const IgnorePointer(child: CosmicField(opaque: false)),
          child,
        ],
      ),
    );
  }
}
