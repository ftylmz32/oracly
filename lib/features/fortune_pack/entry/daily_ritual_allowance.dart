/// Shows the server's daily coffee and palm allowance. An unread
/// balance stays unconfirmed; this widget never invents a number.
library;

import 'dart:async';
import 'dart:convert';

import 'package:flutter/material.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:http/http.dart' as http;

import '../../../app/providers/app_providers.dart';
import '../../../core/api/api_endpoints.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/theme/reading_typography.dart';

class RitualRewardProgress {
  const RitualRewardProgress({
    required this.confirmed,
    required this.completed,
  });

  static const unconfirmed = RitualRewardProgress(confirmed: false, completed: 0);

  final bool confirmed;
  final int completed;
}

class DailyRitualAllowance {
  const DailyRitualAllowance({
    required this.confirmed,
    required this.coffeeRemaining,
    required this.palmRemaining,
    required this.rewardAds,
    required this.rewardCompleted,
    this.coffeeReward = RitualRewardProgress.unconfirmed,
    this.palmReward = RitualRewardProgress.unconfirmed,
    this.observedDay,
  });

  const DailyRitualAllowance.unconfirmed()
    : confirmed = false,
      coffeeRemaining = null,
      palmRemaining = null,
      rewardAds = 0,
      rewardCompleted = 0,
      coffeeReward = RitualRewardProgress.unconfirmed,
      palmReward = RitualRewardProgress.unconfirmed,
      observedDay = null;

  final bool confirmed;
  final int? coffeeRemaining;
  final int? palmRemaining;
  final int rewardAds;
  final int rewardCompleted;
  final RitualRewardProgress coffeeReward;
  final RitualRewardProgress palmReward;

  /// Turkey day (device clock) on which this server answer was read. Null
  /// for a value built in code, which is never treated as stale.
  final String? observedDay;

  DailyRitualAllowance observedOn(String day) => DailyRitualAllowance(
    confirmed: confirmed,
    coffeeRemaining: coffeeRemaining,
    palmRemaining: palmRemaining,
    rewardAds: rewardAds,
    rewardCompleted: rewardCompleted,
    coffeeReward: coffeeReward,
    palmReward: palmReward,
    observedDay: day,
  );

  /// False once the Turkey day has turned since this answer was read: its
  /// ads and allowance belong to the previous day.
  bool isCurrentAt(DateTime now) =>
      observedDay == null || observedDay == ritualTurkeyDay(now);

  bool get rewardsReady => rewardAds <= 0 || rewardCompleted >= rewardAds;

  /// Coffee and palm: the server's verified SSV attempt (`rewards.<kind>`),
  /// the same count its grant gate reads. [rewardCompleted] is the older
  /// daily counter and never moves for these two kinds.
  bool rewardsReadyFor(String kind) {
    if (rewardAds <= 0) return true;
    final reward = kind == 'palm' ? palmReward : coffeeReward;
    return reward.confirmed && reward.completed >= rewardAds;
  }
}

/// Device clock for the allowance day. Tests replace it.
@visibleForTesting
DateTime Function() ritualAllowanceClock = DateTime.now;

/// The server's ritual day: Europe/Istanbul, UTC+3 all year
/// (`turkeyDayKey` in the backend).
String ritualTurkeyDay(DateTime at) {
  final tr = at.toUtc().add(const Duration(hours: 3));
  String two(int v) => v.toString().padLeft(2, '0');
  return '${tr.year.toString().padLeft(4, '0')}-${two(tr.month)}-${two(tr.day)}';
}

/// Time left until the next Turkey midnight, when the server opens a new day.
Duration untilNextRitualDay(DateTime at) {
  final tr = at.toUtc().add(const Duration(hours: 3));
  final next = DateTime.utc(tr.year, tr.month, tr.day + 1);
  return next.difference(tr);
}

/// Retry after a network failure, so a reconnect is picked up on screen.
const ritualAllowanceRetryDelay = Duration(seconds: 30);

extension TodayRitualAllowance on AsyncValue<DailyRitualAllowance> {
  /// The server allowance for the current Turkey day. Null while loading or
  /// when the held answer was read on an earlier day: an old day's ads never
  /// open a new reading before the server confirms today.
  DailyRitualAllowance? get today {
    final value = asData?.value;
    if (value == null || !value.isCurrentAt(ritualAllowanceClock())) return null;
    return value;
  }
}

/// Lives for the app process, so it re-reads the server at the next Turkey
/// midnight, whenever the app returns to the foreground, and shortly after a
/// network failure. Nothing here spends or writes.
final dailyRitualAllowanceProvider = FutureProvider<DailyRitualAllowance>((
  ref,
) async {
  final observedAt = ritualAllowanceClock();
  final midnight = Timer(
    untilNextRitualDay(observedAt) + const Duration(seconds: 1),
    ref.invalidateSelf,
  );
  ref.onDispose(midnight.cancel);
  AppLifecycleListener? lifecycle;
  try {
    lifecycle = AppLifecycleListener(onResume: ref.invalidateSelf);
  } catch (_) {
    // No widgets binding (pure Dart use): the midnight timer still runs.
  }
  ref.onDispose(() => lifecycle?.dispose());
  final day = ritualTurkeyDay(observedAt);
  final result = await _readRitualAllowance(ref);
  if (result == null) {
    final retry = Timer(ritualAllowanceRetryDelay, ref.invalidateSelf);
    ref.onDispose(retry.cancel);
    return const DailyRitualAllowance.unconfirmed();
  }
  return result.observedOn(day);
});

/// Null only for a network/transport failure (worth a retry). A server
/// answer that confirms nothing stays unconfirmed without polling.
Future<DailyRitualAllowance?> _readRitualAllowance(Ref<Object?> ref) async {
  try {
    final token =
        (await ref.read(tokenManagerProvider).getAccessToken())?.trim() ?? '';
    final headers = <String, String>{};
    if (token.isNotEmpty) headers['Authorization'] = 'Bearer $token';
    final response = await http
        .get(Uri.parse(ApiEndpoints.ritualQuota), headers: headers)
        .timeout(const Duration(seconds: 4));
    if (response.statusCode != 200) {
      return const DailyRitualAllowance.unconfirmed();
    }
    final body = jsonDecode(response.body);
    if (body is! Map || body['confirmed'] != true) {
      return const DailyRitualAllowance.unconfirmed();
    }
    return DailyRitualAllowance(
      confirmed: true,
      coffeeRemaining: _remaining(body['coffee']),
      palmRemaining: _remaining(body['palm']),
      rewardAds: body['rewardAds'] is int ? body['rewardAds'] as int : 0,
      rewardCompleted: body['rewardCompleted'] is int ? body['rewardCompleted'] as int : 0,
      coffeeReward: _reward(body['rewards'], 'coffee'),
      palmReward: _reward(body['rewards'], 'palm'),
    );
  } on FormatException {
    return const DailyRitualAllowance.unconfirmed();
  } catch (_) {
    return null;
  }
}

RitualRewardProgress _reward(Object? rewards, String kind) {
  if (rewards is! Map) return RitualRewardProgress.unconfirmed;
  final row = rewards[kind];
  if (row is! Map || row['confirmed'] != true || row['completed'] is! int) {
    return RitualRewardProgress.unconfirmed;
  }
  return RitualRewardProgress(confirmed: true, completed: row['completed'] as int);
}

int? _remaining(Object? value) {
  if (value is! Map || value['remaining'] is! int) return null;
  return value['remaining'] as int;
}

class DailyRitualAllowanceLine extends ConsumerWidget {
  const DailyRitualAllowanceLine({super.key, required this.kind});

  final String kind;

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final allowance = ref.watch(dailyRitualAllowanceProvider).today;
    return Text(
      _copy(allowance),
      textAlign: TextAlign.center,
      style: ReadingTypography.footnote(),
    );
  }

  String _copy(DailyRitualAllowance? allowance) {
    final turkish = OraclyL10n.code == 'tr';
    if (allowance == null || !allowance.confirmed) {
      return turkish
          ? 'Bugünkü ücretsiz hak sunucuda tutulur. Sayı doğrulanmadan gösterilmez.'
          : 'Today’s free allowance is kept on the server. No number is shown until it is confirmed.';
    }
    final remaining = kind == 'palm'
        ? allowance.palmRemaining
        : allowance.coffeeRemaining;
    final label = kind == 'palm'
        ? (turkish
              ? 'Bugünkü ücretsiz el: $remaining'
              : 'Free palm readings today: $remaining')
        : (turkish
              ? 'Bugünkü ücretsiz kahve: $remaining'
              : 'Free coffee reading today: $remaining');
    final renews = turkish
        ? 'Türkiye saatiyle 00.00’da yenilenir.'
        : 'Renews at 00:00 Turkey time (21:00 UTC).';
    if (allowance.rewardAds <= 0) return '$label. $renews';
    final reward = kind == 'palm' ? allowance.palmReward : allowance.coffeeReward;
    if (!reward.confirmed) return '$label. $renews';
    final left = (allowance.rewardAds - reward.completed).clamp(0, 6);
    final ads = turkish
        ? 'Ücretsiz fal için kalan ödüllü reklam: $left / ${allowance.rewardAds}.'
        : 'Rewarded ads left for free reading: $left / ${allowance.rewardAds}.';
    return '$label. $renews $ads';
  }
}
