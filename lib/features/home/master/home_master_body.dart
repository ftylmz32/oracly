/// Compact Home — logo, Luna, intention, seven doors, trace and journal.
library;

import 'package:flutter/material.dart';

import '../../ads/presentation/oracly_surface_banner.dart';
import '../../intent_engine/widgets/intent_home_section.dart';
import '../invite/home_invite_card.dart';
import '../reference/home_reference_scope.dart';
import '../reference/home_viewport_layout.dart';
import 'home_master_bottom_inset.dart';
import 'home_master_composition.dart';
import 'home_master_duo.dart';
import 'home_master_grid.dart';
import 'home_master_header.dart';
import 'home_master_or.dart';

/// Header, Luna, intention, discoveries, then trace beside the journal.
class HomeMasterBody extends StatefulWidget {
  const HomeMasterBody({super.key});

  @override
  State<HomeMasterBody> createState() => _HomeMasterBodyState();
}

class _HomeMasterBodyState extends State<HomeMasterBody> {
  final _intentKey = GlobalKey();
  double? _intentH;
  double _layoutExtra = 0;

  @override
  Widget build(BuildContext context) {
    return LayoutBuilder(
      builder: (context, constraints) {
        final media = MediaQuery.of(context);
        final inset = HomeMasterBottomInset.resolve(context);
        final composition = HomeMasterComposition.resolve(
          bodyHeight: constraints.maxHeight,
          navClearance: inset,
          screenHeightHint: media.size.height,
          textScale: media.textScaler.scale(1),
        );
        final layout = composition.layout;
        final available =
            (constraints.maxHeight - inset).clamp(0.0, constraints.maxHeight);
        final intentH = _intentH ?? HomeMasterComposition.intentSlot;
        final over = intentH - HomeMasterComposition.intentSlot;
        final extra = over <= 120 ? over.clamp(0.0, 120.0) : _layoutExtra;
        final chrome = HomeMasterComposition.chrome(extra: extra);
        final gridH = available - chrome;
        final fill = media.textScaler.scale(1) <= 1.12 &&
            gridH >= HomeMasterComposition.minGridFor(layout);
        _scheduleMeasure();
        final fitted = fill ? _fit(layout, gridH) : null;
        final grid = fitted == null
            ? HomeMasterGrid(layout: layout, tileHeight: 96, dreamHeight: 84)
            : fitted.grid;
        return HomeReferenceScope(
          layout: layout,
          child: SingleChildScrollView(
            key: const ValueKey('home-master-scroll'),
            physics: const ClampingScrollPhysics(),
            padding: EdgeInsets.only(bottom: inset),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [
                const SizedBox(
                  height: HomeMasterComposition.headerBlock,
                  child: HomeMasterHeader(),
                ),
                const SizedBox(height: HomeMasterComposition.sectionGap),
                SizedBox(
                  height: fitted?.luna ?? HomeMasterComposition.lunaBlock,
                  child: HomeMasterOr(
                    height: fitted?.luna ?? HomeMasterComposition.lunaBlock,
                  ),
                ),
                const SizedBox(height: HomeMasterComposition.sectionGap),
                KeyedSubtree(key: _intentKey, child: const IntentHomeSection()),
                const SizedBox(height: HomeMasterComposition.sectionGap),
                grid,
                const SizedBox(height: HomeMasterComposition.sectionGap),
                const HomeMasterDuo(),
                const HomeInviteCard(),
                const OraclySurfaceBanner(),
              ],
            ),
          ),
        );
      },
    );
  }

  void _scheduleMeasure() {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted) return;
      final box = _intentKey.currentContext?.findRenderObject() as RenderBox?;
      if (box == null || !box.hasSize) return;
      final next = box.size.height;
      final over = next - HomeMasterComposition.intentSlot;
      final extra = over <= 120 ? over.clamp(0.0, 120.0) : _layoutExtra;
      final sameHeight = _intentH != null && (next - _intentH!).abs() < 1;
      final sameExtra = (extra - _layoutExtra).abs() < 1;
      if (sameHeight && sameExtra) return;
      setState(() {
        _intentH = next;
        _layoutExtra = extra;
      });
    });
  }

  _Fit _fit(HomeViewportLayout layout, double gridH) {
    final gap = layout.moduleGap;
    final band = HomeViewportLayout.discoveriesBand;
    final lunaExtra = (gridH * 0.16).clamp(0.0, 26.0);
    final budget = (gridH - lunaExtra).clamp(0.0, gridH);
    final inner = budget - band - gap * 2;
    final tile = (inner / 2.58).clamp(68.0, 126.0);
    final dream = (tile * 0.6).clamp(54.0, 82.0);
    final content = band + tile * 2 + dream + gap * 2;
    final hole = (budget - content).clamp(0.0, 64.0);
    return _Fit(
      luna: HomeMasterComposition.lunaBlock + lunaExtra + hole,
      grid: HomeMasterGrid(
        layout: layout,
        tileHeight: tile,
        dreamHeight: dream,
      ),
    );
  }
}

class _Fit {
  const _Fit({required this.luna, required this.grid});

  final double luna;
  final Widget grid;
}
