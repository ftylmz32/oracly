/// Framing of the approved Luna portrait for the note. The file is unchanged.
library;

import 'package:flutter/material.dart';

import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/oracly_chrome.dart';
import '../../../shared/widgets/oracly_asset_image.dart';

class FortunePackLunaPortrait extends StatelessWidget {
  const FortunePackLunaPortrait({super.key});

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      height: 232,
      child: ShaderMask(
        blendMode: BlendMode.dstIn,
        shaderCallback: (rect) {
          return const LinearGradient(
            begin: Alignment.topCenter,
            end: Alignment.bottomCenter,
            colors: [
              Color(0xFFFFFFFF),
              Color(0xFFFFFFFF),
              Color(0x00FFFFFF),
            ],
            stops: [0.0, 0.68, 1.0],
          ).createShader(rect);
        },
        child: OraclyAssetImage(
          assetPath: AppAssets.lunaPortraitHero,
          fit: BoxFit.cover,
          alignment: const Alignment(0, -0.56),
          fallback: ColoredBox(
            color: OraclyChrome.violet.withValues(alpha: 0.16),
            child: Icon(
              Icons.auto_awesome_rounded,
              color: OraclyChrome.goldLight.withValues(alpha: 0.75),
            ),
          ),
        ),
      ),
    );
  }
}
