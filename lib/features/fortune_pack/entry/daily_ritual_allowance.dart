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
import '../../../core/config/ios_review_session_router.dart';
import '../../../core/l10n/l10n.dart';
import '../../../core/providers/backend_providers.dart' as backend;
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
    this.serverDay,
    this.boundaryOffset = Duration.zero,
  });

  const DailyRitualAllowance.unconfirmed()
    : confirmed = false,
      coffeeRemaining = null,
      palmRemaining = null,
      rewardAds = 0,
      rewardCompleted = 0,
      coffeeReward = RitualRewardProgress.unconfirmed,
      palmReward = RitualRewardProgress.unconfirmed,
      observedDay = null,
      serverDay = null,
      boundaryOffset = Duration.zero;

  final bool confirmed;
  final int? coffeeRemaining;
  final int? palmRemaining;
  final int rewardAds;
  final int rewardCompleted;
  final RitualRewardProgress coffeeReward;
  final RitualRewardProgress palmReward;

  /// Server-day (device clock, [boundaryOffset]) on which this answer was
  /// read. Null for a value built in code, which is never treated as stale.
  final String? observedDay;

  /// The `day` the server reported for these counts (informational).
  final String? serverDay;

  /// Where the server's day turns, from its `renews` field: UTC for the live
  /// v13 contract. The client never assumes a fixed local midnight.
  final Duration boundaryOffset;

  DailyRitualAllowance observedOn(String day) => DailyRitualAllowance(
    confirmed: confirmed,
    coffeeRemaining: coffeeRemaining,
    palmRemaining: palmRemaining,
    rewardAds: rewardAds,
    rewardCompleted: rewardCompleted,
    coffeeReward: coffeeReward,
    palmReward: palmReward,
    observedDay: day,
    serverDay: serverDay,
    boundaryOffset: boundaryOffset,
  );

  /// False once the server's day has turned since this answer was read: its
  /// ads and allowance belong to the previous day. The client then shows no
  /// number until the server confirms the new day — it never resets counts
  /// on its own clock.
  bool isCurrentAt(DateTime now) =>
      observedDay == null || observedDay == ritualServerDay(now, boundaryOffset);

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

/// Device local-time offset at an instant. Tests replace it to simulate
/// other time zones (the test machine's zone must not decide the result).
@visibleForTesting
Duration Function(DateTime utc) ritualLocalOffset =
    (utc) => utc.toLocal().timeZoneOffset;

/// The server's `renews` field → where its day turns. The live v13 backend
/// sends `UTC`; a Türkiye-day backend sends `Europe/Istanbul` (UTC+3 all
/// year since 2016). Missing or unknown values keep the live UTC contract.
Duration ritualBoundaryOffset(Object? renews) {
  final value = renews is String ? renews.trim() : '';
  if (value == 'Europe/Istanbul') return const Duration(hours: 3);
  return Duration.zero;
}

/// The server's day key (`YYYY-MM-DD`) for an instant, at [offset] from UTC.
String ritualServerDay(DateTime at, [Duration offset = Duration.zero]) {
  final d = at.toUtc().add(offset);
  String two(int v) => v.toString().padLeft(2, '0');
  return '${d.year.toString().padLeft(4, '0')}-${two(d.month)}-${two(d.day)}';
}

/// The next instant (UTC) at which the server opens a new day.
DateTime nextRitualBoundary(DateTime at, [Duration offset = Duration.zero]) {
  final shifted = at.toUtc().add(offset);
  return DateTime.utc(shifted.year, shifted.month, shifted.day + 1).subtract(offset);
}

/// Time left until the server opens a new day.
Duration untilNextRitualDay(DateTime at, [Duration offset = Duration.zero]) =>
    nextRitualBoundary(at, offset).difference(at.toUtc());

/// The renewal time on the device's own clock (`03.00` in Türkiye for the
/// UTC contract), as `HH.mm` (Turkish) or `HH:mm`.
String ritualRenewalLocalTime(
  DateTime now, {
  Duration offset = Duration.zero,
  String separator = '.',
}) {
  final boundary = nextRitualBoundary(now, offset);
  final local = boundary.add(ritualLocalOffset(boundary));
  String two(int v) => v.toString().padLeft(2, '0');
  return '${two(local.hour)}$separator${two(local.minute)}';
}

/// Retry after a network failure, so a reconnect is picked up on screen.
const ritualAllowanceRetryDelay = Duration(seconds: 30);

extension TodayRitualAllowance on AsyncValue<DailyRitualAllowance> {
  /// The server allowance for the server's current day. Null while loading
  /// or when the held answer was read on an earlier server day: an old day's
  /// ads never open a new reading before the server confirms today.
  DailyRitualAllowance? get today {
    final value = asData?.value;
    if (value == null || !value.isCurrentAt(ritualAllowanceClock())) return null;
    return value;
  }
}

/// Lives for the app process, so it re-reads the server when the server's
/// day turns (its `renews` boundary — UTC for live v13), whenever the app
/// returns to the foreground, when the signed-in account changes, and
/// shortly after a network failure. Nothing here spends or writes; every
/// number comes from the server.
final dailyRitualAllowanceProvider = FutureProvider<DailyRitualAllowance>((
  ref,
) async {
  // Account change: a different owner (or a local-data owner switch) must
  // never see the previous account's allowance.
  ref.watch(backend.firebaseAuthUserProvider.select((u) => u.valueOrNull?.uid));
  ref.watch(backend.localDataOwnerEpochProvider);
  var disposed = false;
  ref.onDispose(() => disposed = true);
  final observedAt = ritualAllowanceClock();
  // Until the server answers, assume the live UTC contract.
  Timer? boundary = Timer(
    untilNextRitualDay(observedAt) + const Duration(seconds: 1),
    ref.invalidateSelf,
  );
  ref.onDispose(() => boundary?.cancel());
  AppLifecycleListener? lifecycle;
  try {
    lifecycle = AppLifecycleListener(onResume: ref.invalidateSelf);
  } catch (_) {
    // No widgets binding (pure Dart use): the boundary timer still runs.
  }
  ref.onDispose(() => lifecycle?.dispose());
  final result = await _readRitualAllowance(ref);
  if (disposed) return result ?? const DailyRitualAllowance.unconfirmed();
  if (result == null) {
    final retry = Timer(ritualAllowanceRetryDelay, ref.invalidateSelf);
    ref.onDispose(retry.cancel);
    return const DailyRitualAllowance.unconfirmed();
  }
  final offset = result.boundaryOffset;
  if (offset != Duration.zero) {
    boundary.cancel();
    boundary = Timer(
      untilNextRitualDay(observedAt, offset) + const Duration(seconds: 1),
      ref.invalidateSelf,
    );
  }
  return result.observedOn(ritualServerDay(observedAt, offset));
});

/// Null only for a network/transport failure (worth a retry). A server
/// answer that confirms nothing stays unconfirmed without polling.
Future<DailyRitualAllowance?> _readRitualAllowance(Ref<Object?> ref) async {
  if (IosReviewSessionRouter.isFinancialRoutingBlocked) {
    return const DailyRitualAllowance.unconfirmed();
  }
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
      serverDay: body['day'] is String ? body['day'] as String : null,
      boundaryOffset: ritualBoundaryOffset(body['renews']),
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
    // The server's boundary, shown on the device's own clock (03.00 in
    // Türkiye for the live UTC contract). No suffixed form ("’da/’te"),
    // so every hour reads correctly in Turkish.
    final at = ritualRenewalLocalTime(
      ritualAllowanceClock(),
      offset: allowance.boundaryOffset,
      separator: turkish ? '.' : ':',
    );
    final renews = turkish
        ? 'Yenilenme: her gün $at (senin saatinle).'
        : 'Renews daily at $at your time.';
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
