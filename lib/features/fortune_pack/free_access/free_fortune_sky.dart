/// Reference night sky. The cup, hand, moon and clouds stay in the image.
library;

import 'package:flutter/material.dart';

import '../../../core/constants/app_assets.dart';
import '../../../core/design_system/app_colors.dart';

class FreeFortuneSky extends StatelessWidget {
  const FreeFortuneSky({super.key});

  @override
  Widget build(BuildContext context) {
    return IgnorePointer(
      child: Image.asset(
        AppAssets.freeFortuneSky,
        fit: BoxFit.cover,
        alignment: const Alignment(0, -0.25),
        semanticLabel: 'Altın ay ışığı ve mor bulutlar',
        errorBuilder: (context, error, stackTrace) =>
            const ColoredBox(color: AppColors.nearBlack),
      ),
    );
  }
}
