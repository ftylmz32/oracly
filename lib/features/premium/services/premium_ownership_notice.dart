/// D-189 — maps backend ownership-review reasons to safe, localized copy.
///
/// The backend `reason` is a diagnostic code and never reaches the UI; only
/// the mapped TR/EN/RU sentence does. Copy never names another account,
/// never exposes subscription details, and never asks the user to buy again.
/// A transient check failure stays distinct from a permanent denial.
library;

import '../../../core/copy/premium_entitlement_message.dart';
import '../../../core/l10n/l10n.dart';

enum PremiumOwnershipKind {
  reviewPending,
  reviewDenied,
  checkUnavailable,
  accountDeleted,
  recovered,
}

class PremiumOwnershipNotice {
  const PremiumOwnershipNotice._(this.kind, this.messageKey);

  final PremiumOwnershipKind kind;
  final String messageKey;

  static const supportKey = 'premium.ownership_support';

  static const _byReason = <String, PremiumOwnershipNotice>{
    'ownership_review_required': PremiumOwnershipNotice._(
      PremiumOwnershipKind.reviewPending,
      'premium.ownership_review_pending',
    ),
    'ownership_review_denied': PremiumOwnershipNotice._(
      PremiumOwnershipKind.reviewDenied,
      'premium.ownership_review_denied',
    ),
    'ownership_check_unavailable': PremiumOwnershipNotice._(
      PremiumOwnershipKind.checkUnavailable,
      'premium.ownership_check_unavailable',
    ),
    'account_deleted': PremiumOwnershipNotice._(
      PremiumOwnershipKind.accountDeleted,
      'premium.ownership_account_deleted',
    ),
    'ownership_recovered': PremiumOwnershipNotice._(
      PremiumOwnershipKind.recovered,
      'premium.ownership_recovered',
    ),
  };

  /// Null for anything that is not an ownership-review reason — existing
  /// entitlement copy handles those unchanged.
  static PremiumOwnershipNotice? forReason(String? reason) {
    final value = reason?.trim();
    if (value == null || value.isEmpty) return null;
    return _byReason[value];
  }

  /// The trimmed reason when it is an ownership reason, otherwise null.
  static String? ownershipReason(String? reason) =>
      forReason(reason) == null ? null : reason!.trim();

  /// `ownership_recovered` when [reason] says so, otherwise null.
  static String? recoveredReason(String? reason) =>
      forReason(reason)?.kind == PremiumOwnershipKind.recovered
      ? reason!.trim()
      : null;

  /// Display-safe text: ownership copy first, then the existing entitlement
  /// mapping (raw codes → [fallback]; localized sentences pass through).
  static String userText(String? reasonOrMessage, {required String fallback}) =>
      forReason(reasonOrMessage)?.message ??
      PremiumEntitlementMessage.forReason(reasonOrMessage, fallback: fallback);

  /// Recovery is shown only while Premium is active; every other state only
  /// while it is not (a kept, still-valid grant needs no warning).
  static PremiumOwnershipNotice? visibleFor(
    String? reason, {
    required bool isPremium,
  }) {
    final notice = forReason(reason);
    if (notice == null) return null;
    final recovered = notice.kind == PremiumOwnershipKind.recovered;
    return recovered == isPremium ? notice : null;
  }

  /// Temporary system failure — "try again later", never a denial.
  bool get isTransient => kind == PremiumOwnershipKind.checkUnavailable;

  /// Outcomes a human operator must look at (a pending review needs one to
  /// conclude). Never for a transient check failure or a recovery.
  bool get offersSupport =>
      kind == PremiumOwnershipKind.reviewPending ||
      kind == PremiumOwnershipKind.reviewDenied ||
      kind == PremiumOwnershipKind.accountDeleted;

  String get message => OraclyL10n.t(messageKey);

  static String get supportLabel => OraclyL10n.t(supportKey);
}
