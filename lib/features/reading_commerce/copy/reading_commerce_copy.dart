/// Purchase-screen copy, TR / EN / RU. Prices come from the store, never
/// from this file. No line promises an outcome the app cannot guarantee.
library;

import '../../../core/l10n/l10n.dart';
import '../../../core/l10n/l10n_triple.dart';
import '../../help/services/support_report_payload.dart';
import '../services/reading_purchase_models.dart';
import 'reading_commerce_strings.dart';

abstract final class ReadingCommerceCopy {
  ReadingCommerceCopy._();

  static String _t(String key) =>
      kReadingCommerceStrings[key]?.of(OraclyL10n.code) ?? key;

  static String get title => _t('title');
  static String get closed => _t('closed');
  static String get unavailable => _t('unavailable');
  static String get coffee => _t('coffee');
  static String get palm => _t('palm');
  static String get pack => _t('pack');
  static String get buy => _t('buy');
  static String get pending => _t('pending');
  static String get canceled => _t('canceled');
  static String get failed => _t('failed');
  static String get rejected => _t('rejected');
  static String get granted => _t('granted');
  static String get finishPending => _t('finish_pending');
  static String get unverifiable => _t('unverifiable');
  /// D-206: the existing support channel, never a new one.
  static String get held => _support(_t('held'));
  static String get awaitingStore => _support(_t('awaiting_store'));
  static String get unattributed => _support(_t('unattributed'));
  static String get recheck => _t('recheck');
  static String get recheckEmpty => _t('recheck_empty');
  static String get storeUnreachable => _t('store_unreachable');
  /// D-210: no claim of paid / refunded / credited beyond what is known.
  static String get ownershipUnverified => _support(_t('ownership_unverified'));
  static String get notStarted => _t('not_started');
  static String get release => _t('release');
  static String get releaseConfirm => _t('release_confirm');
  static String get releaseWarning => _support(_t('release_warning'));
  static String get released => _t('released');
  static String _support(String text) =>
      text.replaceAll('{support}', SupportReportPayload.supportEmail);
  static String get creditNeeded => _t('credit_needed');
  static String get openCredits => _t('open_credits');
  static String get billingQaNotice => _t('billing_qa');

  static String credits({required int coffee, required int palm}) => _t('credits')
      .replaceAll('{coffee}', '$coffee')
      .replaceAll('{palm}', '$palm');

  /// The honest line for a purchase state.
  static String of(ReadingBuyKind kind) => switch (kind) {
        ReadingBuyKind.granted => granted,
        ReadingBuyKind.pending => pending,
        ReadingBuyKind.canceled => canceled,
        ReadingBuyKind.failed => failed,
        ReadingBuyKind.rejected => rejected,
        ReadingBuyKind.finishPending => finishPending,
        ReadingBuyKind.unverifiable => unverifiable,
        ReadingBuyKind.held => held,
        ReadingBuyKind.awaitingStore => awaitingStore,
        ReadingBuyKind.unattributed => unattributed,
        ReadingBuyKind.storeUnreachable => storeUnreachable,
        ReadingBuyKind.ownershipUnverified => ownershipUnverified,
        ReadingBuyKind.notStarted => notStarted,
      };

  /// Every key, for completeness tests.
  static Map<String, L10nTriple> get table => kReadingCommerceStrings;
}
