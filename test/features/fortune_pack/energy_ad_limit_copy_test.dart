// ENERGY-AD-LIMIT-04: 4 rewarded ads a day, +5 energy each, 20 energy max.
import 'package:flutter_test/flutter_test.dart';
import 'package:oracly_new/core/l10n/l10n.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_balance.dart';
import 'package:oracly_new/features/fortune_pack/energy/energy_copy.dart';

void main() {
  tearDown(() => OraclyL10n.bind('tr'));

  test('daily ad rules: 4 ads, 5 energy each, 20 energy max', () {
    expect(EnergyRules.dailyAds, 4);
    expect(EnergyRules.adReward, 5);
    expect(EnergyRules.dailyAds * EnergyRules.adReward, 20);
  });

  const expected = {
    'tr': (
      'Günde en fazla 4 gönüllü reklam izle,',
      'her reklamda +5 enerji kazan.',
      'Bugünkü reklam haklarının tamamını kullandın. Yarın yeniden açılır.',
      'Günde en fazla 4 gönüllü reklam, her biri +5 enerji.',
    ),
    'en': (
      'Watch up to 4 optional ads a day,',
      'earn +5 energy for each.',
      'You have used all of today’s ads. They open again tomorrow.',
      'Up to 4 voluntary ads per day, +5 energy each.',
    ),
    'ru': (
      'Смотри по желанию до 4 реклам в день,',
      'получай +5 энергии за каждую.',
      'Все рекламы на сегодня уже использованы. Завтра они откроются снова.',
      'До 4 добровольных реклам в день, +5 энергии за каждую.',
    ),
  };

  for (final MapEntry(key: code, value: (body, badge, limit, rules)) in expected.entries) {
    test('$code ad copy matches the daily rules', () {
      OraclyL10n.bind(code);
      expect(EnergyCopy.adBody, body);
      expect(EnergyCopy.adBadge, badge);
      expect(EnergyCopy.adLimit, limit);
      final lobby = OraclyL10n.t('energy.lobby.rules');
      expect(lobby, endsWith(rules));
      expect(lobby, isNot(contains('1 voluntary ad')));
      expect(lobby, isNot(contains('Günde 1 gönüllü')));
      expect(lobby, isNot(contains('1 добровольная реклама')));
    });
  }
}
