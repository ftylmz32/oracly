import 'package:flutter/material.dart';

import 'oracly_palette.dart';

/// Cinzel is the wordmark only. It has no Cyrillic.
/// Cormorant is for display titles. Reading text stays the theme sans.
abstract final class OraclyDisplayType {
  static const brand = 'Cinzel';
  static const serif = 'CormorantGaramond';

  static TextStyle wordmark({double size = 18}) => _serif(
        size: size,
        axis: 600,
        height: 1,
        tracking: 2.2,
        color: OraclyPalette.brightGold,
        family: brand,
      );

  static TextStyle luna({double size = 26}) => _serif(
        size: size,
        axis: 700,
        height: 0.92,
        tracking: 0,
        color: OraclyPalette.brightGold,
      );

  static TextStyle section({double size = 16}) => _serif(
        size: size,
        axis: 600,
        height: 1.05,
        tracking: 0,
        color: OraclyPalette.brightGold,
      );

  static TextStyle cardTitle({double size = 16}) => _serif(
        size: size,
        axis: 700,
        height: 1.05,
        tracking: 0,
        color: OraclyPalette.brightGold,
      );

  static TextStyle _serif({
    required double size,
    required double axis,
    required double height,
    required double tracking,
    required Color color,
    String family = serif,
  }) {
    return TextStyle(
      fontFamily: family,
      fontSize: size,
      height: height,
      letterSpacing: tracking,
      color: color,
      fontVariations: [FontVariation('wght', axis)],
    );
  }
}
