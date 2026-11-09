/// Dark chamber for the fortune-pack screens. Tokens stay in the brand palette.
library;

import 'package:flutter/material.dart';

import '../../../core/design_system/app_colors.dart';

abstract final class FortunePackChamber {
  FortunePackChamber._();

  static const LinearGradient background = LinearGradient(
    begin: Alignment.topCenter,
    end: Alignment.bottomCenter,
    colors: [
      AppColors.nearBlack,
      AppColors.chamberViolet,
      AppColors.midnightNavy,
      AppColors.nearBlack,
    ],
    stops: [0, 0.28, 0.62, 1],
  );
}
