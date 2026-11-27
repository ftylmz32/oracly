/// Intent engine copy — one table, three languages.
library;

import '../../../core/l10n/l10n.dart';
import '../models/user_intent.dart';

abstract final class IntentCopy {
  IntentCopy._();

  static String _t(String key) => OraclyL10n.t(key);

  static String get title => _t('intent.title');
  static String get subtitle => _t('intent.subtitle');
  static String get skip => _t('intent.skip');
  static String get skipped => _t('intent.skipped');
  static String get choose => _t('intent.choose');
  static String get begin => _t('intent.begin');
  static String get change => _t('intent.change');
  static String get clear => _t('intent.clear');
  static String get cancel => _t('intent.cancel');
  static String get luna => _t('intent.luna');
  static String get today => _t('intent.today');
  static String get history => _t('intent.history');
  static String get trace => _t('intent.trace');
  static String get traceSaved => _t('intent.trace.saved');
  static String get traceKept => _t('intent.trace.kept');
  static String get privacy => _t('intent.privacy');
  static String get talk => _t('intent.talk');
  static String get talkNote => _t('intent.talk.note');
  static String get deleteTitle => _t('intent.privacy.delete');
  static String get deleteSub => _t('intent.privacy.delete.sub');
  static String get confirmTitle => _t('intent.privacy.confirm.title');
  static String get confirmBody => _t('intent.privacy.confirm.body');
  static String get deleted => _t('intent.privacy.deleted');
  static String get deleteWord => _t('intent.delete.word');

  static String label(UserIntent intent) => _t('intent.choice.${intent.name}');

  static String start(String feature) =>
      _t('intent.start').replaceAll('{feature}', feature);

  static String alternative(String feature) =>
      _t('intent.alt').replaceAll('{feature}', feature);

  static String traceSentence(UserIntent intent) =>
      _t('intent.trace.sentence').replaceAll('{intent}', label(intent));

  static String lunaNote(UserIntent intent) =>
      _t('intent.luna.note').replaceAll('{intent}', label(intent));

  static String suggestion(UserIntent intent, String feature) =>
      _t('intent.suggest.${intent.name}').replaceAll('{feature}', feature);

  static String reason({
    required IntentReason kind,
    required UserIntent intent,
    required String feature,
    required String other,
  }) {
    final key = switch (kind) {
      IntentReason.fresh => 'intent.reason.fresh',
      IntentReason.afterCompleted => 'intent.reason.after',
      IntentReason.revisit => 'intent.reason.revisit',
      IntentReason.continuePrior => 'intent.reason.continue',
    };
    return _t(key)
        .replaceAll('{intent}', label(intent))
        .replaceAll('{feature}', feature)
        .replaceAll('{other}', other);
  }
}
