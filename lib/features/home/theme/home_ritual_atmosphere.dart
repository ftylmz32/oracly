/// Home-only ritual wash. Layout-neutral. Does not restyle other chambers.
library;

import 'package:flutter/material.dart';

import '../../../core/universe/oracly_universe_layer.dart';
import '../../../core/universe/oracly_universe_state.dart';
import 'home_ritual_visuals.dart';

/// Resolves the active [OraclyRitualTime] and paints [HomeRitualWash].
class HomeRitualAtmosphere extends StatelessWidget {
  const HomeRitualAtmosphere({super.key});

  @override
  Widget build(BuildContext context) {
    final universe =
        OraclyUniverseScope.maybeOf(context) ?? OraclyUniverseState.current();
    return HomeRitualWash(visual: HomeRitualVisuals.of(universe.ritualTime));
  }
}

/// Static gradients over the shared cosmic base. No blur, no ticker.
class HomeRitualWash extends StatelessWidget {
  const HomeRitualWash({super.key, required this.visual});

  final HomeRitualVisual visual;

  @override
  Widget build(BuildContext context) {
    final nebula = (0.42 + visual.violetAlpha * 0.2).clamp(0.42, 0.62);
    return IgnorePointer(
      child: DecoratedBox(
        decoration: const BoxDecoration(
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [Color(0xFF10071E), Color(0xFF170B2C), Color(0xFF080610)],
            stops: [0.0, 0.46, 1.0],
          ),
        ),
        child: Stack(
          fit: StackFit.expand,
          children: [
            DecoratedBox(
              decoration: BoxDecoration(
                gradient: RadialGradient(
                  center: const Alignment(-0.72, -0.78),
                  radius: 0.72,
                  colors: [
                    const Color(0xFF542080).withValues(alpha: nebula),
                    const Color(0x00542080),
                  ],
                ),
              ),
            ),
            DecoratedBox(
              decoration: BoxDecoration(
                gradient: RadialGradient(
                  center: const Alignment(0.78, 0.15),
                  radius: 0.55,
                  colors: [
                    const Color(0xFF702997).withValues(alpha: nebula * 0.55),
                    const Color(0x00702997),
                  ],
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
