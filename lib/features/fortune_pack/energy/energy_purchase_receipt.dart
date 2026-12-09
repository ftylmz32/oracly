/// Maps energy purchase JSON to the shared pack receipt.
/// `pending` / `rejected` stay open on iOS (`finishTransaction: false`).
library;

import '../purchase/fortune_pack_store_port.dart';

FortunePackServerReceipt energyPurchaseReceipt(Map<dynamic, dynamic> data) {
  final reason = data['reason']?.toString();
  switch (data['status']) {
    case 'delivered':
      final amount = data['amount'];
      if (amount is! int || amount <= 0) {
        return const FortunePackServerReceipt(status: 'error', reason: 'retry');
      }
      final finish = data['finishTransaction'];
      return FortunePackServerReceipt(
        status: data['created'] == true ? 'granted' : 'replayed',
        units: amount,
        storeFinish: data['storeFinish'] == 'pending' ? 'pending' : 'finished',
        finishTransaction: finish == true ? true : finish == false ? false : null,
      );
    case 'pending':
      return FortunePackServerReceipt(
        status: 'pending',
        reason: reason,
        finishTransaction: false,
      );
    case 'rejected':
      return FortunePackServerReceipt(
        status: 'rejected',
        reason: reason,
        finishTransaction: false,
      );
    default:
      return const FortunePackServerReceipt(
        status: 'error',
        reason: 'retry',
        finishTransaction: false,
      );
  }
}
