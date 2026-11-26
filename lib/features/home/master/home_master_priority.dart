/// First reading and continuity stay reachable without the default hero plate.
library;

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';

import '../../../app/providers/app_providers.dart';
import '../providers/home_now_provider.dart';
import '../services/first_continuity_home.dart';
import 'home_master_hero.dart';

/// Height reserved when the first-reading or continuity plate is actually showing.
double homePriorityHeight(WidgetRef ref) {
  if (ref.watch(firstReadingPendingProvider)) return 120;
  final history = ref.watch(readingHistoryProvider).asData?.value;
  if (history == null) return 0;
  final continuity = FirstContinuityHome.resolve(
    storage: ref.watch(localStorageProvider),
    history: history,
    now: ref.watch(homeNowProvider),
  );
  return continuity == null ? 0 : 120;
}

class HomeMasterPriority extends ConsumerWidget {
  const HomeMasterPriority({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    if (homePriorityHeight(ref) == 0) return const SizedBox.shrink();
    return const Padding(
      padding: EdgeInsets.only(top: 6),
      child: HomeMasterHero(height: 112),
    );
  }
}
