/// Home composition — compact page; scroll when the seven doors would be crushed.
library;

import 'package:flutter/foundation.dart';

import '../reference/home_viewport_layout.dart';

/// Resolves layout + scroll policy for the live Home body.
@immutable
final class HomeMasterComposition {
  const HomeMasterComposition({
    required this.layout,
    required this.requiresScroll,
  });

  final HomeViewportLayout layout;
  final bool requiresScroll;

  /// Continue button plus its gap. Used only for the scroll decision.
  static const continueSlot = 72.0;

  /// Evidence card ceiling, including an optional archive or Premium note.
  static const nextActionSlot = 260.0;

  /// Introduction invite card plus its gap.
  static const inviteSlot = 190.0;

  /// Compact intention card. Scroll decision only — the card sizes itself.
  static const intentSlot = 96.0;

  static const headerBlock = 46.0;
  static const lunaBlock = 132.0;
  static const duoBlock = 52.0;
  static const sectionGap = 6.0;
  static const minTile = 72.0;

  static double chrome({double extra = 0}) =>
      headerBlock +
      lunaBlock +
      duoBlock +
      intentSlot +
      sectionGap * 4 +
      extra;

  static double minGridFor(HomeViewportLayout layout) =>
      HomeViewportLayout.discoveriesBand +
      minTile * 3 +
      layout.moduleGap * 2;

  /// Scroll when text is large, or the seven doors would fall under a readable floor.
  static HomeMasterComposition resolve({
    required double bodyHeight,
    required double navClearance,
    double screenHeightHint = 800,
    double textScale = 1.0,
    double extraContentHeight = 0,
  }) {
    final layout = HomeViewportLayout.resolve(screenHeightHint);
    final available = bodyHeight.isFinite
        ? (bodyHeight - navClearance).clamp(0.0, bodyHeight)
        : 0.0;
    final needed = chrome(extra: extraContentHeight) + minGridFor(layout);
    final needsScroll = !bodyHeight.isFinite ||
        textScale > 1.12 ||
        needed > available + 1.0;

    return HomeMasterComposition(
      layout: layout,
      requiresScroll: needsScroll,
    );
  }
}
