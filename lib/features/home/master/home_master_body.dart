/// Compact Home — logo, Luna, intention, seven doors, trace and journal.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../core/experience/providers/continue_where_you_left_off_provider.dart';
import '../../../core/experience/widgets/continue_where_you_left_off_button.dart';
import '../../ads/presentation/oracly_surface_banner.dart';
import '../../intent_engine/widgets/intent_home_section.dart';
import '../invite/home_invite_card.dart';
import '../reference/home_reference_scope.dart';
import '../reference/home_viewport_layout.dart';
import '../widgets/home_daily_message_teaser.dart';
import 'home_master_bottom_inset.dart';
import 'home_master_composition.dart';
import 'home_master_duo.dart';
import 'home_master_grid.dart';
import 'home_master_header.dart';
import 'home_master_or.dart';
import 'home_master_priority.dart';
import 'home_oracle_next_action_card.dart';

/// Header, Luna, intention, discoveries, then trace beside the journal.
class HomeMasterBody extends ConsumerStatefulWidget {
  const HomeMasterBody({super.key});

  @override
  ConsumerState<HomeMasterBody> createState() => _HomeMasterBodyState();
}

class _HomeMasterBodyState extends ConsumerState<HomeMasterBody> {
  final _intentKey = GlobalKey();
  double? _intentH;

  @override
  Widget build(BuildContext context) {
    final resume = ref.watch(
      continueWhereYouLeftOffProvider.select((async) => async.valueOrNull),
    );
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
        final chrome = HomeMasterComposition.chrome(
          extra: intentH - HomeMasterComposition.intentSlot,
        );
        final gridH = available - chrome;
        final fill = media.textScaler.scale(1) <= 1.12 &&
            gridH >= HomeMasterComposition.minGridFor(layout);
        _scheduleMeasure();
        final grid = fill
            ? _fittedGrid(layout, gridH)
            : HomeMasterGrid(layout: layout, tileHeight: 96, dreamHeight: 84);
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
                const SizedBox(
                  height: HomeMasterComposition.lunaBlock,
                  child: HomeMasterOr(height: HomeMasterComposition.lunaBlock),
                ),
                const SizedBox(height: HomeMasterComposition.sectionGap),
                KeyedSubtree(key: _intentKey, child: const IntentHomeSection()),
                const SizedBox(height: HomeMasterComposition.sectionGap),
                grid,
                const SizedBox(height: HomeMasterComposition.sectionGap),
                const HomeMasterDuo(),
                SizedBox(height: inset),
                const HomeDailyMessageTeaser(),
                const HomeMasterPriority(),
                if (resume != null) ...[
                  const SizedBox(height: 10),
                  Center(child: ContinueWhereYouLeftOffButton(target: resume)),
                ],
                const HomeOracleNextActionCard(),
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
      if (_intentH != null && (next - _intentH!).abs() < 1) return;
      setState(() => _intentH = next);
    });
  }

  Widget _fittedGrid(HomeViewportLayout layout, double gridH) {
    final gap = layout.moduleGap;
    final inner = gridH - HomeViewportLayout.discoveriesBand - gap * 2;
    final tile = (inner / 3).clamp(72.0, 128.0);
    return SizedBox(
      height: gridH,
      child: HomeMasterGrid(
        layout: layout,
        tileHeight: tile,
        dreamHeight: tile,
      ),
    );
  }
}
