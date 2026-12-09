library;

import '../../../core/l10n/l10n.dart';
import 'energy_balance.dart';

abstract final class EnergyCopy {
  EnergyCopy._();

  static String _t(String key, {int? n}) => OraclyL10n.t(key)
      .replaceAll('{n}', '${n ?? ''}')
      .replaceAll('{c}', '${EnergyRules.coffeeCost}');

  static String get title => _t('energy.title');
  static String get short => _t('energy.short');
  static String get unit => _t('energy.unit');
  static String get cup => _t('energy.cup');
  static String gauge(int balance) => _t('energy.gauge', n: balance);
  static String get gaugeUnknown => _t('energy.gauge_unknown');
  static String get need => _t('energy.need');
  static String have(int balance) => _t('energy.have', n: balance);
  static String missing(int amount) => _t('energy.missing', n: amount);
  static String get unknown => _t('energy.unknown');
  static String get section => _t('energy.section');
  static String get adTitle => _t('energy.ad_title');
  static String get adBody => _t('energy.ad_body', n: EnergyRules.dailyAds);
  static String get adBadge => _t('energy.ad_badge', n: EnergyRules.adReward);
  static String get packTitle => _t('energy.pack_title');
  static String get packBody => _t('energy.pack_body');
  static String get soon => _t('energy.soon');
  static String get premiumTitle => _t('energy.premium_title');
  static String get premiumBody => _t('energy.premium_body');
  static String get rules => _t('energy.rules');
  static String get open => _t('energy.open');

  static String get accountRequired => _t('energy.state.account');
  static String get adPreparing => _t('energy.state.ad_preparing');
  static String get adVerifying => _t('energy.state.ad_verifying');
  static String adCredited(int amount) => _t('energy.state.ad_credited', n: amount);
  static String get adLimit => _t('energy.state.ad_limit');
  static String get adNotDone => _t('energy.state.ad_not_done');
  static String get adLoadFailed => _t('energy.state.ad_load_failed');
  static String get unavailable => _t('energy.state.unavailable');

  /// Outcome of the pack purchase flow; only a server credit says "added".
  static String purchase(String status, int units) {
    if (units > 0) return _t('energy.state.buy_done', n: units);
    return switch (status) {
      'pending' => _t('energy.state.buy_pending'),
      'recoverable' || 'error' => _t('energy.state.buy_verifying'),
      'canceled' => _t('energy.state.buy_canceled'),
      'failed' => _t('energy.state.buy_failed'),
      'rejected' => _t('energy.state.buy_rejected'),
      'account_required' => accountRequired,
      _ => _t('energy.state.buy_closed'),
    };
  }
}
