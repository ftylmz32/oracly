/// Gold-lit glass used by the free-reading lobby.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/theme/app_spacing.dart';

class FreeFortuneFrame extends StatelessWidget {
  const FreeFortuneFrame({
    super.key,
    required this.child,
    this.highlighted = false,
    this.glass = false,
    this.backdrop,
    this.backdropAlignment = Alignment.center,
    this.backdropFit = BoxFit.contain,
    this.backdropScale = 1,
    this.padding = const EdgeInsets.all(AppSpacing.s16),
  });

  final Widget child;
  final bool highlighted;
  final bool glass;
  final String? backdrop;
  final Alignment backdropAlignment;
  final BoxFit backdropFit;
  final double backdropScale;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    final gold = AppColors.goldLight.withValues(alpha: highlighted ? 0.95 : 0.62);
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: BorderRadius.circular(AppSpacing.s20),
        border: Border.all(color: gold, width: highlighted ? 2.2 : 1),
        boxShadow: [
          BoxShadow(
            color: AppColors.gold.withValues(alpha: highlighted ? 0.9 : 0.2),
            blurRadius: highlighted ? 28 : 14,
            spreadRadius: highlighted ? 2 : -4,
          ),
        ],
      ),
      child: ClipRRect(
        borderRadius: BorderRadius.circular(AppSpacing.s20),
        child: Stack(
          children: [
            if (backdrop != null)
              Positioned.fill(
                child: Transform.scale(
                  scale: backdropScale,
                  alignment: backdropAlignment,
                  child: Image.asset(
                    backdrop!,
                    fit: backdropFit,
                    alignment: backdropAlignment,
                  ),
                ),
              ),
            Positioned.fill(
              child: DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: backdrop == null
                        ? [
                            AppColors.royalViolet.withValues(
                              alpha: glass ? 0.55 : 0.82,
                            ),
                            AppColors.nearBlack.withValues(alpha: glass ? 0.62 : 0.9),
                          ]
                        : [
                            AppColors.nearBlack.withValues(alpha: 0.28),
                            AppColors.nearBlack.withValues(alpha: 0.02),
                          ],
                  ),
                ),
              ),
            ),
            Padding(padding: padding, child: child),
          ],
        ),
      ),
    );
  }
}
