import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/features/ads/ads_request_policy.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_access_copy.dart';
import 'package:oracly_new/features/fortune_pack/free_access/free_fortune_reward_client.dart';

void main() {
  test('a seen test reward does not move progress', () async {
    final note = await settleFreeFortuneWatch(
      attempt: () async => const FreeFortuneAttempt(customData: 'signed'),
      show: (_) async => DebugAdObservation.rewardSeen,
      completed: () async => 0,
    );
    expect(note, FreeFortuneAccessCopy.awaitingServer == note ? note : adsObservationNote(DebugAdObservation.rewardSeen));
    expect(note, 'Ödül görüldü. Sunucu doğrulaması sürüyor. Hak yazılmadı.');
    expect(adsObservationGrantsCredit(DebugAdObservation.rewardSeen), isFalse);
  });

  test('server progress, a closed ad, a missing ad, and a full day', () async {
    var shows = 0;
    final moved = await settleFreeFortuneWatch(
      attempt: () async => const FreeFortuneAttempt(customData: 'signed'),
      show: (_) async {
        shows += 1;
        return DebugAdObservation.rewardSeen;
      },
      completed: () async => shows == 0 ? 2 : 3,
    );
    expect(moved, isNull);
    final closed = await settleFreeFortuneWatch(
      attempt: () async => const FreeFortuneAttempt(customData: 'signed'),
      show: (_) async => DebugAdObservation.dismissed,
      completed: () async => 2,
    );
    expect(closed, 'Reklam kapandı. Hak yazılmadı.');
    final missing = await settleFreeFortuneWatch(
      attempt: () async => const FreeFortuneAttempt(customData: 'signed'),
      show: (_) async => DebugAdObservation.failedToLoad,
      completed: () async => 2,
    );
    expect(missing, 'Reklam bulunamadı. Hak yazılmadı.');
    var shown = false;
    final full = await settleFreeFortuneWatch(
      attempt: () async => const FreeFortuneAttempt(reason: 'daily_quota'),
      show: (_) async {
        shown = true;
        return DebugAdObservation.rewardSeen;
      },
      completed: () async => 0,
    );
    expect(full, FreeFortuneAccessCopy.quotaFull);
    expect(shown, isFalse);
  });

  test('a missing sixth attempt does not show an ad or rewrite progress', () async {
    var reads = 0;
    var shown = false;
    final note = await settleFreeFortuneWatch(
      attempt: () async => null,
      show: (_) async {
        shown = true;
        return DebugAdObservation.failedToLoad;
      },
      completed: () async {
        reads += 1;
        return 5;
      },
    );
    expect(note, FreeFortuneAccessCopy.awaitingServer);
    expect(shown, isFalse);
    expect(reads, 1);
  });

  test('an unconfirmed body is not progress', () {
    expect(parseFreeFortuneAttempt('{"completed":6}'), isNull);
    expect(parseFreeFortuneAttempt('{"confirmed":true,"completed":4,"customData":"abc"}')?.completed, 4);
  });
}
