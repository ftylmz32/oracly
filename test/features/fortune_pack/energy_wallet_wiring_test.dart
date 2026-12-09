import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:oracly_new/core/config/app_config.dart';
import 'package:oracly_new/core/config/environment_config.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/ads/ads_request_policy.dart';
import 'package:oracly_new/features/ads/ritual_rewarded_unit.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_ad_watch.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_copy.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_rewarded_unit.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_wallet_client.dart';

const _unit = 'ca-app-pub-1234567890123456/1234567890';

http.Response _ok(Map<String, Object?> data) =>
    http.Response(jsonEncode({'success': true, 'data': data}), 200);
http.Response _err(int status, String code) =>
    http.Response(jsonEncode({'success': false, 'error': {'code': code}}), status);

EnergyWalletClient _wallet(Future<http.Response> Function(http.Request) handler) => EnergyWalletClient(
      accessToken: () async => 'id-token',
      appCheckToken: () async => 'app-check',
      client: MockClient(handler),
    );

void main() {
  setUp(() async {
    OraclyL10n.bind('tr');
    await AppConfig.initialize(EnvironmentConfig.fromEnv({'APP_ENV': 'production'}));
  });
  tearDown(AppConfig.reset);

  test('balance: server number only, with auth and App Check headers', () async {
    final seen = <http.Request>[];
    final wallet = _wallet((r) async {
      seen.add(r);
      return _ok({'available': 15, 'reserved': 0, 'adRewardAvailable': true});
    });
    final balance = await wallet.balance();
    expect(balance?.verified, 15);
    expect(balance?.adRewardOpen, isTrue);
    expect(seen.single.url.path, endsWith('/energy/balance'));
    expect(seen.single.headers['Authorization'], 'Bearer id-token');
    expect(seen.single.headers['X-Firebase-AppCheck'], 'app-check');
  });

  test('balance: refused, malformed or offline answers show no number', () async {
    expect(await _wallet((_) async => _err(401, 'unauthorized')).balance(), isNull);
    expect(await _wallet((_) async => _ok({'available': -1})).balance(), isNull);
    expect(await _wallet((_) async => http.Response('<html>', 200)).balance(), isNull);
    expect(await _wallet((_) async => throw http.ClientException('offline')).balance(), isNull);
  });

  test('ad attempt: issued with SSV custom data; refusals keep their meaning', () async {
    final sent = <String>[];
    final issued = await _wallet((r) async {
      sent.add(r.body);
      return _ok({'attemptId': 'a1', 'adUnitId': _unit, 'customData': 'claim'});
    }).issueAdAttempt(_unit);
    expect(issued.issued, isTrue);
    expect(issued.customData, 'claim');
    expect(jsonDecode(sent.single), {'adUnitId': _unit});
    expect((await _wallet((_) async => _err(429, 'energy_ad_daily_limit')).issueAdAttempt(_unit)).refusal,
        EnergyAdRefusal.dailyLimit);
    expect((await _wallet((_) async => _err(403, 'forbidden')).issueAdAttempt(_unit)).refusal,
        EnergyAdRefusal.accountRequired);
    expect((await _wallet((_) async => _err(503, 'no_configuration')).issueAdAttempt(_unit)).refusal,
        EnergyAdRefusal.unavailable);
  });

  group('watchEnergyAd', () {
    late List<int> balances;
    late List<String> calls;
    EnergyWalletClient wallet({http.Response? attempt}) => _wallet((r) async {
          calls.add(r.url.path);
          if (r.url.path.endsWith('/balance')) {
            final next = balances.length > 1 ? balances.removeAt(0) : balances.first;
            return _ok({'available': next, 'adRewardAvailable': true});
          }
          if (r.url.path.endsWith('/start')) return _ok({'attemptId': 'a1'});
          if (r.url.path.endsWith('/cancel')) {
            return _ok({'attemptId': 'a1', 'released': true, 'alreadyCredited': false});
          }
          return attempt ?? _ok({'attemptId': 'a1', 'customData': 'claim'});
        });
    setUp(() {
      calls = [];
    });

    test('a gain is shown only after the server balance rises', () async {
      balances = [10, 10, 15];
      String? custom;
      final note = await watchEnergyAd(
        wallet: wallet(),
        adUnitId: _unit,
        mounted: () => true,
        polls: const [Duration.zero, Duration.zero],
        show: (c, onShowing) async {
          custom = c;
          onShowing();
          return DebugAdObservation.rewardSeen;
        },
      );
      expect(custom, 'claim');
      expect(calls.where((p) => p.endsWith('/start')), hasLength(1));
      expect(calls.where((p) => p.endsWith('/cancel')), isEmpty);
      expect(note, '+5 enerji bakiyene eklendi.');
    });

    test('an SDK reward without a server credit adds nothing', () async {
      balances = [10];
      final note = await watchEnergyAd(
        wallet: wallet(),
        adUnitId: _unit,
        mounted: () => true,
        polls: const [Duration.zero],
        show: (_, onShowing) async {
          onShowing();
          return DebugAdObservation.rewardSeen;
        },
      );
      expect(note, EnergyCopy.adVerifying);
      expect(calls.where((p) => p.endsWith('/cancel')), isEmpty);
      expect(note, isNot(contains('eklendi')));
    });

    test('load failure or dismiss cancels attempt and preserves daily right', () async {
      balances = [10];
      expect(
        await watchEnergyAd(
          wallet: wallet(),
          adUnitId: _unit,
          mounted: () => true,
          show: (_, _) async => DebugAdObservation.failedToLoad,
        ),
        EnergyCopy.adLoadFailed,
      );
      expect(calls.where((p) => p.endsWith('/start')), isEmpty);
      expect(calls.where((p) => p.endsWith('/cancel')), hasLength(1));

      calls.clear();
      expect(
        await watchEnergyAd(
          wallet: wallet(),
          adUnitId: _unit,
          mounted: () => true,
          show: (_, onShowing) async {
            onShowing();
            return DebugAdObservation.dismissed;
          },
        ),
        EnergyCopy.adNotDone,
      );
      expect(calls.where((p) => p.endsWith('/cancel')), hasLength(1));
    });

    test('daily limit, pending verification, or guest account never shows a gain', () async {
      balances = [10];
      expect(
        await watchEnergyAd(
          wallet: wallet(attempt: _err(429, 'energy_ad_daily_limit')),
          adUnitId: _unit,
          mounted: () => true,
          show: (_, _) async => fail('no ad after a refusal'),
        ),
        EnergyCopy.adLimit,
      );
      expect(
        await watchEnergyAd(
          wallet: wallet(attempt: _err(409, 'energy_ad_pending_verification')),
          adUnitId: _unit,
          mounted: () => true,
          show: (_, _) async => fail('no ad while pending verification'),
        ),
        EnergyCopy.adVerifying,
      );
      expect(
        await watchEnergyAd(
          wallet: wallet(attempt: _err(403, 'forbidden')),
          adUnitId: _unit,
          mounted: () => true,
          show: (_, _) async => fail('no ad for a guest'),
        ),
        EnergyCopy.accountRequired,
      );
    });
  });

  test('energy unit: Play QA live, debug Android with test device, never fortune units', () {
    const devices = ['ABCDEF0123456789ABCDEF0123456789'];
    String? unit(
      String id, {
      bool release = false,
      TargetPlatform p = TargetPlatform.android,
      List<String> d = devices,
      bool playQa = false,
    }) =>
        EnergyRewardedUnit.forWatch(
          releaseMode: release,
          platform: p,
          unit: id,
          testDevices: d,
          playQaLive: playQa,
        );
    expect(unit(_unit), _unit);
    expect(unit(_unit, release: true), isNull);
    expect(unit(_unit, p: TargetPlatform.iOS), isNull);
    expect(unit(_unit, d: const []), isNull);
    expect(unit(_unit, release: true, playQa: true), _unit);
    expect(unit(_unit, p: TargetPlatform.iOS, playQa: true), _unit);
    expect(unit('', playQa: true), isNull);
    expect(unit(RitualRewardedUnit.androidQa, playQa: true), isNull);
    expect(unit(RitualRewardedUnit.iosRelease, playQa: true), isNull);
  });

  test('purchase outcome copy: only a server credit says added', () {
    expect(EnergyCopy.purchase('granted', 60), '60 enerji bakiyene eklendi.');
    expect(EnergyCopy.purchase('recoverable', 20), '20 enerji bakiyene eklendi.');
    expect(EnergyCopy.purchase('pending', 0), contains('bekliyor'));
    expect(EnergyCopy.purchase('error', 0), contains('doğrulanıyor'));
    expect(EnergyCopy.purchase('canceled', 0), 'Satın alma iptal edildi.');
    expect(EnergyCopy.purchase('rejected', 0), contains('enerji eklenmedi'));
    expect(EnergyCopy.purchase('failed', 0), contains('Enerji eklenmedi'));
    for (final s in ['pending', 'error', 'canceled', 'rejected', 'failed', 'disabled']) {
      expect(EnergyCopy.purchase(s, 0), isNot(contains('eklendi')));
    }
  });
}
