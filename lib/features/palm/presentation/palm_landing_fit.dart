/// El Falı landing fit — fills tall screens exactly as before; on short
/// screens (320x568, 360x640) or large text it scrolls instead of overflowing
/// while the hero keeps a readable minimum height.
library;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';

/// Lays [child] (a Column with one `Expanded` hero) out at least as tall as
/// the viewport and scrolls when its natural height is larger.
class PalmLandingFit extends StatelessWidget {
  const PalmLandingFit({super.key, required this.child});

  final Widget child;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) => SingleChildScrollView(
        child: ConstrainedBox(
          constraints: BoxConstraints(minHeight: constraints.maxHeight),
          child: IntrinsicHeight(child: child),
        ),
      ),
    );
  }
}

/// Hero slot: reports [minHeight] as its intrinsic height (the hero itself is
/// size-driven via LayoutBuilder and cannot answer intrinsic queries). Inside
/// [PalmLandingFit] the column is therefore never shorter than its fixed
/// content plus [minHeight], so the `Expanded` hero gets at least that much.
class PalmHeroSlot extends SingleChildRenderObjectWidget {
  const PalmHeroSlot({super.key, required this.minHeight, super.child});

  final double minHeight;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderHeroSlot(minHeight);

  @override
  void updateRenderObject(BuildContext context, RenderObject renderObject) {
    (renderObject as _RenderHeroSlot).minHeight = minHeight;
  }
}

class _RenderHeroSlot extends RenderProxyBox {
  _RenderHeroSlot(this._minHeight);

  double _minHeight;
  set minHeight(double value) {
    if (value == _minHeight) return;
    _minHeight = value;
    markNeedsLayout();
  }

  @override
  double computeMinIntrinsicHeight(double width) => _minHeight;

  @override
  double computeMaxIntrinsicHeight(double width) => _minHeight;

  @override
  double computeMinIntrinsicWidth(double height) => 0;

  @override
  double computeMaxIntrinsicWidth(double height) => 0;
}
