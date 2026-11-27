/// OR flagship copy column — scale-safe Turkish body.
library;

import 'package:flutter/material.dart';

import '../../../core/theme/reading_typography.dart';
import '../../../core/visual/oracly_display_type.dart';
import '../../../core/visual/oracly_palette.dart';
import '../../../core/visual/oracly_star_rule.dart';

class HomeReferenceOrFlagshipCopy extends StatelessWidget {
  const HomeReferenceOrFlagshipCopy({
    super.key,
    required this.title,
    this.body,
  });

  final String title;
  final String? body;

  static String _twoLines(String title) {
    final cut = title.lastIndexOf(' ');
    if (cut <= 0) return title;
    return '${title.substring(0, cut)}\n${title.substring(cut + 1)}';
  }

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, box) {
        final scale = MediaQuery.textScalerOf(context).scale(1).clamp(1.0, 1.4);
        final titleSize = (22 / scale).clamp(17.0, 22.0);
        final bodySize = (12.5 / scale).clamp(11.0, 12.5);
        return FittedBox(
          fit: BoxFit.scaleDown,
          alignment: Alignment.centerLeft,
          child: ConstrainedBox(
            constraints: BoxConstraints(maxWidth: box.maxWidth * 0.46),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              mainAxisAlignment: MainAxisAlignment.center,
              mainAxisSize: MainAxisSize.min,
              children: [
                Text(
                  _twoLines(title),
                  maxLines: 2,
                  overflow: TextOverflow.visible,
                  style: OraclyDisplayType.luna(size: titleSize).copyWith(
                    height: 0.96,
                    shadows: const [
                      Shadow(color: Color(0xE610071E), blurRadius: 10),
                    ],
                  ),
                ),
                const SizedBox(height: 4),
                const OraclyStarRule(width: 64),
                if (body != null && body!.isNotEmpty) ...[
                  const SizedBox(height: 5),
                  Text(
                    body!,
                    maxLines: 3,
                    overflow: TextOverflow.visible,
                    style: ReadingTypography.footnote(
                      color: OraclyPalette.ink,
                    ).copyWith(fontSize: bodySize, height: 1.25, letterSpacing: 0),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}
