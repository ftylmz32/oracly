/// Secure-storage keys for Premium purchase verification input.
library;

abstract final class PremiumCredentialKeys {
  PremiumCredentialKeys._();

  static const purchaseToken = 'premium.purchase_token';
  static const transactionId = 'premium.transaction_id';

  /// LEGACY: older builds stored the reviewer code here to re-activate on
  /// every reconcile. Current builds never write it and delete it on sight.
  static const reviewAccessCode = 'review_access.code';

  /// Server-side end of the reviewer grant (epoch ms) — distinct namespace,
  /// never mixed with real purchase credentials.
  static const reviewAccessExpiresAtMs = 'review_access.expires_at_ms';
}
