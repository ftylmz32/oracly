/// Discovery band. Full width keeps the approved row. A larger text scale
/// scrolls instead of clipping or shrinking the labels.
library;

import 'package:flutter/material.dart';

import '../../../core/accessibility/oracly_a11y.dart';
import '../../../core/navigation/universe/universe_map_sheet.dart';
import '../../../core/theme/app_colors.dart';
import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../core/visual/oracly_star_rule.dart';
import '../../../shared/widgets/oracly_pressable.dart';

class HomeReferenceModuleBand extends StatelessWidget {
  const HomeReferenceModuleBand({
    super.key,
    required this.band,
    required this.seeAll,
  });

  final String band;
  final String seeAll;

  @override
  Widget build(BuildContext context) {
    final gold = OraclyA11y.goldReadable(AppColors.goldLight);
    final scaler = MediaQuery.textScalerOf(context);
    final bandStyle = OraclyDisplayType.section(size: 15);
    final seeStyle = ReadingTypography.metadata().copyWith(
      fontSize: 11,
      height: 1.1,
      fontWeight: FontWeight.w600,
      color: gold,
      letterSpacing: 0,
    );
    final leading = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(Icons.explore_outlined, size: 15, color: OraclyPalette.brightGold),
        const SizedBox(width: 6),
        Text(band, maxLines: 1, style: bandStyle),
        const SizedBox(width: 8),
        const OraclyStarRule(width: 28),
      ],
    );
    final trailing = OraclyPressable(
      onTap: () => UniverseMapSheet.open(context),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(4, 2, 0, 2),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            Text(seeAll, maxLines: 1, style: seeStyle),
            Icon(Icons.chevron_right_rounded, size: 16, color: gold),
          ],
        ),
      ),
    );
    final needed = _textWidth(band, bandStyle, scaler) +
        _textWidth(seeAll, seeStyle, scaler) +
        15 +
        6 +
        4 +
        16 +
        36;

    return Padding(
      padding: const EdgeInsets.only(left: 2, bottom: 8),
      child: LayoutBuilder(
        builder: (context, constraints) {
          final height = (22 * scaler.scale(1)).clamp(22.0, 44.0);
          if (needed <= constraints.maxWidth) {
            return SizedBox(
              height: height,
              child: Row(
                children: [
                  leading,
                  const Spacer(),
                  trailing,
                ],
              ),
            );
          }
          return SizedBox(
            height: height,
            child: ListView(
              scrollDirection: Axis.horizontal,
              physics: const ClampingScrollPhysics(),
              children: [
                leading,
                const SizedBox(width: 12),
                trailing,
              ],
            ),
          );
        },
      ),
    );
  }

  static double _textWidth(String text, TextStyle style, TextScaler scaler) {
    final painter = TextPainter(
      text: TextSpan(text: text, style: style),
      textDirection: TextDirection.ltr,
      textScaler: scaler,
      maxLines: 1,
    )..layout();
    final width = painter.width;
    painter.dispose();
    return width;
  }
}
