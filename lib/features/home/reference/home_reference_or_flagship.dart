/// Flagship OR CTA - canonical /chat only.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/modules/oracly_feature_id.dart';
import '../../../core/modules/oracly_feature_navigation.dart';
import '../../../shared/widgets/oracly_asset_image.dart';
import '../../../shared/widgets/oracly_pressable.dart';
import 'home_reference_or_flagship_copy.dart';
import 'home_reference_or_flagship_cta.dart';
import 'home_living_sweep.dart';
import 'home_reference_tokens.dart';

class HomeReferenceOrFlagship extends StatelessWidget {
  const HomeReferenceOrFlagship({super.key, this.height = 132});

  final double height;

  static String get title => OraclyL10n.t('home.or_flagship.title');
  static String get body => OraclyL10n.t('home.or_flagship.body');
  static String get cta => OraclyL10n.t('home.or_flagship.cta');

  void _open(BuildContext context) =>
      OraclyFeatureNavigation.open(context, OraclyFeatureId.aiChat);

  @override
  Widget build(BuildContext context) {
    return Semantics(
      button: true,
      label: '$title. $body. $cta',
      child: OraclyPressable(
        onTap: () => _open(context),
        borderRadius: HomeReferenceTokens.orGuideRadius,
        child: SizedBox(
          height: height,
          child: DecoratedBox(
            decoration: BoxDecoration(
              borderRadius: HomeReferenceTokens.orGuideRadius,
              border: Border.all(
                color: const Color(0xFFE8C872),
                width: 1,
              ),
              boxShadow: const [
                BoxShadow(
                  color: Color(0x55D69A43),
                  blurRadius: 8,
                  spreadRadius: -3,
                ),
              ],
            ),
            child: Padding(
              padding: const EdgeInsets.all(1.1),
              child: ClipRRect(
          borderRadius: HomeReferenceTokens.orGuideRadius,
          child: Stack(
            fit: StackFit.expand,
            children: [
              RepaintBoundary(
                child: OraclyAssetImage(
                  assetPath: AppAssets.lunaWelcomeMoon,
                  fit: BoxFit.cover,
                  alignment: const Alignment(0.28, -0.02),
                  cacheCapPx: 960,
                  fallback: const ColoredBox(color: Color(0xFF140A28)),
                ),
              ),
              DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.centerLeft,
                    end: Alignment.centerRight,
                    colors: const [
                      Color(0xD0140A24),
                      Color(0x40140A24),
                      Color(0x00000000),
                    ],
                    stops: const [0.0, 0.16, 0.38],
                  ),
                ),
              ),
              DecoratedBox(
                decoration: BoxDecoration(
                  gradient: LinearGradient(
                    begin: Alignment.topCenter,
                    end: Alignment.bottomCenter,
                    colors: [
                      Colors.transparent,
                      Colors.transparent,
                      OraclyChrome.midnight.withValues(alpha: 0.18),
                    ],
                    stops: const [0.0, 0.72, 1.0],
                  ),
                ),
              ),
              const HomeLivingSweep(seed: 11, intensity: 0.07),
              Padding(
                padding: const EdgeInsets.fromLTRB(14, 12, 12, 10),
                child: OraclyA11y.chromeTextScale(
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      HomeReferenceOrFlagshipCopy(title: title),
                      const Spacer(),
                      Align(
                        alignment: Alignment.centerRight,
                        child: ExcludeSemantics(
                          child: HomeReferenceOrFlagshipCta(
                            label: cta,
                            onTap: () => _open(context),
                          ),
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ],
          ),
        ),
            ),
          ),
        ),
      ),
    );
  }
}
