/// Client flag is not payment permission. The server access snapshot is.
library;

import 'package:flutter_riverpod/flutter_riverpod.dart';
import '../../reading_operation/models/reading_operation_status.dart';

import '../offer/fortune_pack_offer_copy.dart';
import 'fortune_pack_access.dart';
import 'fortune_pack_entry_provider.dart';

enum PaidFortuneCreateMode { off, unverified, held, required }

class FortuneAccessVerification {
  const FortuneAccessVerification({
    required this.accountId,
    required this.access,
  });

  final String accountId;
  final FortunePackAccess access;
}

class FortuneGateDecision {
  const FortuneGateDecision({
    required this.access,
    required this.entered,
    required this.notice,
    required this.verification,
  });

  final FortunePackAccess access;
  final bool entered;
  final String? notice;
  final FortuneAccessVerification? verification;
}

final verifiedFortuneAccessProvider = StateProvider<FortuneAccessVerification?>(
  (ref) => null,
);

final fortuneCreditDeniedProvider = StateProvider<bool>((ref) => false);

// Explicit, account-scoped choice; a balance alone never switches a free reading.
final selectedFortuneReadingProvider =
    StateProvider<({String accountId, ReadingType readingType})?>(
      (ref) => null,
    );

/// True only for this discovery and this account. A coffee credit must not
/// hide palm's free path, and another account's selection must not either.
bool fortuneSelectionCovers(
  ({String accountId, ReadingType readingType})? selection, {
  required ReadingType readingType,
  required String accountId,
}) {
  if (selection == null || accountId.isEmpty) return false;
  return selection.readingType == readingType &&
      selection.accountId == accountId;
}

PaidFortuneCreateMode readPaidFortuneCreateMode(
  Ref ref,
  ReadingType readingType,
) {
  final selection = ref.read(selectedFortuneReadingProvider);
  if (selection == null || selection.readingType != readingType) {
    return PaidFortuneCreateMode.off;
  }
  if (selection.accountId !=
      ref.read(fortunePackEntryBindingProvider).accountId) {
    return PaidFortuneCreateMode.unverified;
  }
  return paidFortuneCreateMode(
    offersEnabled: true,
    accountId: ref.read(fortunePackEntryBindingProvider).accountId,
    verification: ref.read(verifiedFortuneAccessProvider),
  );
}

void denyFortuneCredit(Ref ref) {
  ref.read(fortuneCreditDeniedProvider.notifier).state = true;
  ref.read(verifiedFortuneAccessProvider.notifier).state = null;
}

PaidFortuneCreateMode paidFortuneCreateMode({
  required bool offersEnabled,
  required String accountId,
  required FortuneAccessVerification? verification,
}) {
  if (!offersEnabled) return PaidFortuneCreateMode.off;
  final current = verification;
  if (current == null || current.accountId != accountId) {
    return PaidFortuneCreateMode.unverified;
  }
  final access = current.access;
  if (access.status == 'off' || !access.creditsRequired) {
    return PaidFortuneCreateMode.unverified;
  }
  if (access.held > 0 || access.heldOperations.isNotEmpty) {
    return PaidFortuneCreateMode.held;
  }
  if (!access.mayEnter) return PaidFortuneCreateMode.unverified;
  return PaidFortuneCreateMode.required;
}

String fortunePurchaseNotice(String status) {
  return switch (status) {
    'pending' || 'recoverable' => FortunePackOfferCopy.pendingNotice,
    _ => FortunePackOfferCopy.unavailableNotice,
  };
}

FortuneGateDecision decideFortuneGate({
  required String accountId,
  required FortunePackAccess access,
  required bool allowEntry,
}) {
  final serverOff = access.status == 'off' || !access.creditsRequired;
  final waiting = access.held > 0 || access.heldOperations.isNotEmpty;
  if (serverOff) {
    return const FortuneGateDecision(
      access: FortunePackAccess.blocked,
      entered: false,
      notice: FortunePackOfferCopy.unavailableNotice,
      verification: null,
    );
  }
  return FortuneGateDecision(
    access: access,
    entered: allowEntry && access.mayEnter && !waiting,
    notice: waiting || access.budgetOpen
        ? null
        : FortunePackOfferCopy.budgetNotice,
    verification: FortuneAccessVerification(
      accountId: accountId,
      access: access,
    ),
  );
}
