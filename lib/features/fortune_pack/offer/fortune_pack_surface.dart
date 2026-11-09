/// Dark violet glass for fortune packs. Gold stays on the edge.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';
import '../../../core/design_system/oracly_chrome.dart';

class FortunePackSurface extends StatelessWidget {
  const FortunePackSurface({
    super.key,
    required this.child,
    this.featured = false,
    this.padding = const EdgeInsets.all(12),
  });

  final Widget child;
  final bool featured;
  final EdgeInsetsGeometry padding;

  @override
  Widget build(BuildContext context) {
    final radius = OraclyChrome.cardRadius;
    final edge = featured ? AppColors.goldLight : AppColors.gold.withValues(alpha: 0.38);
    return DecoratedBox(
      decoration: BoxDecoration(
        borderRadius: radius,
        boxShadow: [
          BoxShadow(
            color: AppColors.nearBlack.withValues(alpha: 0.62),
            blurRadius: 18,
            offset: const Offset(0, 10),
          ),
          BoxShadow(
            color: AppColors.primaryPurple.withValues(alpha: featured ? 0.28 : 0.16),
            blurRadius: 20,
            spreadRadius: -8,
          ),
          if (featured) ...[
            BoxShadow(
              color: AppColors.goldLight.withValues(alpha: 0.72),
              blurRadius: 18,
            ),
            BoxShadow(
              color: AppColors.gold.withValues(alpha: 0.4),
              blurRadius: 32,
            ),
          ],
        ],
      ),
      child: DecoratedBox(
        decoration: BoxDecoration(
          borderRadius: radius,
          border: Border.all(color: edge, width: featured ? 1.6 : 0.8),
          gradient: LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [
              Color.alphaBlend(
                AppColors.purpleDark.withValues(alpha: 0.42),
                AppColors.royalViolet,
              ),
              AppColors.chamberViolet,
              AppColors.nearBlack,
            ],
          ),
        ),
        child: ClipRRect(
          borderRadius: radius,
          child: Stack(
            children: [
              Positioned(
                top: 0,
                left: 0,
                right: 0,
                height: featured ? 28 : 18,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    gradient: LinearGradient(
                      begin: Alignment.topCenter,
                      end: Alignment.bottomCenter,
                      colors: [
                        (featured ? AppColors.goldLight : AppColors.ivory).withValues(alpha: featured ? 0.12 : 0.05),
                        AppColors.nearBlack.withValues(alpha: 0),
                      ],
                    ),
                  ),
                ),
              ),
              Padding(padding: padding, child: child),
            ],
          ),
        ),
      ),
    );
  }
}
