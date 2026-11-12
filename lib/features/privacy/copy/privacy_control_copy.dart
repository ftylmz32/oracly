/// Privacy Control Center copy.
library;

import '../../../core/auth/models/account_reauth_method.dart';
import '../../../core/l10n/l10n.dart';

abstract final class PrivacyControlCopy {
  PrivacyControlCopy._();

  static String _t(String key) => OraclyL10n.t(key);

  static String get title => _t('privacy.control.title');
  static String get subtitle => _t('privacy.control.subtitle');
  static String get sectionData => _t('privacy.control.section.data');
  static String get sectionActions => _t('privacy.control.section.actions');
  static String get profile => _t('privacy.control.profile');
  static String get moments => _t('privacy.control.moments');
  static String get history => _t('privacy.control.history');
  static String get memory => _t('privacy.control.memory');
  static String get notifications => _t('privacy.control.notifications');
  static String get voice => _t('privacy.control.voice');
  static String get empty => _t('privacy.control.empty');
  static String get memoryEmpty => _t('privacy.control.memory.empty');
  static String get on => _t('privacy.control.on');
  static String get off => _t('privacy.control.off');
  static String count(int n) =>
      _t('privacy.control.count').replaceAll('{n}', '$n');

  static String get clearHistory => _t('privacy.control.clear.history');
  static String get clearHistorySub => _t('privacy.control.clear.history.sub');
  static String get clearFavorites => _t('privacy.control.clear.favorites');
  static String get clearFavoritesSub =>
      _t('privacy.control.clear.favorites.sub');
  static String get resetMemory => _t('privacy.control.reset.memory');
  static String get resetMemorySub => _t('privacy.control.reset.memory.sub');

  static String get confirmHistoryTitle =>
      _t('privacy.control.confirm.history.title');
  static String get confirmHistoryBody =>
      _t('privacy.control.confirm.history.body');
  static String get confirmFavoritesTitle =>
      _t('privacy.control.confirm.favorites.title');
  static String get confirmFavoritesBody =>
      _t('privacy.control.confirm.favorites.body');
  static String get confirmMemoryTitle =>
      _t('privacy.control.confirm.memory.title');
  static String get confirmMemoryBody =>
      _t('privacy.control.confirm.memory.body');

  static String get successHistory => _t('privacy.control.success.history');
  static String get successFavorites => _t('privacy.control.success.favorites');
  static String get successMemory => _t('privacy.control.success.memory');

  static String get deletionCode => _t('privacy.control.deletion_code');
  static String get deletionCodeSub => _t('privacy.control.deletion_code.sub');
  static String get deletionCodeConfirmTitle =>
      _t('privacy.control.deletion_code.confirm.title');
  static String get deletionCodeConfirmBody =>
      _t('privacy.control.deletion_code.confirm.body');
  static String get deletionCodeConfirmAction =>
      _t('privacy.control.deletion_code.confirm.action');
  static String get deletionCodeResultTitle =>
      _t('privacy.control.deletion_code.result.title');
  static String get deletionCodeResultBody =>
      _t('privacy.control.deletion_code.result.body');
  static String get deletionCodeCopy => _t('privacy.control.deletion_code.copy');
  static String get deletionCodeCopied =>
      _t('privacy.control.deletion_code.copied');
  static String get deletionCodeDone => _t('privacy.control.deletion_code.done');
  static String get deletionCodeError =>
      _t('privacy.control.deletion_code.error');
  static String get deletionCodeBusy => _t('privacy.control.deletion_code.busy');
  static String get deletionCodeLimit =>
      _t('privacy.control.deletion_code.limit');

  static String get deleteAccount => _t('privacy.control.delete.account');
  static String get deleteAccountSub => _t('privacy.control.delete.account.sub');
  static String get confirmDeleteTitle =>
      _t('privacy.control.delete.confirm.title');
  static String get confirmDeleteBody =>
      _t('privacy.control.delete.confirm.body');
  static String get confirmDeleteAction =>
      _t('privacy.control.delete.confirm.action');
  static String get successDelete => _t('privacy.control.delete.success');

  static String get reauthPasswordTitle =>
      _t('privacy.control.delete.reauth.password.title');
  static String get reauthPasswordBody =>
      _t('privacy.control.delete.reauth.password.body');
  static String get reauthPasswordAction =>
      _t('privacy.control.delete.reauth.password.action');
  static String get reauthCancel =>
      _t('privacy.control.delete.reauth.cancel');
  static String get deletePendingTitle =>
      _t('privacy.control.delete.pending.title');
  static String get deletePendingBody =>
      _t('privacy.control.delete.pending.body');
  static String get deletePendingRetry =>
      _t('privacy.control.delete.pending.retry');
  static String get deleteFinalizingTitle =>
      _t('privacy.control.delete.finalizing.title');
  static String get deleteFinalizingBody =>
      _t('privacy.control.delete.finalizing.body');
  static String get deleteFinalizingRetry =>
      _t('privacy.control.delete.finalizing.retry');
  static String get storageRecoveryTitle =>
      _t('privacy.control.storage.recovery.title');
  static String get storageRecoveryBody =>
      _t('privacy.control.storage.recovery.body');
  static String get storageRecoveryRetry =>
      _t('privacy.control.storage.recovery.retry');
  static String get integrityRecoveryTitle =>
      _t('privacy.control.integrity.recovery.title');
  static String get integrityRecoveryBody =>
      _t('privacy.control.integrity.recovery.body');
  static String get integrityRecoveryRetry =>
      _t('privacy.control.integrity.recovery.retry');
  static String get integrityRecoveryContinueDeletion =>
      _t('privacy.control.integrity.recovery.continue_deletion');

  static String reauthMethodLabel(AccountReauthMethod method) => switch (method) {
        AccountReauthMethod.google =>
          _t('privacy.control.delete.reauth.google'),
        AccountReauthMethod.apple =>
          _t('privacy.control.delete.reauth.apple'),
        AccountReauthMethod.email =>
          _t('privacy.control.delete.reauth.email'),
      };
}
