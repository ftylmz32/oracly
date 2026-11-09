import 'fortune_pack_held.dart';

/// What the server will allow before a personal fortune starts.
class FortunePackAccess {
  const FortunePackAccess({
    required this.status,
    required this.creditsRequired,
    required this.listed,
    required this.available,
    required this.reserved,
    required this.held,
    this.budgetOpen = true,
    this.heldOperations = const [],
  });

  final String status;
  final bool creditsRequired;
  final bool listed;
  final int available;
  final int reserved;
  final int held;

  /// False when the daily provider ceiling cannot accept another fortune.
  final bool budgetOpen;
  final List<FortunePackHeldOperation> heldOperations;

  /// A reserved reading can resume. A new one needs room in the daily ceiling.
  bool get mayEnter => creditsRequired && (reserved > 0 || (budgetOpen && available > 0));

  /// Purchase can start only when the catalog is listed and the ceiling is open.
  bool get purchaseOpen => status == 'ready' && listed && creditsRequired && budgetOpen;

  static const blocked = FortunePackAccess(
    status: 'blocked',
    creditsRequired: true,
    listed: false,
    available: 0,
    reserved: 0,
    held: 0,
  );
}
