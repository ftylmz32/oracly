/// D-206 — "this account opened the store for this product". Written before
/// the store opens. Never proof of payment or of a delivered credit; it only
/// names who may own a store event for the product that arrives later.
library;

class ReadingPurchaseIntent {
  const ReadingPurchaseIntent({
    required this.productId,
    required this.intentId,
    required this.createdAt,
    this.released = false,
  });

  final String productId;
  final String intentId;
  final DateTime createdAt;

  /// D-207: the user let this start go. It no longer blocks a new start and
  /// is no longer shown as waiting, yet it still claims its own late store
  /// event for this account. Never proof that nothing was paid.
  final bool released;

  ReadingPurchaseIntent release() => ReadingPurchaseIntent(
        productId: productId,
        intentId: '$intentId~released',
        createdAt: createdAt,
        released: true,
      );

  /// Device clock vs. store transaction clock. An event dated earlier than
  /// the intent by more than this is an older purchase, not this one.
  static const skew = Duration(minutes: 2);

  /// Could a store event for [productId], dated [at] (null: unknown) and
  /// received at [arrivedAt], be the purchase this intent started?
  bool admits({
    required String productId,
    required DateTime? at,
    required bool restored,
    required DateTime arrivedAt,
  }) {
    if (productId != this.productId) return false;
    // Delivered before the store was opened: an older transaction.
    if (arrivedAt.isBefore(createdAt)) return false;
    // A restore never proves the buyer; only its date can link it.
    if (at == null) return !restored;
    return !at.isBefore(createdAt.subtract(skew));
  }

  String encode() =>
      '$intentId\u0000$productId\u0000${createdAt.toUtc().millisecondsSinceEpoch}'
      '${released ? '\u0000released' : ''}';

  /// Accepts the D-206 three-part form (not released) and the D-207 form.
  static ReadingPurchaseIntent? decode(String raw) {
    final parts = raw.split('\u0000');
    if (parts.length != 3 && parts.length != 4) return null;
    final millis = int.tryParse(parts[2]);
    if (parts[0].isEmpty || parts[1].isEmpty || millis == null) return null;
    return ReadingPurchaseIntent(
      intentId: parts[0],
      productId: parts[1],
      createdAt: DateTime.fromMillisecondsSinceEpoch(millis, isUtc: true),
      released: parts.length == 4 && parts[3] == 'released',
    );
  }
}
