/// Reference discovery grid — Keşfet 3×2 core + Dream extension strip.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../../../core/l10n/l10n.dart';
import 'home_reference_module_band.dart';
import 'home_reference_modules.dart';
import 'home_reference_module_tile.dart';
import 'home_reference_scope.dart';
import 'home_reference_tokens.dart';

class HomeReferenceModuleGrid extends ConsumerWidget {
  const HomeReferenceModuleGrid({
    super.key,
    this.layoutOverride,
    this.tileHeight,
    this.dreamHeight,
  });

  final HomeViewportLayout? layoutOverride;

  /// When set, the photo tiles use this height. Cover fit keeps the asset ratio.
  final double? tileHeight;

  final double? dreamHeight;

  static const int columns = 3;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final layout = layoutOverride ?? HomeReferenceScope.maybeOf(context);
    final gap = layout?.moduleGap ?? 11;
    final tileH = tileHeight ??
        (layout?.moduleTileHeight ?? 112)
            .clamp(HomeReferenceTokens.moduleTileMinHeight, 128.0);
    final dreamH = dreamHeight ?? layout?.dreamExtensionHeight ?? 78;
    final first = ref.watch(isFirstSessionProvider).valueOrNull ?? false;
    final modules = HomeReferenceModules.list(quietPremium: first);
    final rows = (modules.length / columns).ceil();
    final band = OraclyL10n.t('home.discoveries_band');
    final seeAll = OraclyL10n.t('home.discoveries.see_all');

    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        HomeReferenceModuleBand(band: band, seeAll: seeAll),
        for (var row = 0; row < rows; row++) ...[
          if (row > 0) SizedBox(height: gap),
          SizedBox(
            height: tileH,
            child: Row(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                for (var col = 0; col < columns; col++) ...[
                  if (col > 0) SizedBox(width: gap),
                  Expanded(
                    child: _cell(modules, row * columns + col),
                  ),
                ],
              ],
            ),
          ),
        ],
        SizedBox(height: gap),
        SizedBox(
          height: dreamH,
          child: HomeReferenceModuleTile(
            spec: HomeReferenceModules.dreamExtension,
          ),
        ),
      ],
    );
  }

  Widget _cell(List<HomeReferenceModuleSpec> modules, int index) {
    if (index >= modules.length) return const SizedBox.shrink();
    return HomeReferenceModuleTile(spec: modules[index]);
  }
}
